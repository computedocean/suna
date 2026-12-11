import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import {
  resolveAuthor,
  COMMENT_MAX,
  addComment,
  deleteComment,
  deleteReply,
  readComments,
  replyTo,
  setResolved,
  writeComments,
  type DeckComment, clearOfPins, pinPlace, PIN_H, PIN_W } from './deck-comments-model';
import { parseDeck } from './deck-model';

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', { value: win.DOMParser, configurable: true, writable: true });
});

const deckWith = (body = '') => `<!doctype html>
<html data-kortix-deck="1" lang="en"><head><meta charset="utf-8"><title>T</title>
<style id="deck-theme">.slide{width:1920px;height:1080px}</style></head>
<body>
<section class="slide" data-slide="s1aaaaa"><h1 class="ts-title" data-el="e1aaaaa">Title</h1></section>
<section class="slide" data-slide="s2bbbbb"><p data-el="e2bbbbb">Body</p></section>
${body}</body></html>`;

const AUTHOR = { author: 'Ada Lovelace', authorId: 'u1' };
const NOW = () => new Date('2026-12-10T10:00:00.000Z');

const one = (over: Partial<DeckComment> = {}): DeckComment => ({
  id: 'c1',
  slideId: 's1aaaaa',
  elId: null,
  x: 100,
  y: 200,
  author: 'Ada Lovelace',
  authorId: 'u1',
  text: 'Hello',
  createdAt: '2026-12-10T10:00:00.000Z',
  resolved: false,
  replies: [],
  ...over,
});

describe('readComments', () => {
  test('a deck without the template has no comments', () => {
    expect(readComments(deckWith())).toEqual([]);
  });

  test('reads the JSON list in template[data-comments]', () => {
    const html = deckWith(`<template data-comments>${JSON.stringify([one()])}</template>`);
    expect(readComments(html)).toEqual([one()]);
  });

  test('malformed JSON is an empty list, never a throw', () => {
    expect(readComments(deckWith('<template data-comments>{not json</template>'))).toEqual([]);
    expect(readComments(deckWith('<template data-comments>{"a":1}</template>'))).toEqual([]);
    expect(readComments(deckWith('<template data-comments></template>'))).toEqual([]);
  });

  test('drops entries without an id, slide or text; fills the rest with safe defaults', () => {
    const raw = [
      { id: 'c1', slideId: 's1aaaaa', text: 'ok' },
      { slideId: 's1aaaaa', text: 'no id' },
      { id: 'c3', text: 'no slide' },
      { id: 'c4', slideId: 's1aaaaa', text: 42 },
      'string',
      null,
    ];
    const list = readComments(deckWith(`<template data-comments>${JSON.stringify(raw)}</template>`));
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'c1', elId: null, x: 0, y: 0, author: '', authorId: null, resolved: false, replies: [] });
  });

  test('caps text at COMMENT_MAX characters on read', () => {
    const long = 'x'.repeat(COMMENT_MAX + 50);
    const html = deckWith(`<template data-comments>${JSON.stringify([one({ text: long })])}</template>`);
    expect(readComments(html)[0].text).toHaveLength(COMMENT_MAX);
  });

  test('reads text with markup characters back exactly', () => {
    const text = 'a < b && c > d </template> "q"';
    const written = writeComments(deckWith(), [one({ text })]).html;
    expect(readComments(written)[0].text).toBe(text);
    // The closing tag in the text never ends the template early.
    expect(parseDeck(written).slides()).toHaveLength(2);
  });
});

