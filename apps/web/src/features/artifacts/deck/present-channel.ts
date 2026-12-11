/**
 * Present mode's logic, framework-free: which slides are shown, the index math, the typed slide
 * number, the key map and the messages both presenting windows exchange.
 *
 * The audience view and the presenter window run from one state. Every change is a
 * `PresentCommand` applied with `reducePresent`, and the same command goes out, with the session's
 * `sid`, on
 * `BroadcastChannel(presentChannelName(artifactId))`, so another window of the same origin that
 * presents this deck follows it.
 */

export type PresentScreen = 'slide' | 'black' | 'white';

export interface PresentState {
  /** The position in the presented order (skipped slides left out). */
  index: number;
  /** The slide id at `index`: the editor shows this slide when presenting ends. */
  id: string | null;
  screen: PresentScreen;
  ended: boolean;
}

/** One change to the present state. */
export type PresentCommand =
  | { type: 'goto'; index: number; id?: string }
  | { type: 'black'; on: boolean }
  | { type: 'white'; on: boolean }
  | { type: 'end' };

/**
 * A command as it goes out on the channel: `sid` names the presenting session (a random id made
 * when presenting starts), so two tabs presenting the same deck never drive each other.
 */
export type PresentMessage = PresentCommand & { sid: string };

export type PresentAction =
  | 'next'
  | 'prev'
  | 'first'
  | 'last'
  | 'enter'
  | 'digit'
  | 'black'
  | 'white'
  | 'exit';

export const presentChannelName = (artifactId: string) => `kortix-deck-${artifactId}`;

/** The ids of the slides present mode shows: every slide without `data-skip`, in deck order. */
export function presentableSlides(slides: readonly { id: string; skip: boolean }[]): string[] {
  return slides.filter((s) => !s.skip).map((s) => s.id);
}

/**
 * Where presenting starts: the current slide, or for a skipped one the next shown slide after
 * it (else the last shown slide before it).
 */
export function startIndex(
  slides: readonly { id: string; skip: boolean }[],
  order: readonly string[],
  currentId: string | null,
): number {
  if (!order.length) return 0;
  const at = slides.findIndex((s) => s.id === currentId);
  if (at < 0) return 0;
  for (let i = at; i < slides.length; i++) {
    const pos = order.indexOf(slides[i].id);
    if (pos >= 0) return pos;
  }
  for (let i = at - 1; i >= 0; i--) {
    const pos = order.indexOf(slides[i].id);
    if (pos >= 0) return pos;
  }
  return 0;
}

/** `index + delta`, held inside `[0, count - 1]`. ±Infinity goes to the first or last slide. */
export function stepIndex(index: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return Math.min(Math.max(index + delta, 0), count - 1);
}

/** Keys typed more than this long after the last digit start a new number. */
export const DIGIT_TIMEOUT_MS = 2000;
const MAX_DIGITS = 4;

/** Add a typed digit to the slide-number buffer. */
export function pushDigit(buffer: string, digit: string, now: number, lastAt: number): string {
  const base = now - lastAt > DIGIT_TIMEOUT_MS ? '' : buffer;
  return (base + digit).slice(-MAX_DIGITS);
}

/** The index the typed slide number (1-based) jumps to, or null when nothing was typed. */
export function commitDigits(buffer: string, count: number): number | null {
  if (!buffer || count <= 0) return null;
  const n = Number.parseInt(buffer, 10);
  if (!Number.isFinite(n)) return null;
  return stepIndex(n - 1, 0, count);
}

export function initialPresent(order: readonly string[], index: number): PresentState {
  const i = stepIndex(index, 0, order.length);
  return { index: i, id: order[i] ?? null, screen: 'slide', ended: false };
}

/** Apply one message. Returns the same object when nothing changes. */
export function reducePresent(
  state: PresentState,
  msg: PresentCommand,
  order: readonly string[],
): PresentState {
  switch (msg?.type) {
    case 'goto': {
      const byId = msg.id ? order.indexOf(msg.id) : -1;
      const index = byId >= 0 ? byId : stepIndex(Math.trunc(msg.index) || 0, 0, order.length);
      const id = order[index] ?? null;
      if (index === state.index && id === state.id && state.screen === 'slide') return state;
      return { ...state, index, id, screen: 'slide' };
    }
    case 'black':
    case 'white': {
      const screen: PresentScreen = msg.on ? msg.type : 'slide';
      return screen === state.screen ? state : { ...state, screen };
    }
    case 'end':
      return state.ended ? state : { ...state, ended: true };
    default:
      return state;
  }
}

/** The deck changed while presenting: stay on the same slide, else at the same place. */
export function rebasePresent(state: PresentState, order: readonly string[]): PresentState {
  const at = state.id ? order.indexOf(state.id) : -1;
  const index = at >= 0 ? at : stepIndex(state.index, 0, order.length);
  const id = order[index] ?? null;
  return index === state.index && id === state.id ? state : { ...state, index, id };
}

/** True for a value received on the channel that is a well-formed message of session `sid`. */
export function isPresentMessage(value: unknown, sid: string): value is PresentMessage {
  const v = value as PresentMessage | null;
  if (!v || typeof v !== 'object' || !sid || v.sid !== sid) return false;
  if (v.type === 'goto') return typeof v.index === 'number';
  if (v.type === 'black' || v.type === 'white') return typeof v.on === 'boolean';
  return v.type === 'end';
}

/** The present-mode action of a key press, or null to leave it to the browser. */
export function presentKey(e: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}): PresentAction | null {
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  switch (e.key) {
    case 'ArrowRight':
    case 'ArrowDown':
    case ' ':
    case 'PageDown':
    case 'n':
    case 'N':
      return 'next';
    case 'ArrowLeft':
    case 'ArrowUp':
    case 'PageUp':
    case 'Backspace':
    case 'p':
    case 'P':
      return 'prev';
    case 'Home':
      return 'first';
    case 'End':
      return 'last';
    case 'Enter':
      return 'enter';
    case 'Escape':
      return 'exit';
    case 'b':
    case 'B':
      return 'black';
    case 'w':
    case 'W':
    case '.':
      return 'white';
    default:
      return /^[0-9]$/.test(e.key) ? 'digit' : null;
  }
}

/** Elapsed time as `mm:ss`; minutes keep counting past 59. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const mm = Math.floor(total / 60);
  const ss = total % 60;
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}
