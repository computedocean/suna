import { describe, expect, test } from 'bun:test';

import {
  AUTOSAVE_MS,
  SAVE_GAP_MS,
  URGENT_GAP_MS,
  VERIFY_MS,
  createDocSaver,
  forget,
  pendingSave,
  settleSaves,
  type DocSaveStatus,
  type Timers,
} from './doc-autosave';

/** A fake clock: timers run only when the test moves time. */
function fakeTimers() {
  let now = 0;
  let seq = 0;
  const due = new Map<number, { at: number; fn: () => void }>();
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const timers: Timers = {
    now: () => now,
    set: (fn, ms) => {
      due.set(++seq, { at: now + Math.max(0, ms), fn });
      return seq;
    },
    clear: (id) => void due.delete(id as number),
  };
  const advance = async (ms: number) => {
    const end = now + ms;
    await settle();
    for (;;) {
      const nextTimer = [...due.entries()]
        .filter(([, t]) => t.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!nextTimer) break;
      due.delete(nextTimer[0]);
      now = nextTimer[1].at;
      nextTimer[1].fn();
      await settle();
      await settle();
    }
    now = end;
    await settle();
  };
  return { timers, advance, now: () => now };
}

class Conflict extends Error {}

/**
 * The entry in Files: a version per write, If-Match on `base`. `latency`
 * holds each write open for that long on the fake clock.
 */
function fakeFile(text: string, clock: ReturnType<typeof fakeTimers>) {
  let version = 1;
  const file = {
    text,
    version: () => `v${version}`,
    writes: [] as Array<{ text: string; base: string | null; startedAt: number; keepalive?: boolean }>,
    latency: 0,
    /** Another writer, or the mount's merge: a new version, any text. */
    replace(next: string) {
      file.text = next;
      version += 1;
    },
    async write(next: string, base: string | null, keepalive?: boolean) {
      file.writes.push({ text: next, base, startedAt: clock.now(), ...(keepalive ? { keepalive } : {}) });
      if (file.latency)
        await new Promise<void>((resolve) => clock.timers.set(resolve, file.latency));
      if (base && base !== `v${version}`) throw new Conflict('version_conflict');
      file.replace(next);
      return `v${version}`;
    },
  };
  return file;
}

let docs = 0;
function setup(start = 'start') {
  const clock = fakeTimers();
  const file = fakeFile(start, clock);
  const statuses: DocSaveStatus[] = [];
  let conflicts = 0;
  let editor = start;
  const artifactId = `doc-${++docs}`;
  const saver = createDocSaver(
    { version: file.version(), text: start },
    {
      artifactId,
      write: (text, base, options) => file.write(text, base, options?.keepalive),
      read: async () => ({ version: file.version(), text: file.text }),
      text: () => editor,
      onStatus: (s) => statuses.push(s),
      onConflict: () => void (conflicts += 1),
      isConflict: (err) => err instanceof Conflict,
      timers: clock.timers,
    },
  );
  const type = (text: string) => {
    editor = text;
    saver.edited();
  };
  /** A structural edit (a slide added, moved, deleted): saved at once, not after AUTOSAVE_MS. */
  const change = (text: string) => {
    editor = text;
    saver.edited('structural');
  };
  return { clock, file, saver, statuses, type, change, artifactId, conflicts: () => conflicts };
}

