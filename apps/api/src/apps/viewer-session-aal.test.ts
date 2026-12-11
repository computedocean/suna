/**
 * The second factor an App cookie records, from `access-session` to the viewer
 * token mint.
 *
 * A viewer token counts as MFA-verified only when the cookie it was minted from
 * was opened by a browser session at aal2. A cookie opened without it (before
 * the account required MFA, or for a PAT or agent session token) never gains it
 * (Strix review of #12419). A renewal keeps it only for 8 h after the access
 * link that proved it (Strix review of #12423, 2026-11-11).
 */
import { describe, expect, test } from 'bun:test';
import { appAccessCookieName, appAccessSecret, appAccessSessionUrl, createAppAccessToken, verifyAppAccessToken } from './access';
import { appViewerSessionAal, appViewerSessionProvenance, authorizeAppRequest, renewedAppAccessCookie } from './public-proxy-access';
import { __setPasswordChangeLoaderForTests } from '../shared/password-change';

// No database here: nobody in this suite changed their password.
__setPasswordChangeLoaderForTests(async () => null);

const APP_ID = '00000000-0000-4000-a000-0000000000b1';
const VIEWER = '00000000-0000-4000-a000-0000000000b2';
const OTHER = '00000000-0000-4000-a000-0000000000b3';
const app = { appId: APP_ID, accessMode: 'public', accessRevision: 3, projectId: '00000000-0000-4000-a000-0000000000b4' } as never;
const origin = 'https://dev-crm-0123456789abcdef.apps.kortix.com';
const now = new Date('2026-11-11T12:00:00Z');

const cookieValue = (aal?: 'aal2', over: { userId?: string; revision?: number; expiresAt?: Date } = {}) =>
  createAppAccessToken(
    { appId: APP_ID, kind: 'kortix', userId: VIEWER, aal, revision: 3, expiresAt: new Date(Date.now() + 3600_000), ...over },
    appAccessSecret(),
  );
const withCookie = (value: string, path = '/') =>
  new Request(`${origin}${path}`, { headers: { cookie: `${appAccessCookieName(false)}=${value}` } });
const payloadOf = (setCookie: string | null) =>
  verifyAppAccessToken(setCookie!.split(';')[0]!.split('=').slice(1).join('='), APP_ID, appAccessSecret(), now)!;

describe('the App cookie records the second factor of the session that opened it', () => {
  test('access-session marks the link only when asked to; redeeming keeps exactly that', async () => {
    for (const aal of ['aal2', undefined] as const) {
      const link = new URL(appAccessSessionUrl(`${origin}/`, { appId: APP_ID, accessRevision: 3 }, VIEWER, new Date(), aal).url);
      expect(verifyAppAccessToken(link.searchParams.get('__kortix_access') ?? '', APP_ID)?.aal).toBe(aal);
      const redeemed = await authorizeAppRequest(new Request(link), link, app, async () => true);
      expect(redeemed?.status).toBe(303);
      expect(payloadOf(redeemed!.headers.get('set-cookie')).aal).toBe(aal);
    }
  });

  test('the viewer token gets aal2 only from a cookie that records it, for the viewer it names', () => {
    const url = new URL(`${origin}/_kortix/viewer`);
    expect(appViewerSessionAal(withCookie(cookieValue('aal2')), url, app, VIEWER)).toBe('aal2');
    expect(appViewerSessionAal(withCookie(cookieValue()), url, app, VIEWER)).toBeUndefined();
    // A bearer credential named someone else; the cookie's level is not theirs.
    expect(appViewerSessionAal(withCookie(cookieValue('aal2')), url, app, OTHER)).toBeUndefined();
    // An access-policy save (revision bump) ends the cookie and its level.
    expect(appViewerSessionAal(withCookie(cookieValue('aal2', { revision: 2 })), url, app, VIEWER)).toBeUndefined();
    expect(appViewerSessionAal(new Request(url), url, app, VIEWER)).toBeUndefined();
  });

  test('a renewal keeps the level for 8 h after the link that proved it, never longer', () => {
    const url = new URL(`${origin}/_kortix/token`);
    const halfSpent = new Date(now.getTime() + 2 * 3600_000);
    const nowSeconds = Math.floor(now.getTime() / 1000);
    const renewed = (aal: 'aal2' | undefined, authTime?: number) =>
      payloadOf(renewedAppAccessCookie(
        withCookie(createAppAccessToken(
          { appId: APP_ID, kind: 'kortix', userId: VIEWER, aal, authTime, revision: 3, expiresAt: halfSpent },
          appAccessSecret(),
        )),
        url, app, VIEWER, now,
      ));
    // The renewal at the half-life (4 h after the link) keeps it: the App's viewer token still passes MFA.
    expect(renewed('aal2', nowSeconds - 4 * 3600).aal).toBe('aal2');
    expect(renewed('aal2', nowSeconds - 4 * 3600).userId).toBe(VIEWER);
    // 8 h after the link the level ends, whatever the cookie says.
    expect(renewed('aal2', nowSeconds - 8 * 3600).aal).toBeUndefined();
    // A cookie with no proven time, or no level, never gains one.
    expect(renewed('aal2').aal).toBeUndefined();
    expect(renewed(undefined, nowSeconds - 3600).aal).toBeUndefined();
  });
});


