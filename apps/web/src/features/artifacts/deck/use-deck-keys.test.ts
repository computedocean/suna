import { describe, expect, test } from 'bun:test';

import { createFocusTracker, deckOwnsFocus, layerKeepsKeys } from './use-deck-keys';

/** A node that contains itself and the nodes listed. */
const box = (...inside: object[]) => {
  const self = { contains: (n: unknown): boolean => n === self || inside.includes(n as object) };
  return self;
};

describe('deckOwnsFocus', () => {
  const body = {};
  const inRoot = {};
  const inHeader = {};
  const inChat = {};
  const root = box(inRoot);
  const header = box(inHeader);
  const at = (focused: object | null, lastInside = false) =>
    deckOwnsFocus({
      focused: focused as Element | null,
      body: body as HTMLElement,
      root: root as unknown as HTMLElement,
      header: header as unknown as HTMLElement,
      lastInside,
    });

  test('focus inside the editor root or its header controls belongs to the deck', () => {
    expect(at(inRoot)).toBe(true);
    expect(at(root)).toBe(true);
    expect(at(inHeader)).toBe(true);
  });

  test('focus elsewhere (the chat beside the deck) does not', () => {
    expect(at(inChat)).toBe(false);
    expect(at(inChat, true)).toBe(false);
    expect(at(null, true)).toBe(false);
  });

  test('the body counts only when the last focus before it was inside the deck', () => {
    expect(at(body, true)).toBe(true);
    expect(at(body, false)).toBe(false);
  });

  test('without a header slot, only the root counts', () => {
    expect(
      deckOwnsFocus({
        focused: inHeader as Element,
        body: body as HTMLElement,
        root: root as unknown as HTMLElement,
        header: null,
        lastInside: true,
      }),
    ).toBe(false);
  });
});

describe('createFocusTracker', () => {
  const body = {};
  const inRoot = {};
  const inHeader = {};
  const chatText = {};
  const root = box(inRoot);
  const header = box(inHeader);
  const tracker = () =>
    createFocusTracker(
      () => root as unknown as HTMLElement,
      () => header as unknown as HTMLElement,
      body as HTMLElement,
    );

  test('focus in the deck, then on the body: the body still belongs to the deck', () => {
    const t = tracker();
    t.onFocusIn(inRoot as Node);
    t.onFocusIn(body as Node);
    expect(t.lastInside()).toBe(true);
  });

  test('a press on text outside the deck (no focus moves) ends it', () => {
    const t = tracker();
    t.onFocusIn(inRoot as Node);
    t.onPointerDown(chatText as Node);
    expect(t.lastInside()).toBe(false);
  });

  test('a press inside the deck or its header keeps it', () => {
    const t = tracker();
    t.onPointerDown(inHeader as Node);
    expect(t.lastInside()).toBe(true);
    t.onPointerDown(inRoot as Node);
    expect(t.lastInside()).toBe(true);
  });
});

describe('layerKeepsKeys', () => {
  const root = {};
  /** A focused node whose nearest menu or dialog is `layer`. */
  const focusedIn = (layer: object | null) => ({ closest: () => layer }) as unknown as Element;

  test('a menu or dialog opened from the editor keeps its own keys', () => {
    const menu = { contains: () => false };
    expect(layerKeepsKeys(focusedIn(menu), root as HTMLElement)).toBe(true);
  });

  test('a dialog that holds the deck (the session panel card) leaves the keys to the deck', () => {
    const card = { contains: (n: unknown) => n === root };
    expect(layerKeepsKeys(focusedIn(card), root as HTMLElement)).toBe(false);
  });

  test('no menu or dialog around the focus: the deck keys apply', () => {
    expect(layerKeepsKeys(focusedIn(null), root as HTMLElement)).toBe(false);
  });
});