describe('doc autosave', () => {
  test('an idle editor takes what an agent wrote: refresh resolves to the new text, no conflict, no write', async () => {
    const { file, saver, statuses, conflicts } = setup('# Untitled');
    file.replace('# How LLMs work\n');
    expect(await saver.refresh()).toEqual({
      version: 'v2',
      text: '# How LLMs work\n',
      previous: '# Untitled',
    });
    expect(file.writes).toEqual([]);
    expect(conflicts()).toBe(0);
    expect(statuses).not.toContain('conflict');
    // Once taken, the same version is nothing new: no second read.
    expect(await saver.refresh('v2')).toBeNull();
  });

  test('refresh leaves unsaved edits alone: the save that follows meets the agent version as a conflict', async () => {
    const { clock, file, saver, type, conflicts } = setup('start');
    type('mine');
    file.replace('theirs');
    expect(await saver.refresh()).toBeNull();
    await clock.advance(20_000);
    expect(conflicts()).toBe(1);
    expect(file.text).toBe('theirs');
  });

  test('refresh on an older copy of our own text (the mount merge) writes ours back instead of showing it', async () => {
    const { clock, file, saver, type } = setup('a');
    type('ab');
    await clock.advance(AUTOSAVE_MS + 1);
    file.replace('a');
    expect(await saver.refresh()).toBeNull();
    await clock.advance(20_000);
    expect(file.text).toBe('ab');
  });

  test('edits during a slow save wait for it and go out as one follow-up save on the new version', async () => {
    const { clock, file, type, statuses } = setup();
    file.latency = 3_000;
    type('a');
    await clock.advance(AUTOSAVE_MS);
    type('ab');
    await clock.advance(AUTOSAVE_MS);
    type('abc');
    await clock.advance(20_000);
    expect(file.writes.map((w) => [w.text, w.base])).toEqual([
      ['a', 'v1'],
      ['abc', 'v2'],
    ]);
    expect(file.text).toBe('abc');
    expect(statuses.at(-1)).toBe('saved');
    expect(statuses).not.toContain('conflict');
  });

  test('a write that saves other text than it was given (a refused file left out) makes that text the saved one', async () => {
    const clock = fakeTimers();
    const file = fakeFile('start', clock);
    let editor = 'start';
    const statuses: DocSaveStatus[] = [];
    const saver = createDocSaver(
      { version: file.version(), text: 'start' },
      {
        artifactId: `doc-${++docs}`,
        // The writer drops "+bad" before it saves, and says what it saved.
        write: async (text, base) => {
          const saved = text.replace('+bad', '');
          return { version: await file.write(saved, base), text: saved };
        },
        read: async () => ({ version: file.version(), text: file.text }),
        text: () => editor,
        onStatus: (s) => statuses.push(s),
        onConflict: () => {},
        isConflict: (err) => err instanceof Conflict,
        timers: clock.timers,
      },
    );
    editor = 'start+bad';
    saver.edited('structural');
    await clock.advance(5_000);
    expect(file.text).toBe('start');
    // The editor shows "+bad" again (an undo): it differs from the saved text, so it saves.
    editor = 'start+bad';
    saver.edited('structural');
    await clock.advance(5_000);
    expect(file.writes).toHaveLength(2);
    expect(file.text).toBe('start');
    expect(statuses).not.toContain('conflict');
  });

  test('a refusal no retry can fix (too large, Files full, no access) stops with its own status; the next edit tries again', async () => {
    for (const [err, status] of [
      [{ status: 413, code: 'file_too_large' }, 'tooLarge'],
      [{ status: 413, code: 'publish_too_large' }, 'tooLarge'],
      [{ status: 403, code: 'storage_limit_exceeded' }, 'storageFull'],
      [{ status: 403, code: 'forbidden' }, 'denied'],
    ] as const) {
      const { clock, file, type, saver, statuses } = setup();
      const write = file.write;
      let refuse = true;
      file.write = async (...args: Parameters<typeof write>) => {
        if (refuse) {
          file.writes.push({ text: args[0], base: args[1], startedAt: clock.now() });
          throw err;
        }
        return write(...args);
      };
      type('big');
      await clock.advance(120_000);
      expect(file.writes).toHaveLength(1);
      expect(statuses.at(-1)).toBe(status);
      expect(saver.busy()).toBe(true);
      refuse = false;
      type('small');
      await clock.advance(5_000);
      expect(file.text).toBe('small');
      expect(statuses.at(-1)).toBe('saved');
    }
  });

  test('two saves never start closer than SAVE_GAP_MS', async () => {
    const { clock, file, type, saver } = setup();
    for (let i = 1; i <= 5; i++) {
      type(`t${i}`);
      saver.flush();
      await clock.advance(200);
    }
    await clock.advance(20_000);
    const starts = file.writes.map((w) => w.startedAt);
    for (let i = 1; i < starts.length; i++)
      expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(SAVE_GAP_MS);
    expect(file.text).toBe('t5');
  });

  test('a new version with the same text (the mount merge) is taken without a conflict', async () => {
    const { clock, file, type, conflicts } = setup();
    type('one');
    await clock.advance(AUTOSAVE_MS);
    file.replace('one');
    type('two');
    await clock.advance(AUTOSAVE_MS + SAVE_GAP_MS + 1_000);
    expect(file.text).toBe('two');
    expect(conflicts()).toBe(0);
  });

  test('an older text of this tab coming back is overwritten, also when the editor is idle', async () => {
    const { clock, file, type, conflicts } = setup();
    type('one');
    await clock.advance(AUTOSAVE_MS);
    type('two');
    await clock.advance(AUTOSAVE_MS + SAVE_GAP_MS);
    expect(file.text).toBe('two');
    file.replace('one');
    await clock.advance(VERIFY_MS + SAVE_GAP_MS + 100);
    expect(file.text).toBe('two');
    expect(conflicts()).toBe(0);
  });

  test('a text no one in this tab wrote is a conflict: one prompt, autosave stops, Keep mine writes over it', async () => {
    const { clock, file, type, saver, statuses, conflicts } = setup();
    file.replace('agent');
    type('mine');
    await clock.advance(AUTOSAVE_MS);
    expect(conflicts()).toBe(1);
    expect(statuses.at(-1)).toBe('conflict');
    type('mine more');
    await clock.advance(30_000);
    expect(file.writes).toHaveLength(1);
    expect(file.text).toBe('agent');
    saver.keepMine();
    await clock.advance(100);
    expect(file.text).toBe('mine more');
    expect(statuses.at(-1)).toBe('saved');
  });

  test('rebase ends a conflict by saving the editor text on the version it read (a merged deck)', async () => {
    const { clock, file, type, saver, statuses, conflicts } = setup();
    file.replace('agent');
    type('mine');
    await clock.advance(AUTOSAVE_MS);
    expect(conflicts()).toBe(1);
    type('agent + mine');
    saver.rebase({ version: file.version(), text: 'agent' });
    await clock.advance(SAVE_GAP_MS + 100);
    expect(file.text).toBe('agent + mine');
    expect(file.writes.at(-1)!.base).toBe('v2');
    expect(statuses.at(-1)).toBe('saved');
    // Autosave goes on from there.
    type('agent + mine 2');
    await clock.advance(AUTOSAVE_MS + SAVE_GAP_MS);
    expect(file.text).toBe('agent + mine 2');
  });

  test('a failed save keeps the edit and retries with backoff', async () => {
    const { clock, file, type, statuses } = setup();
    const write = file.write;
    let down = 2;
    file.write = async (text, base) => {
      if (down-- > 0) throw new Error('Failed to fetch');
      return write(text, base);
    };
    type('offline');
    await clock.advance(AUTOSAVE_MS);
    expect(statuses.at(-1)).toBe('error');
    await clock.advance(5_000);
    expect(file.text).toBe('start');
    await clock.advance(10_000);
    expect(file.text).toBe('offline');
    expect(statuses.at(-1)).toBe('saved');
  });

  test('⌘S during a failed save backoff retries at once instead of waiting it out', async () => {
    const { clock, file, type, saver, statuses } = setup();
    const write = file.write;
    let down = 1;
    file.write = async (text, base) => {
      if (down-- > 0) throw new Error('Failed to fetch');
      return write(text, base);
    };
    type('offline');
    await clock.advance(AUTOSAVE_MS);
    expect(statuses.at(-1)).toBe('error');
    // The backoff is 5 s; the person presses ⌘S after 1 s and the network is back. The retry runs
    // as soon as the gap between saves allows (SAVE_GAP_MS after the failed one), not after 5 s.
    await clock.advance(1_000);
    saver.flush();
    await clock.advance(SAVE_GAP_MS - 1_000);
    expect(file.text).toBe('offline');
    expect(statuses.at(-1)).toBe('saved');
    // The failed attempt never reached the file; the retry is its one write.
    expect(file.writes).toHaveLength(1);
    // The backoff timer that was waiting does not write a second time.
    await clock.advance(10_000);
    expect(file.writes).toHaveLength(1);
  });

  test('closing mid-save hands the outcome to the next editor of the doc; a closed editor never writes on its own', async () => {
    const { clock, file, type, saver, artifactId } = setup();
    file.latency = 1_000;
    type('last words');
    saver.close();
    const handed = pendingSave(artifactId);
    expect(handed).toBeDefined();
    await clock.advance(1_000);
    expect(await handed).toEqual({ version: file.version(), text: 'last words' });
    expect(pendingSave(artifactId)).toBeUndefined();
    // A restore puts an older text back: the closed editor leaves it.
    file.replace('start');
    await clock.advance(VERIFY_MS * 2);
    expect(file.text).toBe('start');
  });

  test('a structural edit saves at once; typing still waits AUTOSAVE_MS', async () => {
    const { clock, file, type, change } = setup('one slide');
    change('two slides');
    await clock.advance(10);
    expect(file.writes.map((w) => w.text)).toEqual(['two slides']);
    type('two slides, notes');
    await clock.advance(AUTOSAVE_MS - 100);
    expect(file.writes).toHaveLength(1);
    await clock.advance(SAVE_GAP_MS + 200);
    expect(file.writes.map((w) => w.text)).toEqual(['two slides', 'two slides, notes']);
  });

  test('a structural edit takes the typing that waits with it, and drops its timer: one write', async () => {
    const { clock, file, type, change } = setup('a');
    type('a, typed');
    await clock.advance(500);
    change('a, typed, moved');
    await clock.advance(AUTOSAVE_MS * 3);
    expect(file.writes.map((w) => w.text)).toEqual(['a, typed, moved']);
  });

  test('structural edits during a save wait for it: still one write in flight, merged into one follow-up', async () => {
    const { clock, file, change } = setup('s1');
    file.latency = 1_000;
    change('s1 s2');
    await clock.advance(100);
    change('s1 s2 s3');
    change('s1 s2 s3 s4');
    await clock.advance(20_000);
    expect(file.writes.map((w) => [w.text, w.base])).toEqual([
      ['s1 s2', 'v1'],
      ['s1 s2 s3 s4', 'v2'],
    ]);
    const starts = file.writes.map((w) => w.startedAt);
    // The follow-up starts URGENT_GAP_MS after the first save returns, not SAVE_GAP_MS.
    expect(starts[1]! - starts[0]!).toBe(1_000 + URGENT_GAP_MS);
  });

  test('a restore of the text before an outside change saves as a new version on top of it', async () => {
    const { clock, file, saver, change, conflicts } = setup('ten slides');
    file.replace('one slide');
    const now = await saver.refresh();
    expect(now?.previous).toBe('ten slides');
    change(now!.previous);
    await clock.advance(100);
    expect(file.text).toBe('ten slides');
    expect(file.writes.map((w) => w.base)).toEqual(['v2']);
    expect(conflicts()).toBe(0);
  });

  test('after Undo forgets the outside text, the same outside write again is shown again, not written over', async () => {
    const { clock, file, saver, change, artifactId, conflicts } = setup('P mine');
    file.replace('X agent');
    const now = await saver.refresh();
    expect(now?.text).toBe('X agent');
    forget(artifactId, [now!.text]);
    change(now!.previous);
    await clock.advance(100);
    expect(file.text).toBe('P mine');
    file.replace('X agent');
    expect(await saver.refresh(file.version())).toEqual({
      version: file.version(),
      text: 'X agent',
      previous: 'P mine',
    });
    await clock.advance(SAVE_GAP_MS + VERIFY_MS + 100);
    expect(file.text).toBe('X agent');
    expect(file.writes.map((w) => w.text)).toEqual(['P mine']);
    expect(conflicts()).toBe(0);
  });

  test('structural edits 0.5 s apart: the second goes out URGENT_GAP_MS after the first returned', async () => {
    const { clock, file, change } = setup('a');
    file.latency = 200;
    change('a b');
    await clock.advance(500);
    change('a b c');
    await clock.advance(1_000);
    expect(file.writes.map((w) => [w.text, w.startedAt])).toEqual([
      ['a b', 0],
      ['a b c', 200 + URGENT_GAP_MS],
    ]);
    expect(file.text).toBe('a b c');
  });

  test('urgent saves never start closer than URGENT_GAP_MS (the mount merge loses closer writes)', async () => {
    const { clock, file, change, saver } = setup('a');
    file.latency = 100;
    for (let i = 1; i <= 6; i++) {
      change(`a ${i}`);
      if (i % 2) saver.flush({ keepalive: true });
      await clock.advance(150);
    }
    await clock.advance(10_000);
    const w = file.writes;
    for (let i = 1; i < w.length; i++)
      expect(w[i]!.startedAt - (w[i - 1]!.startedAt + 100)).toBeGreaterThanOrEqual(URGENT_GAP_MS);
    expect(file.text).toBe('a 6');
  });

  test('a structural edit during a save goes out URGENT_GAP_MS after that save returns', async () => {
    const { clock, file, change } = setup('a');
    file.latency = 400;
    change('a b');
    await clock.advance(100);
    change('a b c');
    await clock.advance(2_000);
    expect(file.writes.map((w) => [w.text, w.startedAt])).toEqual([
      ['a b', 0],
      ['a b c', 400 + URGENT_GAP_MS],
    ]);
  });

  test('typing queued in the gap, then a structural edit: the newest text is written last', async () => {
    const { clock, file, type, change } = setup('a');
    file.latency = 2_000;
    type('a n');
    await clock.advance(2_100);
    type('a n n2');
    await clock.advance(2_400);
    change('a n n2 SLIDE');
    await clock.advance(20_000);
    expect(file.writes.at(-1)?.text).toBe('a n n2 SLIDE');
    expect(file.text).toBe('a n n2 SLIDE');
  });

  test('typing during a failed save backoff: the older retry text is never written after the newer one', async () => {
    const { clock, file, type } = setup('a');
    const write = file.write;
    let down = 1;
    file.write = async (text, base, keepalive) => {
      if (down-- > 0) {
        file.writes.push({ text, base, startedAt: clock.now() });
        throw new Error('Failed to fetch');
      }
      return write(text, base, keepalive);
    };
    type('a 1');
    await clock.advance(2_010);
    type('a 1 2');
    await clock.advance(20_000);
    expect(file.writes.at(-1)?.text).toBe('a 1 2');
    expect(file.text).toBe('a 1 2');
  });

  test('a structural edit waits out a failed save backoff like any other edit', async () => {
    const { clock, file, change, statuses } = setup('a');
    const write = file.write;
    let down = 1;
    file.write = async (text, base, keepalive) => {
      if (down-- > 0) {
        file.writes.push({ text, base, startedAt: clock.now() });
        throw new Error('Failed to fetch');
      }
      return write(text, base, keepalive);
    };
    change('a b');
    await clock.advance(10);
    expect(statuses.at(-1)).toBe('error');
    change('a b c');
    await clock.advance(1_000);
    expect(file.writes).toHaveLength(1);
    await clock.advance(5_000);
    expect(file.writes.map((w) => w.text)).toEqual(['a b', 'a b c']);
    expect(file.text).toBe('a b c');
  });

  test('a hidden tab sends what waits with keepalive, but still URGENT_GAP_MS after the last save', async () => {
    const { clock, file, saver, type } = setup('a');
    type('a typed');
    saver.flush({ keepalive: true });
    await clock.advance(10);
    expect(file.writes.map((w) => [w.text, w.keepalive])).toEqual([['a typed', true]]);
    type('a typed b');
    saver.flush({ keepalive: true });
    await clock.advance(URGENT_GAP_MS - 100);
    expect(file.writes).toHaveLength(1);
    await clock.advance(200);
    expect(file.writes.map((w) => [w.text, w.keepalive])).toEqual([
      ['a typed', true],
      ['a typed b', true],
    ]);
  });

  test('the page unloading with an edit queued behind the gap sends it at once, on the version it edited', async () => {
    const { clock, file, saver, change } = setup('a');
    change('a b');
    await clock.advance(100);
    change('a b c');
    saver.leave();
    await clock.advance(10);
    expect(file.writes.map((w) => [w.text, w.base, w.keepalive ?? false, w.startedAt])).toEqual([
      ['a b', 'v1', false, 0],
      ['a b c', 'v2', true, 100],
    ]);
    expect(file.text).toBe('a b c');
  });

  test('the page unloading during a save sends the newest text on that save\'s base: the server refuses whichever lands second', async () => {
    const { clock, file, saver, change } = setup('a');
    file.latency = 2_000;
    change('a b');
    await clock.advance(500);
    change('a b c');
    saver.leave();
    await clock.advance(10);
    expect(file.writes.map((w) => [w.text, w.base, w.keepalive ?? false])).toEqual([
      ['a b', 'v1', false],
      ['a b c', 'v1', true],
    ]);
    // Never a blind overwrite: an agent's newer version is safe. The editor is gone: no more writes.
    await clock.advance(30_000);
    expect(file.writes).toHaveLength(2);
    expect(file.text).toBe('a b');
  });

  test('the page unloading with nothing waiting sends nothing', async () => {
    const { clock, file, saver, change } = setup('a');
    change('a b');
    await clock.advance(10);
    saver.leave();
    await clock.advance(30_000);
    expect(file.writes.map((w) => w.text)).toEqual(['a b']);
  });
});

