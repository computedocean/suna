/**
 * The stored callback state that a `kortix://auth/callback` link must match
 * (callback-state.ts). An emailed sign-in link lives an hour: the email holds
 * the link only, and a person may open it well after the send.
 */
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
// The one shared in-memory AsyncStorage (stores/in-memory-async-storage.test.ts allows no other mock).
import { storage as store } from '@/stores/in-memory-async-storage';

mock.module('./oauth-admission', () => ({ armOAuthAdmission: () => {} }));

const { consumeAuthCallbackState, createAuthCallbackState, EMAIL_LINK_STATE_TTL_MS } = await import('./callback-state');

const START = new Date('2026-12-11T10:00:00Z');
const minutes = (n: number) => new Date(START.getTime() + n * 60_000);

beforeEach(() => {
  store.clear();
  setSystemTime(START);
});
afterEach(() => setSystemTime());

test('an emailed link state still opens the app after 59 minutes, and not after 61', async () => {
  const state = await createAuthCallbackState({ ttlMs: EMAIL_LINK_STATE_TTL_MS });
  setSystemTime(minutes(59));
  expect(await consumeAuthCallbackState(state)).toBe(true);

  const late = await createAuthCallbackState({ ttlMs: EMAIL_LINK_STATE_TTL_MS });
  setSystemTime(minutes(59 + 61));
  expect(await consumeAuthCallbackState(late)).toBe(false);
});

test('any other callback state keeps the 10-minute lifetime', async () => {
  const state = await createAuthCallbackState();
  setSystemTime(minutes(11));
  expect(await consumeAuthCallbackState(state)).toBe(false);
});

test('a state works once', async () => {
  const state = await createAuthCallbackState({ ttlMs: EMAIL_LINK_STATE_TTL_MS });
  expect(await consumeAuthCallbackState(state)).toBe(true);
  expect(await consumeAuthCallbackState(state)).toBe(false);
});
