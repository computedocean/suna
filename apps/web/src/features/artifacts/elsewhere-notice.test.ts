import { describe, expect, test } from 'bun:test';

import { createElsewhereNotice, type OutsideChange } from './elsewhere-notice';

/** An editor that shows one text; outside changes load into it, Undo restores. */
function setup(start = 'v1') {
  let shown = start;
  let undo: (() => void) | null = null;
  let toasts = 0;
  let dismissed = 0;
  const forgotten: string[][] = [];
  const timers = new Map<number, () => void>();
  let seq = 0;
  const notice = createElsewhereNotice({
    show: (onUndo) => {
      undo = onUndo;
      toasts += 1;
    },
    dismiss: () => void (dismissed += 1),
    forget: (texts) => void forgotten.push(texts),
    durationMs: 8_000,
    timers: {
      set: (fn) => (timers.set(++seq, fn), seq),
      clear: (id) => void timers.delete(id as number),
    },
  });
  /** An outside write: the editor loads it and announces it, as the editors do. */
  const outside = (text: string) => {
    const previous = shown;
    shown = text;
    const change: OutsideChange = {
      text,
      current: () => shown === text,
      restore: () => void (shown = previous),
    };
    notice.announce(change);
  };
  return {
    notice,
    outside,
    edit: (text: string) => {
      shown = text;
      notice.edited();
    },
    clickUndo: () => undo?.(),
    timeout: () => [...timers.values()].forEach((fn) => fn()),
    shown: () => shown,
    toasts: () => toasts,
    dismissed: () => dismissed,
    forgotten,
  };
}

describe('Updated elsewhere notice', () => {
  test('Undo restores the text before the outside change and forgets the outside text', () => {
    const s = setup('mine');
    s.outside('agent');
    expect(s.toasts()).toBe(1);
    s.clickUndo();
    expect(s.shown()).toBe('mine');
    expect(s.forgotten).toEqual([['agent']]);
  });

  test('two outside changes in a row (v1 → v2 → v3): one notice, Undo goes back to v1', () => {
    const s = setup('v1');
    s.outside('v2');
    s.outside('v3');
    s.clickUndo();
    expect(s.shown()).toBe('v1');
    expect(s.forgotten).toEqual([['v2', 'v3']]);
  });

  test('the next edit dismisses the notice; a late Undo does nothing', () => {
    const s = setup('v1');
    s.outside('v2');
    s.edit('v2 + mine');
    expect(s.dismissed()).toBe(1);
    s.clickUndo();
    expect(s.shown()).toBe('v2 + mine');
    expect(s.forgotten).toEqual([]);
  });

  test('after an edit, a new outside change undoes to the edited text, not the old v1', () => {
    const s = setup('v1');
    s.outside('v2');
    s.edit('v2 + mine');
    s.outside('v3');
    s.clickUndo();
    expect(s.shown()).toBe('v2 + mine');
  });

  test('closing the editor dismisses the notice; a notice that timed out has no Undo', () => {
    const s = setup('v1');
    s.outside('v2');
    s.notice.close();
    expect(s.dismissed()).toBe(1);
    s.clickUndo();
    expect(s.shown()).toBe('v2');
    s.outside('v3');
    s.timeout();
    s.clickUndo();
    expect(s.shown()).toBe('v3');
    // No notice open: an edit or close has nothing to dismiss.
    s.edit('v3 + mine');
    s.notice.close();
    expect(s.dismissed()).toBe(1);
  });
});