describe('App access-session provenance survives redemption and renewal', () => {
  test('browser and access-link cookies keep their original provenance and timestamp', async () => {
    for (const sessionKind of ['browser', 'access_link'] as const) {
      const openedAt = new Date();
      const link = new URL(appAccessSessionUrl(origin, app, VIEWER, openedAt, undefined, sessionKind).url);
      const linkPayload = verifyAppAccessToken(link.searchParams.get('__kortix_access') ?? '', APP_ID);
      expect(linkPayload?.sessionKind).toBe(sessionKind);
      expect(linkPayload?.authTime).toBe(Math.floor(openedAt.getTime() / 1000));
      const redeemed = await authorizeAppRequest(new Request(link), link, app, async () => true);
      const cookie = redeemed?.headers.get('set-cookie');
      expect(cookie).toBeTruthy();
      const value = cookie?.split(';')[0]?.split('=').slice(1).join('=') ?? '';
      const redeemedPayload = verifyAppAccessToken(value, APP_ID);
      expect(redeemedPayload?.sessionKind).toBe(sessionKind);
      expect(redeemedPayload?.authTime).toBe(linkPayload?.authTime);
      const later = new Date(openedAt.getTime() + 5 * 3600_000);
      const renewed = renewedAppAccessCookie(withCookie(value), new URL(origin), app, VIEWER, later);
      expect(renewed).toBeTruthy();
      const renewedValue = renewed?.split(';')[0]?.split('=').slice(1).join('=') ?? '';
      const renewedPayload = verifyAppAccessToken(renewedValue, APP_ID, appAccessSecret(), later);
      expect(renewedPayload?.sessionKind).toBe(sessionKind);
      expect(renewedPayload?.authTime).toBe(linkPayload?.authTime);
    }
  });

  test('an unclassified access-session caller defaults to access_link', () => {
    const link = new URL(appAccessSessionUrl(origin, app, VIEWER).url);
    expect(verifyAppAccessToken(link.searchParams.get('__kortix_access') ?? '', APP_ID)?.sessionKind).toBe('access_link');
  });
});


test('provenance is not borrowed across viewers, revisions, missing or legacy cookies', () => {
  const signed = createAppAccessToken({ appId: APP_ID, kind: 'kortix', userId: VIEWER,
    revision: 3, sessionKind: 'browser', authTime: 900, expiresAt: new Date(Date.now() + 3600_000) });
  const url = new URL(origin);
  expect(appViewerSessionProvenance(withCookie(signed), url, app, VIEWER)).toEqual({ sessionKind: 'browser', authTime: 900 });
  expect(appViewerSessionProvenance(withCookie(signed), url, app, OTHER)).toEqual({});
  expect(appViewerSessionProvenance(withCookie(signed), url, { appId: APP_ID, accessMode: 'public', accessRevision: 4 }, VIEWER)).toEqual({});
  expect(appViewerSessionProvenance(new Request(url), url, app, VIEWER)).toEqual({});
  expect(appViewerSessionProvenance(withCookie(cookieValue()), url, app, VIEWER).sessionKind).toBeUndefined();
});
