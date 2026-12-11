import { beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { readComments, writeComments, type DeckComment } from './deck-comments-model';
import { mergeAgentEdit, notesConflict, restoreElements, slideConflict } from './deck-merge';
import { parseDeck } from './deck-model';

beforeAll(() => {
  const win = new Window({ url: 'http://localhost' });
  Object.defineProperty(globalThis, 'DOMParser', { value: win.DOMParser, configurable: true, writable: true });
});

const HEAD = `<head><meta charset="utf-8"><title>T</title><style id="deck-theme">.slide{width:1920px}</style></head>`;
const deck = (slides: string) => `<!doctype html>\n<html data-kortix-deck="1" lang="en">${HEAD}<body>${slides}</body></html>`;

const s1 = (title = 'Title', sub = 'Sub', extra = '') =>
  `<section class="slide" data-slide="s1aaaaa"><h1 data-el="e1aaaaa">${title}</h1><p data-el="e2aaaaa">${sub}</p>${extra}<aside class="notes">n</aside></section>`;
const s2 = (body = 'Body') => `<section class="slide" data-slide="s2bbbbb"><p data-el="e3bbbbb">${body}</p></section>`;

const text = (html: string, id: string) => parseDeck(html).element(id)?.textContent ?? null;

describe('mergeAgentEdit', () => {
  test('nothing edited by the person: the agent text as it is', () => {
    const base = deck(s1() + s2());
    const theirs = deck(s1('Hello') + s2());
    const r = mergeAgentEdit(base, base, theirs);
    expect(r.html).toBe(theirs);
    expect(r.conflicts).toEqual([]);
  });

  test('the person edited an element the agent did not touch: the person keeps it', () => {
    const base = deck(s1() + s2());
    const mine = deck(s1('Title', 'My sub') + s2());
    const theirs = deck(s1('Hello') + s2());
    const r = mergeAgentEdit(base, mine, theirs);
    expect(text(r.html, 'e1aaaaa')).toBe('Hello');
    expect(text(r.html, 'e2aaaaa')).toBe('My sub');
    expect(r.conflicts).toEqual([]);
  });

  test('both changed one element: the agent wins and the element is reported', () => {
    const base = deck(s1() + s2());
    const mine = deck(s1('Mine') + s2('Mine too'));
    const theirs = deck(s1('Hello') + s2());
    const r = mergeAgentEdit(base, mine, theirs);
    expect(text(r.html, 'e1aaaaa')).toBe('Hello');
    expect(text(r.html, 'e3bbbbb')).toBe('Mine too');
    expect(r.conflicts).toEqual(['e1aaaaa']);
  });

  test('both made the same change: no conflict', () => {
    const base = deck(s1() + s2());
    const same = deck(s1('Hello') + s2());
    expect(mergeAgentEdit(base, same, same).conflicts).toEqual([]);
  });

  test('an element the person added stays, after its previous sibling', () => {
    const base = deck(s1() + s2());
    const mine = deck(s1('Title', 'Sub', '<p data-el="e9zzzzz">New</p>') + s2());
    const theirs = deck(s1('Hello') + s2());
    const r = mergeAgentEdit(base, mine, theirs);
    const slide = parseDeck(r.html).slide('s1aaaaa')!;
    expect([...slide.querySelectorAll('[data-el]')].map((e) => e.getAttribute('data-el'))).toEqual(['e1aaaaa', 'e2aaaaa', 'e9zzzzz']);
    expect(slide.lastElementChild!.localName).toBe('aside');
  });

  test('an element the person deleted goes, unless the agent changed it', () => {
    const base = deck(s1() + s2());
    const mine = deck(`<section class="slide" data-slide="s1aaaaa"><h1 data-el="e1aaaaa">Title</h1><aside class="notes">n</aside></section>` + s2());
    expect(parseDeck(mergeAgentEdit(base, mine, deck(s1('Hello') + s2())).html).element('e2aaaaa')).toBeNull();
    const agentTouched = mergeAgentEdit(base, mine, deck(s1('Title', 'Agent sub') + s2()));
    expect(text(agentTouched.html, 'e2aaaaa')).toBe('Agent sub');
    expect(agentTouched.conflicts).toEqual(['e2aaaaa']);
  });

  test('a moved group keeps the person box while the agent edits a child', () => {
    const group = (style: string, a: string) =>
      `<section class="slide" data-slide="s1aaaaa"><div data-el="g1ggggg" style="${style}"><p data-el="c1ccccc">${a}</p><p data-el="c2ccccc">B</p></div></section>`;
    const base = deck(group('left:0px', 'A'));
    const mine = deck(group('left:50px', 'A'));
    const theirs = deck(group('left:0px', 'Agent A'));
    const r = mergeAgentEdit(base, mine, theirs);
    const g = parseDeck(r.html).element('g1ggggg')!;
    expect(g.getAttribute('style')).toBe('left:50px');
    expect(text(r.html, 'c1ccccc')).toBe('Agent A');
    expect(r.conflicts).toEqual([]);
  });

  test('a slide the person added stays after the slide before it', () => {
    const base = deck(s1() + s2());
    const added = `<section class="slide" data-slide="s9zzzzz"><p data-el="e8zzzzz">Added</p></section>`;
    const mine = deck(s1() + added + s2());
    const r = mergeAgentEdit(base, mine, deck(s1('Hello') + s2()));
    expect(parseDeck(r.html).slides().map((s) => s.id)).toEqual(['s1aaaaa', 's9zzzzz', 's2bbbbb']);
  });

  test('the person types notes, the agent restyles the slide: both stay, no conflict', () => {
    const base = deck(s1() + s2());
    const mine = deck(s1().replace('>n<', '>my notes<') + s2());
    const theirs = deck(s1().replace('class="slide"', 'class="slide dark"') + s2());
    const r = mergeAgentEdit(base, mine, theirs);
    const out = parseDeck(r.html);
    expect(out.slides()[0].notes).toBe('my notes');
    expect(out.slideElements()[0].classList.contains('dark')).toBe(true);
    expect(r.conflicts).toEqual([]);
  });

  test('both rewrote the notes: the agent\'s stand, the conflict is named, and Undo brings the person\'s back', () => {
    const base = deck(s1() + s2());
    const mine = deck(s1().replace('>n<', '>my notes<') + s2());
    const theirs = deck(s1().replace('>n<', '>agent notes<') + s2());
    const r = mergeAgentEdit(base, mine, theirs);
    expect(parseDeck(r.html).slides()[0].notes).toBe('agent notes');
    expect(r.conflicts).toEqual([notesConflict('s1aaaaa')]);
    const undone = restoreElements(r.html, mine, r.conflicts);
    expect(parseDeck(undone.html).slides()[0].notes).toBe('my notes');
    expect(undone.slides).toEqual(['s1aaaaa']);
  });

  test('both changed the slide\'s attributes: the agent\'s stand, the conflict is named, and Undo restores the person\'s', () => {
    const base = deck(s1() + s2());
    const mine = deck(s1().replace('class="slide"', 'class="slide light"') + s2());
    const theirs = deck(s1().replace('class="slide"', 'class="slide dark"') + s2());
    const r = mergeAgentEdit(base, mine, theirs);
    expect(parseDeck(r.html).slideElements()[0].className).toBe('slide dark');
    expect(r.conflicts).toEqual([slideConflict('s1aaaaa')]);
    const undone = restoreElements(r.html, mine, r.conflicts);
    expect(parseDeck(undone.html).slideElements()[0].className).toBe('slide light');
  });

  test('speaker notes the person typed stay when the agent left the slide', () => {
    const base = deck(s1() + s2());
    const mine = deck(s1().replace('>n<', '>my notes<') + s2());
    const r = mergeAgentEdit(base, mine, deck(s1('Hello') + s2()));
    expect(parseDeck(r.html).slides()[0].notes).toBe('my notes');
    expect(text(r.html, 'e1aaaaa')).toBe('Hello');
  });

  test('ungroup during the turn: the lifted-out children stay when the group goes', () => {
    const group = (inner: string) => `<div data-el="g1ggggg" style="left:0">${inner}</div>`;
    const kids = '<p data-el="k1kkkkk">A</p><p data-el="k2kkkkk">B</p>';
    const slide = (body: string, title = 'Title') =>
      `<section class="slide" data-slide="s1aaaaa"><h1 data-el="e1aaaaa">${title}</h1>${body}<aside class="notes">n</aside></section>`;
    const base = deck(slide(group(kids)));
    const mine = deck(slide(kids));
    const theirs = deck(slide(group(kids), 'Hello'));
    const r = mergeAgentEdit(base, mine, theirs);
    const d = parseDeck(r.html);
    expect(d.element('g1ggggg')).toBeNull();
    expect(d.element('k1kkkkk')?.parentElement?.getAttribute('data-slide')).toBe('s1aaaaa');
    expect(d.element('k2kkkkk')?.parentElement?.getAttribute('data-slide')).toBe('s1aaaaa');
    expect(text(r.html, 'e1aaaaa')).toBe('Hello');
    expect(r.conflicts).toEqual([]);
  });

  test('a theme change, <html> attributes and the title the person changed stay', () => {
    const at = (theme: string, lang: string, title: string, slides: string) =>
      `<!doctype html>\n<html data-kortix-deck="1" lang="${lang}"><head><meta charset="utf-8"><title>${title}</title><style id="deck-theme">${theme}</style></head><body>${slides}</body></html>`;
    const base = at(':root{--a:1}', 'en', 'T', s1() + s2());
    const mine = at(':root{--a:2}', 'de', 'Mine', s1() + s2());
    const theirs = at(':root{--a:1}', 'en', 'T', s1('Hello') + s2());
    const r = mergeAgentEdit(base, mine, theirs);
    const doc = parseDeck(r.html).doc;
    expect(doc.querySelector('style#deck-theme')?.textContent).toBe(':root{--a:2}');
    expect(doc.documentElement.getAttribute('lang')).toBe('de');
    expect(doc.title).toBe('Mine');
    expect(text(r.html, 'e1aaaaa')).toBe('Hello');
  });

  test('a theme both changed: the agent version wins', () => {
    const at = (theme: string) =>
      `<!doctype html>\n<html data-kortix-deck="1"><head><title>T</title><style id="deck-theme">${theme}</style></head><body>${s1()}</body></html>`;
    const r = mergeAgentEdit(at('a{}'), at('b{}'), at('c{}'));
    expect(parseDeck(r.html).doc.querySelector('style#deck-theme')?.textContent).toBe('c{}');
  });

  test('a slide reorder the person made stays', () => {
    const s3 = '<section class="slide" data-slide="s3ccccc"><p data-el="e5ccccc">Three</p></section>';
    const base = deck(s1() + s2() + s3);
    const mine = deck(s2() + s1() + s3);
    const theirs = deck(s1('Hello') + s2() + s3);
    const r = mergeAgentEdit(base, mine, theirs);
    expect(parseDeck(r.html).slides().map((s) => s.id)).toEqual(['s2bbbbb', 's1aaaaa', 's3ccccc']);
    expect(text(r.html, 'e1aaaaa')).toBe('Hello');
  });

  test('an element the person moved to another slide stays there', () => {
    const base = deck(s1() + s2());
    const mine = deck(
      `<section class="slide" data-slide="s1aaaaa"><h1 data-el="e1aaaaa">Title</h1><aside class="notes">n</aside></section>` +
        `<section class="slide" data-slide="s2bbbbb"><p data-el="e3bbbbb">Body</p><p data-el="e2aaaaa">Sub</p></section>`,
    );
    const theirs = deck(s1('Hello') + s2());
    const r = mergeAgentEdit(base, mine, theirs);
    const d = parseDeck(r.html);
    expect(d.element('e2aaaaa')?.closest('section')?.getAttribute('data-slide')).toBe('s2bbbbb');
    expect(d.doc.querySelectorAll('[data-el="e2aaaaa"]').length).toBe(1);
    expect(text(r.html, 'e1aaaaa')).toBe('Hello');
  });

  test('an element the person reordered within its slide stays in that order', () => {
    const base = deck(s1() + s2());
    const mine = deck(
      `<section class="slide" data-slide="s1aaaaa"><p data-el="e2aaaaa">Sub</p><h1 data-el="e1aaaaa">Title</h1><aside class="notes">n</aside></section>` + s2(),
    );
    const r = mergeAgentEdit(base, mine, deck(s1('Hello') + s2()));
    const ids = [...parseDeck(r.html).doc.querySelectorAll('[data-slide="s1aaaaa"] > [data-el]')].map((e) => e.getAttribute('data-el'));
    expect(ids).toEqual(['e2aaaaa', 'e1aaaaa']);
  });

  test('a slide the person deleted goes, unless the agent changed it', () => {
    const base = deck(s1() + s2());
    const mine = deck(s1());
    // The agent left slide 2 alone: it goes, with its elements.
    const gone = mergeAgentEdit(base, mine, deck(s1('Hello') + s2()));
    expect(parseDeck(gone.html).slides().map((s) => s.id)).toEqual(['s1aaaaa']);
    expect(parseDeck(gone.html).element('e3bbbbb')).toBeNull();
    // The agent changed slide 2: it stays whole.
    const kept = mergeAgentEdit(base, mine, deck(s1('Hello') + s2('Agent body')));
    expect(parseDeck(kept.html).slides().map((s) => s.id)).toEqual(['s1aaaaa', 's2bbbbb']);
    expect(text(kept.html, 'e3bbbbb')).toBe('Agent body');
  });

  test('a theme both changed is reported, so the toast shows', () => {
    const at = (theme: string) =>
      `<!doctype html>\n<html data-kortix-deck="1"><head><title>T</title><style id="deck-theme">${theme}</style></head><body>${s1()}</body></html>`;
    expect(mergeAgentEdit(at('a{}'), at('b{}'), at('c{}')).conflicts).toEqual(['deck-theme']);
  });

  test('a comment the person deleted during the turn stays deleted when the agent also wrote comments', () => {
    const mk = (id: string, t = 'hi'): DeckComment => ({
      id, slideId: 's1aaaaa', elId: null, x: 1, y: 2, author: 'A', authorId: 'u', text: t,
      createdAt: '', resolved: false, replies: [],
    });
    const base = writeComments(deck(s1() + s2()), [mk('c1'), mk('c2')]).html;
    const mine = writeComments(deck(s1() + s2()), [mk('c2')]).html;
    const theirs = writeComments(deck(s1('Hello') + s2()), [mk('c1'), mk('c2'), mk('c3', 'agent')]).html;
    const r = mergeAgentEdit(base, mine, theirs);
    expect(readComments(r.html).map((c) => c.id).sort()).toEqual(['c2', 'c3']);
  });

  test('comments added during the turn survive an agent write', () => {
    const c: DeckComment = {
      id: 'c1', slideId: 's1aaaaa', elId: null, x: 1, y: 2, author: 'A', authorId: 'u', text: 'hi',
      createdAt: '', resolved: false, replies: [],
    };
    const base = deck(s1() + s2());
    const mine = writeComments(base, [c]).html;
    const r = mergeAgentEdit(base, mine, deck(s1('Hello') + s2()));
    expect(readComments(r.html)).toEqual([c]);
    expect(text(r.html, 'e1aaaaa')).toBe('Hello');
  });
});

describe('restoreElements', () => {
  test('puts the person version of the named elements back', () => {
    const current = deck(s1('Hello', 'Agent') + s2());
    const mine = deck(s1('Mine', 'Mine sub') + s2());
    const r = restoreElements(current, mine, ['e1aaaaa']);
    expect(text(r.html, 'e1aaaaa')).toBe('Mine');
    expect(text(r.html, 'e2aaaaa')).toBe('Agent');
    expect(r.slides).toEqual(['s1aaaaa']);
  });

  test('an id in neither side is skipped', () => {
    const current = deck(s1() + s2());
    expect(restoreElements(current, current, ['nope']).slides).toEqual([]);
  });

  test('an element the agent deleted comes back at the person place', () => {
    const mine = deck(s1('Title', 'Mine sub') + s2());
    const current = deck(
      `<section class="slide" data-slide="s1aaaaa"><h1 data-el="e1aaaaa">Hello</h1><aside class="notes">n</aside></section>` + s2(),
    );
    const r = restoreElements(current, mine, ['e2aaaaa']);
    const ids = [...parseDeck(r.html).doc.querySelectorAll('[data-slide="s1aaaaa"] > [data-el]')].map((e) => e.getAttribute('data-el'));
    expect(ids).toEqual(['e1aaaaa', 'e2aaaaa']);
    expect(text(r.html, 'e2aaaaa')).toBe('Mine sub');
    expect(text(r.html, 'e1aaaaa')).toBe('Hello');
    expect(r.slides).toEqual(['s1aaaaa']);
  });

  test('the person position comes back too', () => {
    const mine = deck(
      `<section class="slide" data-slide="s1aaaaa"><h1 data-el="e1aaaaa">Title</h1><aside class="notes">n</aside></section>` +
        `<section class="slide" data-slide="s2bbbbb"><p data-el="e3bbbbb">Body</p><p data-el="e2aaaaa">Mine sub</p></section>`,
    );
    const current = deck(s1('Title', 'Agent sub') + s2());
    const r = restoreElements(current, mine, ['e2aaaaa']);
    const d = parseDeck(r.html);
    expect(d.element('e2aaaaa')?.closest('section')?.getAttribute('data-slide')).toBe('s2bbbbb');
    expect(d.doc.querySelectorAll('[data-el="e2aaaaa"]').length).toBe(1);
    expect(text(r.html, 'e2aaaaa')).toBe('Mine sub');
    expect(r.slides.sort()).toEqual(['s1aaaaa', 's2bbbbb']);
  });

  test('the theme conflict puts the person theme back', () => {
    const at = (theme: string) =>
      `<!doctype html>\n<html data-kortix-deck="1"><head><title>T</title><style id="deck-theme">${theme}</style></head><body>${s1()}</body></html>`;
    const r = restoreElements(at('agent{}'), at('mine{}'), ['deck-theme']);
    expect(parseDeck(r.html).doc.querySelector('style#deck-theme')?.textContent).toBe('mine{}');
    expect(r.slides).toEqual(['s1aaaaa']);
  });

  test('an element the person deleted goes again', () => {
    const mine = deck(
      `<section class="slide" data-slide="s1aaaaa"><h1 data-el="e1aaaaa">Title</h1><aside class="notes">n</aside></section>` + s2(),
    );
    const current = deck(s1('Title', 'Agent sub') + s2());
    const r = restoreElements(current, mine, ['e2aaaaa']);
    expect(parseDeck(r.html).element('e2aaaaa')).toBeNull();
    expect(r.slides).toEqual(['s1aaaaa']);
  });
});
