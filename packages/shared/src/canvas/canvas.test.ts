import { describe, expect, test } from 'bun:test';
import { applyOps, canvasOutline, emptyCanvas, mergeCanvas, parseCanvas, renderCanvasPage, routeArrow, serializeCanvas, type CanvasDoc } from './index';

const NOW = Date.parse('2026-12-11T12:00:00Z');

function seeded(): CanvasDoc {
  return applyOps(emptyCanvas('Launch plan'), [
    { op: 'add', item: { type: 'board', file: 'Main.html', title: 'Home', x: 0, y: 0, w: 1440, h: 900, html: '<!doctype html><title>Home</title>' } },
    { op: 'add', item: { type: 'sticky', id: 'd1', x: -460, y: 0, w: 380, text: 'Decision 1', fill: 'orange' } },
  ], { now: NOW }).doc;
}

describe('parseCanvas', () => {
  test('reads a Claude Design canvas.json as it is, keeping keys it does not know', () => {
    const doc = parseCanvas(JSON.stringify({
      v: 3, title: 'Bots', launch: { view: 'canvas' }, pages: [], createdOnFiles: { v: 1 },
      boards: { 'Main.html': { x: 0, y: 0, w: 1440, h: 900, title: 'One', is_interactive: true } },
      order: ['Main.html'],
      notes: { t1: { x: 0, y: -300, text: 'Title', kind: 'title1', maxW: 2960 }, d1: { x: -460, y: 0, w: 380, fill: 'orange', text: 'Note' } },
    }));
    expect(doc.boards['Main.html']!.is_interactive).toBe(true);
    expect(doc.notes.t1!.kind).toBe('title1');
    expect(doc.createdOnFiles).toEqual({ v: 1 });
    expect(parseCanvas(serializeCanvas(doc))).toEqual(doc);
  });

  test('refuses a board path that leaves the folder or is not html', () => {
    expect(() => parseCanvas(JSON.stringify({ boards: { '../x.html': { x: 0, y: 0, w: 10, h: 10 } } }))).toThrow(/not an \.html path/);
    expect(() => parseCanvas(JSON.stringify({ boards: { 'x.js': { x: 0, y: 0, w: 10, h: 10 } } }))).toThrow(/not an \.html path/);
  });

  test('an empty file is an empty canvas; broken JSON names the problem', () => {
    expect(parseCanvas('').boards).toEqual({});
    expect(() => parseCanvas('{')).toThrow(/not JSON/);
  });
});