describe('rebuilding a saver', () => {
  test('a saver rebuilt from the last saver\'s known() edits the version that saver wrote', async () => {
    const { clock, file, saver, change, artifactId } = setup('a');
    change('b');
    await clock.advance(URGENT_GAP_MS + 10);
    expect(file.writes).toHaveLength(1);
    const known = saver.known();
    expect(known).toEqual({ version: file.version(), text: 'b' });
    saver.close();
    let editor = 'c';
    let conflicts = 0;
    const next = createDocSaver(known, {
      artifactId,
      write: (text, base) => file.write(text, base),
      read: async () => ({ version: file.version(), text: file.text }),
      text: () => editor,
      onStatus: () => {},
      onConflict: () => void (conflicts += 1),
      isConflict: (err) => err instanceof Conflict,
      timers: clock.timers,
    });
    next.edited('structural');
    await clock.advance(SAVE_GAP_MS + 10);
    expect(conflicts).toBe(0);
    expect(file.text).toBe('c');
    editor = 'c';
  });

  test('a saver rebuilt while the last one still saves takes that save\'s version when it lands', async () => {
    const { clock, file, saver, change, artifactId } = setup('a');
    file.latency = 500;
    change('b');
    await clock.advance(URGENT_GAP_MS + 10);
    const before = saver.known();
    saver.close();
    let conflicts = 0;
    const next = createDocSaver(before, {
      artifactId,
      write: (text, base) => file.write(text, base),
      read: async () => ({ version: file.version(), text: file.text }),
      text: () => 'c',
      onStatus: () => {},
      onConflict: () => void (conflicts += 1),
      isConflict: (err) => err instanceof Conflict,
      timers: clock.timers,
    });
    await clock.advance(600);
    expect(file.text).toBe('b');
    file.latency = 0;
    next.edited('structural');
    await clock.advance(SAVE_GAP_MS + 10);
    expect(conflicts).toBe(0);
    expect(file.text).toBe('c');
    expect(file.writes.at(-1)!.base).toBe('v2');
  });
});

