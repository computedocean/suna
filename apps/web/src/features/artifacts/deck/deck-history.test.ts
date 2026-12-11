import { describe, expect, test } from 'bun:test';

import { createHistory } from './deck-history';

function clock(start = 1000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

describe('createHistory', () => {
  test('starts at the initial html with nothing to undo or redo', () => {
    const h = createHistory('a');
    expect(h.current()).toBe('a');
    expect(h.canUndo()).toBe(false);
    expect(h.canRedo()).toBe(false);
    expect(h.undo()).toBeNull();
    expect(h.redo()).toBeNull();
  });

  test('push, undo and redo walk the stack', () => {
    const h = createHistory('a');
    h.push('b');
    h.push('c');
    expect(h.undo()).toBe('b');
    expect(h.undo()).toBe('a');
    expect(h.canUndo()).toBe(false);
    expect(h.redo()).toBe('b');
    expect(h.current()).toBe('b');
    expect(h.canRedo()).toBe(true);
  });

  test('a push after undo drops the redo branch', () => {
    const h = createHistory('a');
    h.push('b');
    h.undo();
    h.push('x');
    expect(h.canRedo()).toBe(false);
    expect(h.undo()).toBe('a');
  });

  test('a push equal to the current html is ignored', () => {
    const h = createHistory('a');
    h.push('a');
    expect(h.canUndo()).toBe(false);
  });

  test('the same coalesce key within 800ms replaces the top entry', () => {
    const c = clock();
    const h = createHistory('a', { now: c.now });
    h.push('d1', { coalesce: 'drag:e1' });
    c.advance(300);
    h.push('d2', { coalesce: 'drag:e1' });
    c.advance(700);
    h.push('d3', { coalesce: 'drag:e1' });
    expect(h.current()).toBe('d3');
    expect(h.undo()).toBe('a');
  });

  test('a gap over 800ms, another key, or no key starts a new step', () => {
    const c = clock();
    const h = createHistory('a', { now: c.now });
    h.push('t1', { coalesce: 'type:e1' });
    c.advance(801);
    h.push('t2', { coalesce: 'type:e1' });
    c.advance(10);
    h.push('t3', { coalesce: 'type:e2' });
    c.advance(10);
    h.push('t4');
    c.advance(10);
    h.push('t5');
    expect([h.undo(), h.undo(), h.undo(), h.undo(), h.undo()]).toEqual(['t4', 't3', 't2', 't1', 'a']);
  });

  test('undo ends coalescing, so the restored state stays an undo point', () => {
    const c = clock();
    const h = createHistory('a', { now: c.now });
    h.push('b', { coalesce: 'k' });
    h.push('c');
    h.push('d', { coalesce: 'k' });
    h.undo();
    h.push('e', { coalesce: 'k' });
    expect(h.undo()).toBe('c');
  });

  test('the limit drops the oldest entries', () => {
    const h = createHistory('0', { limit: 3 });
    for (const v of ['1', '2', '3', '4']) h.push(v);
    expect(h.undo()).toBe('3');
    expect(h.undo()).toBe('2');
    expect(h.undo()).toBeNull();
    expect(h.current()).toBe('2');
  });

  test('the default limit is 200 entries', () => {
    const h = createHistory('0');
    for (let i = 1; i <= 250; i++) h.push(String(i));
    let steps = 0;
    while (h.undo() !== null) steps++;
    expect(steps).toBe(199);
    expect(h.current()).toBe('51');
  });

  test('markExternal pushes one undoable step labeled external that never coalesces', () => {
    const c = clock();
    const h = createHistory('a', { now: c.now });
    h.push('b', { coalesce: 'k' });
    h.markExternal('agent');
    expect(h.label()).toBe('external');
    h.push('c', { coalesce: 'k' });
    expect(h.undo()).toBe('agent');
    expect(h.undo()).toBe('b');
  });
});

describe('rewrite', () => {
  test('maps every entry, merges entries that became equal, keeps the place', () => {
    const h = createHistory('a');
    h.push('ab');
    h.push('abX');
    h.push('abXc');
    h.undo();
    // Now at 'abX' with 'abXc' to redo; drop X everywhere.
    expect(h.rewrite((t) => t.replace('X', ''))).toBe(true);
    expect(h.current()).toBe('ab');
    expect(h.redo()).toBe('abc');
    expect(h.undo()).toBe('ab');
    expect(h.undo()).toBe('a');
    expect(h.canUndo()).toBe(false);
    expect(h.rewrite((t) => t)).toBe(false);
  });
});

describe('held coalescing (a scrub)', () => {
  test('a held key joins the step after any pause', () => {
    const c = clock();
    const h = createHistory('a', { now: c.now });
    h.push('s1', { coalesce: 'prop:e1:x', hold: true });
    c.advance(5000);
    h.push('s2', { coalesce: 'prop:e1:x', hold: true });
    c.advance(5000);
    h.push('s3', { coalesce: 'prop:e1:x', hold: true });
    expect(h.current()).toBe('s3');
    expect(h.undo()).toBe('a');
  });

  test('another key or an undo ends the held step', () => {
    const c = clock();
    const h = createHistory('a', { now: c.now });
    h.push('s1', { coalesce: 'prop:e1:x', hold: true });
    h.push('s2', { coalesce: 'prop:e1:y', hold: true });
    expect(h.undo()).toBe('s1');
    h.push('s3', { coalesce: 'prop:e1:x', hold: true });
    expect(h.undo()).toBe('s1');
  });

  test('markExternal with a join key replaces the step it made, while nothing came after it', () => {
    const h = createHistory('s0');
    h.push('s1');
    h.markExternal('agent 1', { join: 'ask:1' });
    h.markExternal('agent 2', { join: 'ask:1' });
    expect(h.current()).toBe('agent 2');
    expect(h.label()).toBe('external');
    expect(h.undo()).toBe('s1');
    expect(h.canUndo()).toBe(true);
    h.redo();
    // A person's edit ends the join: the next agent write is a step of its own.
    h.push('mine');
    h.markExternal('agent 3', { join: 'ask:1' });
    expect(h.undo()).toBe('mine');
    // Another key never joins.
    h.redo();
    h.markExternal('agent 4', { join: 'ask:2' });
    expect(h.undo()).toBe('agent 3');
  });
});
