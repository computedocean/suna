import { afterAll, beforeAll, expect } from 'bun:test';
import { config } from '../config';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const realFetch = globalThis.fetch;
const originalToken = config.GITHUB_TOKEN;
const originalVersion = config.SANDBOX_VERSION_OVERRIDE;
const date = '2026-01-02';
const timestamp = `${date}T00:00:00Z`;
const stable = { version: '2.0.0', channel: 'stable', date, title: 'Synthetic stable release' };
const dev = { version: 'dev-1234abcd', channel: 'dev', date, title: 'Dev build 1234abcd', sha: '1234abcd' };

beforeAll(() => {
  config.GITHUB_TOKEN = '';
  config.SANDBOX_VERSION_OVERRIDE = stable.version;
  globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === 'https://api.github.com/repos/kortix-ai/CompanyOS/releases?per_page=20') {
      return Response.json([{ tag_name: `v${stable.version}`, name: stable.title, published_at: timestamp, body: 'Synthetic release notes', draft: false, prerelease: false }]);
    }
    if (url === 'https://hub.docker.com/v2/repositories/kortix/kortix-sandbox/tags/?page_size=100&ordering=last_updated') {
      return Response.json({ results: [{ name: dev.version, last_updated: timestamp }] });
    }
    throw new Error('Unexpected fetch in the local release-feed fixture');
  }, { preconnect: realFetch.preconnect });
});

afterAll(() => {
  globalThis.fetch = realFetch;
  config.GITHUB_TOKEN = originalToken;
  config.SANDBOX_VERSION_OVERRIDE = originalVersion;
});

async function publicReleaseRead(cell: AuthorizationMatrixCell, operation: string, expected: object, query?: Record<string, string>) {
  for (const credential of [undefined, '']) {
    const response = await cell.request(operation, { credential, query });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expected);
  }
}

registerAuthorizationMatrix('platform-release-read', {
  'platform.sandbox_version.latest.get': async (cell) => {
    await publicReleaseRead(cell, 'platform.sandbox_version.latest.get', stable, { channel: 'stable' });
    await publicReleaseRead(cell, 'platform.sandbox_version.latest.get', dev, { channel: 'dev' });
  },
  'platform.sandbox_version.list': async (cell) => {
    await publicReleaseRead(cell, 'platform.sandbox_version.list', {
      current: { version: stable.version, channel: stable.channel },
      versions: [{ ...stable, body: 'Synthetic release notes', current: true }, { ...dev, current: false }],
    });
  },
  'platform.sandbox_version.changelog.get': async (cell) => {
    await publicReleaseRead(cell, 'platform.sandbox_version.changelog.get', {
      changelog: [{ ...stable, description: 'Synthetic release notes', changes: [] }],
    }, { channel: 'stable' });
  },
});