describe('writeComments', () => {
  test('adds the template at the end of the body, after the slides', () => {
    const { html, slides } = writeComments(deckWith(), [one()]);
    expect(slides).toEqual(['s1aaaaa']);
    const doc = parseDeck(html).doc;
    const last = doc.body.lastElementChild!;
    expect(last.localName).toBe('template');
    expect(last.hasAttribute('data-comments')).toBe(true);
    expect(readComments(html)).toEqual([one()]);
  });

  test('replaces the list in place and keeps the slides byte for byte', () => {
    const start = writeComments(deckWith(), [one()]).html;
    const next = writeComments(start, [one({ text: 'Changed' })]).html;
    expect(readComments(next)[0].text).toBe('Changed');
    expect(next.match(/<template data-comments/g)).toHaveLength(1);
    const slidesOf = (h: string) => h.slice(h.indexOf('<section'), h.lastIndexOf('</section>'));
    expect(slidesOf(next)).toBe(slidesOf(start));
  });

  test('an empty list removes the template', () => {
    const start = writeComments(deckWith(), [one()]).html;
    expect(writeComments(start, []).html).not.toContain('data-comments');
  });
});

describe('comment ops', () => {
  test('addComment: random id, trimmed and capped text, author and time', () => {
    const a = addComment(deckWith(), { slideId: 's1aaaaa', elId: 'e1aaaaa', x: 0.5, y: 0.25, text: '  Hi  ', ...AUTHOR, now: NOW });
    const b = addComment(deckWith(), { slideId: 's1aaaaa', elId: null, x: 1, y: 1, text: 'y'.repeat(COMMENT_MAX + 1), ...AUTHOR, now: NOW });
    expect(a.comment.id).not.toBe(b.comment.id);
    expect(a.comment.id).toMatch(/^[a-z0-9]{7,}$/);
    expect(a.comment).toMatchObject({ slideId: 's1aaaaa', elId: 'e1aaaaa', x: 0.5, y: 0.25, text: 'Hi', author: 'Ada Lovelace', authorId: 'u1', createdAt: '2026-12-10T10:00:00.000Z', resolved: false, replies: [] });
    expect(b.comment.text).toHaveLength(COMMENT_MAX);
    expect(readComments(a.result.html)).toEqual([a.comment]);
  });

  test('addComment with empty text changes nothing', () => {
    const r = addComment(deckWith(), { slideId: 's1aaaaa', elId: null, x: 0, y: 0, text: '   ', ...AUTHOR, now: NOW });
    expect(r.result.slides).toEqual([]);
  });

  test('replyTo appends a reply; unknown id or empty text changes nothing', () => {
    const start = writeComments(deckWith(), [one()]).html;
    const r = replyTo(start, 'c1', { text: 'Yes', author: 'Kortix', authorId: null, now: NOW });
    const replies = readComments(r.html)[0].replies;
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ text: 'Yes', author: 'Kortix', authorId: null, createdAt: '2026-12-10T10:00:00.000Z' });
    expect(replyTo(start, 'nope', { text: 'x', ...AUTHOR }).slides).toEqual([]);
    expect(replyTo(start, 'c1', { text: ' ', ...AUTHOR }).slides).toEqual([]);
  });

  test('setResolved toggles; the same state is a no-op', () => {
    const start = writeComments(deckWith(), [one()]).html;
    const resolved = setResolved(start, 'c1', true);
    expect(readComments(resolved.html)[0].resolved).toBe(true);
    expect(setResolved(resolved.html, 'c1', true).slides).toEqual([]);
    expect(readComments(setResolved(resolved.html, 'c1', false).html)[0].resolved).toBe(false);
  });

  test('deleteComment and deleteReply', () => {
    const start = writeComments(deckWith(), [one({ replies: [{ id: 'r1', text: 'a', author: 'B', authorId: 'u2', createdAt: 'x' }] }), one({ id: 'c2' })]).html;
    expect(readComments(deleteReply(start, 'c1', 'r1').html)[0].replies).toEqual([]);
    expect(readComments(deleteComment(start, 'c1').html).map((c) => c.id)).toEqual(['c2']);
    expect(deleteComment(start, 'zz').slides).toEqual([]);
  });
});

