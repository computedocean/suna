import { describe, expect, test } from 'bun:test';

import { rb2bMayLoad } from './rb2b';

const GRANTED = 'cookieyes-consent=' + encodeURIComponent('consentid:x,consent:yes,action:yes,necessary:yes,analytics:yes,advertisement:yes');
const DENIED = 'cookieyes-consent=' + encodeURIComponent('consentid:x,consent:no,action:yes,necessary:yes,analytics:no,advertisement:no');
// A US visitor before answering: the region default writes the grant without an action.
const US_DEFAULT = 'cookieyes-consent=' + encodeURIComponent('consentid:x,consent:yes,action:,necessary:yes,analytics:yes,advertisement:yes');
// Elsewhere before answering: no grant, no action.
const UNANSWERED = 'cookieyes-consent=' + encodeURIComponent('consentid:x,consent:no,action:,necessary:yes,analytics:no,advertisement:no');

const base = { hostname: 'kortix.com', desktop: false, cookie: GRANTED, localOptIn: false };

describe('rb2bMayLoad', () => {
  test('kortix.com loads it once advertising is granted, by the visitor or by the US default', () => {
    expect(rb2bMayLoad(base)).toBe(true);
    expect(rb2bMayLoad({ ...base, hostname: 'www.kortix.com' })).toBe(true);
    expect(rb2bMayLoad({ ...base, cookie: US_DEFAULT })).toBe(true);
  });

  test('no grant, no script: rejected, unanswered, or no banner cookie yet', () => {
    expect(rb2bMayLoad({ ...base, cookie: DENIED })).toBe(false);
    expect(rb2bMayLoad({ ...base, cookie: UNANSWERED })).toBe(false);
    expect(rb2bMayLoad({ ...base, cookie: '' })).toBe(false);
  });

  test('never in the desktop app', () => {
    expect(rb2bMayLoad({ ...base, desktop: true })).toBe(false);
  });

  test('never on dev, staging, previews, self-hosted or white-label hosts', () => {
    for (const hostname of ['dev.kortix.com', 'staging.kortix.com', 'preview.kortix.com', 'kortix.example.com', 'app.customer.test']) {
      expect(rb2bMayLoad({ ...base, hostname })).toBe(false);
    }
  });

  test('a local run loads it only with the opt-in', () => {
    expect(rb2bMayLoad({ ...base, hostname: 'localhost' })).toBe(false);
    expect(rb2bMayLoad({ ...base, hostname: 'localhost', localOptIn: true })).toBe(true);
    expect(rb2bMayLoad({ ...base, hostname: 'rb2b.localhost', localOptIn: true })).toBe(true);
    // The opt-in never widens a deployed host.
    expect(rb2bMayLoad({ ...base, hostname: 'dev.kortix.com', localOptIn: true })).toBe(false);
  });
});