describe('applyOps', () => {
  test('a board added with no place goes to the right of the content, and its HTML is a file to write', () => {
    const { doc, files, results } = applyOps(seeded(), [{ op: 'add', item: { type: 'board', title: 'Pricing page', html: '<p>x</p>' } }], { now: NOW });
    expect(results[0]!.ids).toEqual(['PricingPage.html']);
    expect(files).toEqual({ 'PricingPage.html': '<p>x</p>' });
    const board = doc.boards['PricingPage.html']!;
    expect(board.x).toBe(1440 + 80);
    expect(board.y).toBe(0);
    expect(doc.order).toEqual(['Main.html', 'PricingPage.html']);
  });

  test('near places an item beside another', () => {
    const { doc } = applyOps(seeded(), [{ op: 'add', item: { type: 'sticky', id: 's2', text: 'Below', near: { of: 'Main.html', side: 'below', gap: 40 } } }], { now: NOW });
    expect(doc.notes.s2).toMatchObject({ x: 0, y: 940, w: 240, h: 240 });
  });

  test('near steps past what is already on that side, so nothing lands on top of it', () => {
    const { doc } = applyOps(seeded(), [
      { op: 'add', item: { type: 'sticky', id: 'theirs', x: -460, y: 300, w: 380, h: 240 } },
      { op: 'add', item: { type: 'sticky', id: 'mine', text: 'New', near: { of: 'd1', side: 'below' } } },
    ]);
    expect(doc.notes.mine).toMatchObject({ x: -460, y: 564 });
  });

  test('a title is as wide as its maxW, so items placed beside it clear it', () => {
    const { doc } = applyOps(emptyCanvas(), [
      { op: 'add', item: { type: 'title1', id: 't', x: 0, y: 0, text: 'Plan', maxW: 2000 } },
      { op: 'add', item: { type: 'sticky', id: 's', text: 'x', near: { of: 't', side: 'right', gap: 24 } } },
    ]);
    expect(doc.notes.t!.w).toBeUndefined();
    expect(doc.notes.s!.x).toBe(2024);
  });

  test('the ops land all or none, and the error names the op', () => {
    const before = seeded();
    expect(() => applyOps(before, [
      { op: 'add', item: { type: 'sticky', id: 'ok', x: 0, y: 0 } },
      { op: 'update', id: 'nope', set: { text: 'x' } },
    ])).toThrow(/ops\[1\] \(update\): No item "nope"/);
    expect(before.notes.ok).toBeUndefined();
  });

  test('update refuses a field the item does not have', () => {
    expect(() => applyOps(seeded(), [{ op: 'update', id: 'd1', set: { colour: 'red' } }])).toThrow(/no field colour/);
  });

  test('moving a section carries what lies on it', () => {
    const { doc } = applyOps(emptyCanvas(), [
      { op: 'add', item: { type: 'section', id: 'sec', x: 0, y: 0, w: 600, h: 400, text: 'Now' } },
      { op: 'add', item: { type: 'sticky', id: 'in', x: 20, y: 20 } },
      { op: 'add', item: { type: 'sticky', id: 'out', x: 900, y: 20 } },
      { op: 'move', ids: ['sec'], dx: 100, dy: 50 },
    ]);
    expect([doc.notes.in!.x, doc.notes.in!.y]).toEqual([120, 70]);
    expect([doc.notes.out!.x, doc.notes.out!.y]).toEqual([900, 20]);
  });

  test('removing an item removes the arrows joined to it', () => {
    const { doc } = applyOps(seeded(), [
      { op: 'connect', from: 'd1', to: 'Main.html', id: 'a1', label: 'drives' },
      { op: 'remove', ids: ['d1'] },
    ]);
    expect(doc.notes.a1).toBeUndefined();
    expect(doc.boards['Main.html']).toBeDefined();
  });

  test('a locked item does not move', () => {
    const { doc } = applyOps(seeded(), [{ op: 'update', id: 'd1', set: { locked: true } }]);
    expect(() => applyOps(doc, [{ op: 'move', ids: ['d1'], dx: 10 }])).toThrow(/locked/);
  });

  test('arrange lays items in a row with the gap', () => {
    const { doc } = applyOps(emptyCanvas(), [
      { op: 'add', item: { type: 'sticky', id: 'a', x: 0, y: 0, w: 100, h: 100 } },
      { op: 'add', item: { type: 'sticky', id: 'b', x: 500, y: 300, w: 100, h: 100 } },
      { op: 'add', item: { type: 'sticky', id: 'c', x: 50, y: 900, w: 100, h: 100 } },
      { op: 'arrange', ids: ['a', 'b', 'c'], layout: 'row', gap: 20 },
    ]);
    expect(['a', 'b', 'c'].map((id) => [doc.notes[id]!.x, doc.notes[id]!.y])).toEqual([[0, 0], [120, 0], [240, 0]]);
  });
});