describe('pinPlace', () => {
  const slide = { w: 1920, h: 1080 };
  const box = { x: 100, y: 300, w: 800, h: 100 };
  test('an element pin sits above the element at the clicked x', () => {
    expect(pinPlace({ x: 0.5, y: 0.5 }, box, slide, 0.5)).toEqual({ left: 250, top: 148 - PIN_H, below: false });
  });
  test('no room above: the pin flips below the element', () => {
    expect(pinPlace({ x: 0, y: 0 }, { ...box, y: 10 }, slide, 0.5)).toEqual({ left: 50, top: 57, below: true });
  });
  test('the pin stays inside the slide on the right and bottom', () => {
    const p = pinPlace({ x: 1, y: 0 }, { x: 1800, y: 1000, w: 120, h: 80 }, slide, 0.5);
    expect(p.left).toBe(960 - PIN_W);
    expect(p.top).toBeLessThanOrEqual(540 - PIN_H);
  });
  test('a point pin sits on its point, kept inside the slide', () => {
    expect(pinPlace({ x: 400, y: 200 }, null, slide, 0.5)).toEqual({ left: 200, top: 100 - PIN_H, below: false });
    expect(pinPlace({ x: 1910, y: 5 }, null, slide, 0.5)).toEqual({ left: 960 - PIN_W, top: 0, below: false });
  });
});

describe('clearOfPins', () => {
  const bar = { left: 100, top: 60, w: 300, h: 32 };
  test('moving down, a bar over a pin moves below it; null past the bottom limit', () => {
    const low = { left: 100, top: 300, w: 300, h: 32 };
    expect(clearOfPins(low, [{ left: 500, top: 300, w: 40, h: 24 }], 900, 8, 'down')).toBe(300);
    expect(clearOfPins(low, [{ left: 200, top: 310, w: 40, h: 24 }], 900, 8, 'down')).toBe(310 + 24 + 8);
    expect(clearOfPins(low, [{ left: 200, top: 310, w: 40, h: 24 }], 360, 8, 'down')).toBeNull();
  });
  test('a bar that covers no pin stays where it is', () => {
    expect(clearOfPins(bar, [{ left: 500, top: 70, w: 40, h: 24 }], 0, 8)).toBe(60);
  });
  test('a bar over a pin moves above it, with the gap', () => {
    expect(clearOfPins(bar, [{ left: 200, top: 70, w: 40, h: 24 }], 0, 8)).toBe(70 - 8 - 32);
  });
  test('it clears every pin it then meets', () => {
    const pins = [
      { left: 200, top: 70, w: 40, h: 24 },
      { left: 300, top: 40, w: 40, h: 24 },
    ];
    expect(clearOfPins(bar, pins, -100, 8)).toBe(40 - 8 - 32);
  });
  test('no room above the pins: null', () => {
    expect(clearOfPins(bar, [{ left: 200, top: 70, w: 40, h: 24 }], 40, 8)).toBeNull();
  });
});

describe('resolveAuthor', () => {
  const me = { author: 'Me Self', authorId: 'u-me', email: 'me@example.test' };
  const roster = new Map([['u-ana', { name: 'Ana Member', email: 'ana@example.test' }]]);

  test('a stored id of a project member shows the roster name, not the stored one', () => {
    expect(resolveAuthor({ author: 'Somebody Else', authorId: 'u-ana' }, me, roster)).toEqual({
      name: 'Ana Member',
      email: 'ana@example.test',
      verified: true,
    });
  });

  test('the signed-in person shows their own session name', () => {
    expect(resolveAuthor({ author: 'Forged', authorId: 'u-me' }, me, roster)).toEqual({
      name: 'Me Self',
      email: 'me@example.test',
      verified: true,
    });
  });

  test('an unknown id, no id, or a Kortix name stays the stored name, unverified', () => {
    for (const stored of [
      { author: 'Ana Member', authorId: 'u-unknown' },
      { author: 'Ana Member', authorId: null },
      { author: 'Kortix', authorId: null },
    ]) {
      expect(resolveAuthor(stored, me, roster)).toEqual({ name: stored.author, email: '', verified: false });
    }
  });

  test('a member with no name falls back to their email', () => {
    const r = new Map([['u-x', { name: null, email: 'x@example.test' }]]);
    expect(resolveAuthor({ author: 'Y', authorId: 'u-x' }, { ...me, authorId: null }, r).name).toBe('x@example.test');
  });
});
