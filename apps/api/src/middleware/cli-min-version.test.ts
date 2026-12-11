import { afterEach, describe, expect, it } from 'bun:test';
import { Hono } from 'hono';
import { config } from '../config';
import { BUILT_IN_CLI_MIN_VERSION, effectiveCliMinimum, outdatedCliVersion, rejectOutdatedCli } from './cli-min-version';

const app = new Hono();
app.use('/v1/*', rejectOutdatedCli);
app.get('/v1/accounts', (c) => c.json({ ok: true }));

const saved = config.CLI_MIN_VERSION;
afterEach(() => Object.assign(config, { CLI_MIN_VERSION: saved }));
const get = (version?: string, bearer?: string) =>
  app.request('/v1/accounts', {
    headers: {
      ...(version ? { 'X-Kortix-Client-Version': version } : {}),
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
  });

describe('outdatedCliVersion', () => {
  it('names a CLI below the minimum and passes the rest', () => {
    expect(outdatedCliVersion('cli/0.14.8', '0.14.13')).toBe('0.14.8');
    expect(outdatedCliVersion('cli/0.13.54-dev', '0.14.13')).toBe('0.13.54');
    expect(outdatedCliVersion('cli/0.14.13', '0.14.13')).toBeNull();
    expect(outdatedCliVersion('cli/0.14.13-dev.3604bad5', '0.14.13')).toBeNull();
    expect(outdatedCliVersion('cli/1.0.0', 'v0.15')).toBeNull();
    expect(outdatedCliVersion('cli/0.14.99', '0.15')).toBe('0.14.99');
  });

  it('judges only a CLI with a numeric version', () => {
    expect(outdatedCliVersion('cli/dev', '0.14.13')).toBeNull();
    expect(outdatedCliVersion('mobile/1.5.3', '9.9.9')).toBeNull();
    expect(outdatedCliVersion(undefined, '0.14.13')).toBeNull();
  });
});

describe('rejectOutdatedCli', () => {
  it('answers 426 with the update command to an old CLI', async () => {
    Object.assign(config, { CLI_MIN_VERSION: '0.18.9' });
    const res = await get('cli/0.18.8');
    expect(res.status).toBe(426);
    expect(await res.json()).toEqual({
      error: 'This Kortix CLI (0.18.8) is older than this server supports (minimum 0.18.9). Update it: kortix update',
      code: 'cli_too_old',
      minimum_version: '0.18.9',
    });
  });

  it('passes a current CLI, another client, and a request with no version', async () => {
    Object.assign(config, { CLI_MIN_VERSION: '0.18.9' });
    expect((await get('cli/0.18.20')).status).toBe(200);
    expect((await get('mobile/1.5.3')).status).toBe(200);
    expect((await get('cli/dev')).status).toBe(200);
    expect((await get()).status).toBe(200);
  });
});

describe('the built-in minimum', () => {
  // A CLI before 0.18.8 sends a credential in a WebSocket URL (`?token=`,
  // `?ws_ticket=`, the computer link's `?ticket=`), which this API refuses.
  // v0.18.7 was cut before the change; 0.18.8 is the first release with it.
  it('is 0.18.8', () => {
    expect(BUILT_IN_CLI_MIN_VERSION).toBe('0.18.8');
  });

  it('refuses an older CLI when CLI_MIN_VERSION is unset', async () => {
    Object.assign(config, { CLI_MIN_VERSION: '' });
    const res = await get('cli/0.18.7');
    expect(res.status).toBe(426);
    expect(((await res.json()) as { minimum_version: string }).minimum_version).toBe('0.18.8');
    expect((await get('cli/0.18.8')).status).toBe(200);
    expect((await get('cli/0.18.8-dev.3604bad5')).status).toBe(200);
  });

  // A server never asks for a CLI newer than its own release: the CLI of that
  // release is the newest one `kortix update` can install. The dev API reports
  // `0.18.7-dev.<sha>` until the next promote, and so does every dev CLI.
  it('never exceeds the release this server serves', () => {
    expect(effectiveCliMinimum('', '0.18.7-dev.cc0bf35a')).toBe('0.18.7');
    expect(effectiveCliMinimum('', '0.18.7')).toBe('0.18.7');
    expect(effectiveCliMinimum('', '0.18.8')).toBe('0.18.8');
    expect(effectiveCliMinimum('', '0.19.0-staging.1a2b3c4d')).toBe('0.18.8');
    expect(effectiveCliMinimum('', 'dev')).toBe('0.18.8');
    expect(effectiveCliMinimum('0.13.0', '0.18.7')).toBe('0.18.7');
  });

  it('an operator CLI_MIN_VERSION is applied as set', () => {
    expect(effectiveCliMinimum('0.19.2', '0.18.7')).toBe('0.19.2');
  });

  it('a lower CLI_MIN_VERSION cannot lower it', async () => {
    Object.assign(config, { CLI_MIN_VERSION: '0.13.0' });
    const res = await get('cli/0.14.8');
    expect(res.status).toBe(426);
    expect(((await res.json()) as { minimum_version: string }).minimum_version).toBe('0.18.8');
  });

  it('a higher CLI_MIN_VERSION raises it', async () => {
    Object.assign(config, { CLI_MIN_VERSION: '0.19.2' });
    const res = await get('cli/0.19.1');
    expect(res.status).toBe(426);
    expect(((await res.json()) as { minimum_version: string }).minimum_version).toBe('0.19.2');
    expect((await get('cli/0.19.2')).status).toBe(200);
  });

  // A box runs the CLI its image baked until it converges on the API's runtime
  // assets (at boot and turn end). Its calls carry the sandbox's own token and
  // never open these WebSockets, so an agent's turn is not cut off mid-way.
  it('passes the CLI inside a sandbox, which calls with the sandbox token', async () => {
    Object.assign(config, { CLI_MIN_VERSION: '' });
    expect((await get('cli/0.18.6+0fd19a2b', 'kortix_sb_abc')).status).toBe(200);
    expect((await get('cli/0.18.6+0fd19a2b', 'kortix_pat_abc')).status).toBe(426);
  });
});

describe('CLI_MIN_VERSION validation', () => {
  const boot = (value: string) =>
    Bun.spawnSync(['bun', '--env-file=scripts/test.env', '-e', "await import('./src/config')"], {
      cwd: new URL('../..', import.meta.url).pathname,
      env: { ...process.env, CLI_MIN_VERSION: value },
    });

  it('boots with major.minor.patch and refuses a typo', () => {
    expect(boot('0.14.13').exitCode).toBe(0);
    const bad = boot('0,14');
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toContain('CLI_MIN_VERSION');
  });
});