describe('tasks', () => {
  const withTask = () => applyOps(emptyCanvas(), [{ op: 'add', item: { type: 'task', id: 't1', x: 0, y: 0, text: 'Migrate billing' } }], { now: NOW }).doc;

  test('a claim holds a lease; another claimer is refused until it runs out', () => {
    const claimed = applyOps(withTask(), [{ op: 'task.claim', id: 't1', by: 'agent:a', lease_s: 300 }], { now: NOW }).doc;
    expect(claimed.notes.t1).toMatchObject({ status: 'doing', owner: 'agent:a', lease_until: '2026-12-11T12:05:00.000Z' });
    expect(() => applyOps(claimed, [{ op: 'task.claim', id: 't1', by: 'agent:b' }], { now: NOW + 60_000 })).toThrow(/claimed by agent:a/);
    const taken = applyOps(claimed, [{ op: 'task.claim', id: 't1', by: 'agent:b' }], { now: NOW + 301_000 }).doc;
    expect(taken.notes.t1!.owner).toBe('agent:b');
  });

  test('renew is for the holder; done ends the lease', () => {
    const claimed = applyOps(withTask(), [{ op: 'task.claim', id: 't1', by: 'agent:a' }], { now: NOW }).doc;
    expect(() => applyOps(claimed, [{ op: 'task.renew', id: 't1', by: 'agent:b' }], { now: NOW })).toThrow(/claimed by agent:a/);
    const done = applyOps(claimed, [{ op: 'task.status', id: 't1', status: 'done', by: 'agent:a', note: 'PR merged' }], { now: NOW }).doc;
    expect(done.notes.t1).toMatchObject({ status: 'done', lease_until: null, details: 'PR merged' });
    expect(() => applyOps(done, [{ op: 'task.claim', id: 't1', by: 'agent:b' }], { now: NOW })).toThrow(/is done/);
  });

  test('an owner without a lease is an assignment, not an expired claim', () => {
    const doc = applyOps(withTask(), [{ op: 'update', id: 't1', set: { owner: 'Mia' } }], { now: NOW }).doc;
    expect(canvasOutline(doc, { now: NOW })).toContain('- t1 [todo] assigned to Mia');
    expect(renderCanvasPage(doc, { now: NOW })).not.toContain('lease over');
  });

  test('finishing a task nobody held names who finished it', () => {
    const done = applyOps(withTask(), [{ op: 'task.status', id: 't1', status: 'done', by: 'agent:b' }], { now: NOW }).doc;
    expect(done.notes.t1).toMatchObject({ status: 'done', owner: 'agent:b' });
  });

  test('the outline shows who holds a task and how long', () => {
    const claimed = applyOps(withTask(), [{ op: 'task.claim', id: 't1', by: 'agent:a', lease_s: 600 }], { now: NOW }).doc;
    expect(canvasOutline(claimed, { now: NOW })).toContain('- t1 [doing] claimed by agent:a (lease 10m left) @0,0 "Migrate billing"');
  });
});

describe('arrow routes', () => {
  test('an arrow goes around a box between its ends instead of through it', () => {
    // Sync (below API) to Postgres (right of API): the L straight up would cross API.
    const { doc } = applyOps(emptyCanvas(), [
      { op: 'add', item: { type: 'rect', id: 'api', x: 256, y: 0, w: 134, h: 80 } },
      { op: 'add', item: { type: 'rect', id: 'pg', x: 512, y: 0, w: 134, h: 80 } },
      { op: 'add', item: { type: 'rect', id: 'sync', x: 256, y: 176, w: 134, h: 80 } },
      { op: 'connect', from: 'sync', to: 'pg', id: 'a' },
    ]);
    const route = routeArrow(doc, doc.notes.a!)!;
    const api = { x: 256, y: 0, w: 134, h: 80 };
    const crosses = route.slice(1).some((q, i) => {
      const p = route[i]!;
      return Math.max(p.x, q.x) > api.x && Math.min(p.x, q.x) < api.x + api.w && Math.max(p.y, q.y) > api.y && Math.min(p.y, q.y) < api.y + api.h;
    });
    expect(crosses).toBe(false);
  });

  test('two arrows from one box leave from different points', () => {
    const { doc } = applyOps(emptyCanvas(), [
      { op: 'add', item: { type: 'rect', id: 'a', x: 0, y: 0, w: 120, h: 80 } },
      { op: 'add', item: { type: 'rect', id: 'b', x: 300, y: -150, w: 120, h: 80 } },
      { op: 'add', item: { type: 'rect', id: 'c', x: 300, y: 150, w: 120, h: 80 } },
      { op: 'connect', from: 'a', to: 'b', id: 'x1' },
      { op: 'connect', from: 'a', to: 'c', id: 'x2' },
    ]);
    const r1 = routeArrow(doc, doc.notes.x1!)!, r2 = routeArrow(doc, doc.notes.x2!)!;
    expect(r1[0]).not.toEqual(r2[0]);
  });

  test('pinned to the same side of two boxes, an arrow wraps round them in right angles', () => {
    // The order API above, Email far right and lower; both ends pinned to the bottom.
    const { doc } = applyOps(emptyCanvas(), [
      { op: 'add', item: { type: 'rect', id: 'api', x: 0, y: 0, w: 200, h: 100 } },
      { op: 'add', item: { type: 'rect', id: 'mail', x: 800, y: 600, w: 200, h: 100 } },
      { op: 'add', item: { type: 'arrow', id: 'a', x: 0, y: 0, from: 'api', to: 'mail', fromSide: 'bottom', toSide: 'bottom' } },
    ]);
    const route = routeArrow(doc, doc.notes.a!)!;
    const straight = route.slice(1).every((q, i) => Math.abs(q.x - route[i]!.x) < 0.5 || Math.abs(q.y - route[i]!.y) < 0.5);
    expect(straight).toBe(true);
    expect(route[0]).toEqual({ x: 100, y: 100 });
    expect(route[route.length - 1]).toEqual({ x: 900, y: 700 });
    // It enters Email's bottom from below, so it runs under both boxes.
    expect(Math.max(...route.map((p) => p.y))).toBeGreaterThan(700);
  });

  test('an arrow on the first page ignores boxes on other pages', () => {
    // A box on page 2 sits exactly between the two ends on page 1.
    const { doc } = applyOps(emptyCanvas(), [
      { op: 'page.add', name: 'Second' },
      { op: 'add', item: { type: 'rect', id: 'a', x: 0, y: 0, w: 120, h: 80 } },
      { op: 'add', item: { type: 'rect', id: 'b', x: 400, y: 0, w: 120, h: 80 } },
      { op: 'add', item: { type: 'rect', id: 'other', x: 200, y: 0, w: 120, h: 80, page: 'p2' } },
      { op: 'connect', from: 'a', to: 'b', id: 'x' },
    ]);
    expect(routeArrow(doc, doc.notes.x!)).toEqual([{ x: 120, y: 40 }, { x: 400, y: 40 }]);
  });

  test('moving a section on the first page leaves items on other pages where they are', () => {
    const { doc } = applyOps(emptyCanvas(), [
      { op: 'page.add', name: 'Second' },
      { op: 'add', item: { type: 'section', id: 'lane', x: 0, y: 0, w: 400, h: 300, text: 'Lane' } },
      { op: 'add', item: { type: 'sticky', id: 'mine', x: 40, y: 40, w: 120 } },
      { op: 'add', item: { type: 'sticky', id: 'theirs', x: 40, y: 40, w: 120, page: 'p2' } },
    ]);
    const moved = applyOps(doc, [{ op: 'move', ids: ['lane'], dx: 100, dy: 0 }]).doc;
    expect(moved.notes.mine!.x).toBe(140);
    expect(moved.notes.theirs!.x).toBe(40);
  });

  test('two items side by side join with one straight leg', () => {
    const { doc } = applyOps(seeded(), [
      { op: 'add', item: { type: 'board', file: 'Pay.html', near: { of: 'Main.html' } } },
      { op: 'connect', from: 'Main.html', to: 'Pay.html', id: 'a' },
    ]);
    expect(routeArrow(doc, doc.notes.a!)).toEqual([{ x: 1440, y: 450 }, { x: 1520, y: 450 }]);
  });
});

