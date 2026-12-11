import { describe, expect, test } from 'bun:test';

import { identityKinds, identityOn, toggleCapability } from './agent-identity';

describe('toggleCapability', () => {
  test('adds and removes, kept in BOT_CAPABILITIES order', () => {
    expect(toggleCapability(['browser', 'vault'], 'payments', true)).toEqual(['vault', 'payments', 'browser']);
    expect(toggleCapability(['vault', 'browser'], 'vault', false)).toEqual(['browser']);
    expect(toggleCapability([], 'payments', false)).toEqual([]);
  });
});

describe('identityKinds and identityOn', () => {
  test('each capability on in the workspace; the folder lives in Files', () => {
    expect(identityKinds({ builtin: false }, ['vault', 'browser'])).toEqual(['vault', 'browser']);
    expect(identityKinds({ builtin: false }, [])).toEqual([]);
    expect(identityKinds({ builtin: true }, ['payments'])).toEqual(['payments']);
  });
  test('the folder is on unless switched off; a capability is on when the agent lists it', () => {
    expect(identityOn({ capabilities: [], drive_enabled: undefined }, 'drive')).toBe(true);
    expect(identityOn({ capabilities: [], drive_enabled: false }, 'drive')).toBe(false);
    expect(identityOn({ capabilities: ['vault'] }, 'vault')).toBe(true);
    expect(identityOn({ capabilities: undefined }, 'payments')).toBe(false);
  });
});