describe('settleSaves (a rename writes the file: the editor saves first)', () => {
  test('a typed edit waiting for its debounce saves now; the promise resolves once it landed', async () => {
    const { clock, file, type, artifactId } = setup('start');
    type('edited');
    let done = false;
    void settleSaves(artifactId).then(() => (done = true));
    await clock.advance(0);
    expect(file.writes.map((w) => w.text)).toEqual(['edited']);
    expect(done).toBe(true);
  });

  test('the server rewrites the file after the settle: no conflict before the editor reads it', async () => {
    const { clock, file, saver, type, artifactId, conflicts, statuses } = setup('<title>A</title>');
    type('<title>A</title>x');
    await settleSaves(artifactId);
    await clock.advance(0);
    // The rename lands slower than VERIFY_MS on a loaded machine.
    file.replace('<title>B</title>x');
    await clock.advance(VERIFY_MS * 2);
    expect(conflicts()).toBe(0);
    expect(statuses).not.toContain('conflict');
    // The editor takes the new version through refresh, and saves on it after.
    expect((await saver.refresh(file.version()))?.text).toBe('<title>B</title>x');
    type('<title>B</title>xy');
    await clock.advance(AUTOSAVE_MS);
    expect(file.writes.at(-1)).toMatchObject({ text: '<title>B</title>xy', base: 'v3' });
  });

  test('nothing open for the artifact: resolves at once', async () => {
    await settleSaves('no-such-artifact');
  });
});