describe('mergeCanvas', () => {
  test('keeps both sides: an agent adds a sticky while a person moves a board', () => {
    const base = seeded();
    const mine = applyOps(base, [{ op: 'move', ids: ['Main.html'], dx: 50 }]).doc;
    const theirs = applyOps(base, [{ op: 'add', item: { type: 'sticky', id: 'agent1', x: 0, y: 1200, text: 'From the agent' } }]).doc;
    const merged = mergeCanvas(base, mine, theirs);
    expect(merged.boards['Main.html']!.x).toBe(50);
    expect(merged.notes.agent1!.text).toBe('From the agent');
  });

  test('field by field: different fields of one note both land; the same field goes to mine', () => {
    const base = seeded();
    const mine = applyOps(base, [{ op: 'update', id: 'd1', set: { text: 'Mine', x: 5 } }]).doc;
    const theirs = applyOps(base, [{ op: 'update', id: 'd1', set: { text: 'Theirs', fill: 'blue' } }]).doc;
    expect(mergeCanvas(base, mine, theirs).notes.d1).toMatchObject({ text: 'Mine', x: 5, fill: 'blue' });
  });

  test('a removal on one side and no change on the other removes it', () => {
    const base = seeded();
    const mine = applyOps(base, [{ op: 'remove', ids: ['d1'] }]).doc;
    expect(mergeCanvas(base, mine, base).notes.d1).toBeUndefined();
  });
});

describe('renderCanvasPage', () => {
  test('frames each board by its relative path and escapes note text', () => {
    const doc = applyOps(seeded(), [{ op: 'add', item: { type: 'sticky', id: 'x', x: 0, y: 0, text: '<script>alert(1)</script> **b**' } }]).doc;
    const html = renderCanvasPage(doc);
    expect(html).toContain('data-src="Main.html"');
    expect(html).toContain('&#60;script&#62;alert(1)&#60;/script&#62; <b>b</b>');
    expect(html).not.toContain('<script>alert(1)');
  });
});
