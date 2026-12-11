import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { REPO_ROOT as root } from '../src/fixtures/repo';

/**
 * Drives the REAL `.github/actions/docker-hub-cache/login.sh` with stubbed
 * `curl`, `aws` and `docker` first on PATH. The stubs log their arguments, and
 * `STUB_FAIL` makes one of them refuse the way AWS does.
 */
const script = resolve(root, '.github/actions/docker-hub-cache/login.sh');
const REGISTRY = '123456789012.dkr.ecr.eu-central-1.amazonaws.com';
const SECRET_KEY = 'stub-secret-access-key';
const SESSION_TOKEN = 'stub-session-token';
const PASSWORD = 'stub-ecr-password-eyJwYXlsb2FkIjoi';

const STUBS: Record<string, string> = {
  curl: String.raw`#!/usr/bin/env bash
printf 'curl %s\n' "$*" >>"$STUB_LOG"
[ "$STUB_FAIL" = curl ] && { echo "curl: (22) The requested URL returned error: 500" >&2; exit 22; }
printf '{"value":"stub-oidc-token"}'
`,
  aws: String.raw`#!/usr/bin/env bash
printf 'aws %s | session=%s\n' "$*" "$AWS_SESSION_TOKEN" >>"$STUB_LOG"
case "$1 $2" in
  "sts assume-role-with-web-identity")
    [ "$STUB_FAIL" = sts ] && { echo "An error occurred (AccessDenied) when calling the AssumeRoleWithWebIdentity operation" >&2; exit 254; }
    printf '{"AccessKeyId":"ASIASTUB","SecretAccessKey":"${SECRET_KEY}","SessionToken":"${SESSION_TOKEN}"}' ;;
  "ecr get-login-password")
    [ "$STUB_FAIL" = ecr ] && { echo "An error occurred (AccessDeniedException) when calling the GetAuthorizationToken operation" >&2; exit 254; }
    printf '%s' "${PASSWORD}" ;;
  *) echo "unexpected aws call: $*" >&2; exit 2 ;;
esac
`,
  docker: String.raw`#!/usr/bin/env bash
printf 'docker %s | stdin=%s\n' "$*" "$(cat)" >>"$STUB_LOG"
[ "$STUB_FAIL" = docker ] && { echo "Error response from daemon: login attempt failed" >&2; exit 1; }
echo "Login Succeeded"
`,
};

function run(env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'docker-hub-cache-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(dir, name), body);
    chmodSync(join(dir, name), 0o755);
  }
  const githubEnv = join(dir, 'github_env');
  const log = join(dir, 'stub.log');
  writeFileSync(githubEnv, '');
  const result = spawnSync('bash', [script], {
    encoding: 'utf8',
    env: {
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      HOME: dir,
      GITHUB_ENV: githubEnv,
      GITHUB_RUN_ID: '42',
      STUB_LOG: log,
      STUB_FAIL: '',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.example.test/oidc?api-version=2.0',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
      CACHE_ROLE: 'arn:aws:iam::123456789012:role/stub-role',
      CACHE_REGISTRY: REGISTRY,
      CACHE_PREFIX: 'docker-hub',
      ...env,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    githubEnv: readFileSync(githubEnv, 'utf8'),
    calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [],
  };
}

/** stdout minus the mask commands: what a reader of the log actually sees. */
const visible = (stdout: string) =>
  stdout
    .split('\n')
    .filter((line) => !line.startsWith('::add-mask::'))
    .join('\n');

describe('docker-hub-cache login.sh', () => {
  it('logs Docker in to the cache and exports its registry path', () => {
    const r = run();

    expect(r.status, r.stderr).toBe(0);
    expect(r.githubEnv).toBe(`DOCKER_HUB=${REGISTRY}/docker-hub\n`);
    // The role session lives as long as a build: an ECR token dies with it.
    const sts = r.calls.find((c) => c.startsWith('aws sts assume-role-with-web-identity'));
    expect(sts).toContain('--region eu-central-1');
    expect(sts).toContain('--duration-seconds 3600');
    expect(sts).toContain('--web-identity-token stub-oidc-token');
    expect(r.calls.find((c) => c.startsWith('aws ecr get-login-password'))).toContain(
      `--region eu-central-1 | session=${SESSION_TOKEN}`,
    );
    // The password goes in on stdin, never as an argument.
    expect(r.calls).toContain(`docker login --username AWS --password-stdin ${REGISTRY} | stdin=${PASSWORD}`);
    for (const secret of ['stub-oidc-token', SECRET_KEY, SESSION_TOKEN, PASSWORD]) {
      expect(r.stdout).toContain(`::add-mask::${secret}`);
      expect(visible(r.stdout)).not.toContain(secret);
    }
  });

  it.each(['curl', 'sts', 'ecr', 'docker'])('falls back to docker.io with a warning when %s refuses', (step) => {
    const r = run({ STUB_FAIL: step });

    expect(r.status, r.stderr).toBe(0);
    expect(r.githubEnv).toBe('DOCKER_HUB=docker.io\n');
    expect(r.stdout).toMatch(/^::warning title=Docker Hub cache not used::/m);
    if (step !== 'docker') expect(r.calls.some((c) => c.startsWith('docker '))).toBe(false);
    expect(visible(r.stdout)).not.toContain(PASSWORD);
  });

  it('fails a job that cannot mint an OIDC token: a workflow bug, not an outage', () => {
    const r = run({ ACTIONS_ID_TOKEN_REQUEST_URL: '' });

    expect(r.status).toBe(1);
    expect(r.stdout).toContain("Add 'permissions: id-token: write' to the job");
    expect(r.githubEnv).toBe('');
    expect(r.calls).toEqual([]);
  });

  it('refuses a registry that is not an ECR host', () => {
    const r = run({ CACHE_REGISTRY: 'registry-1.docker.io' });

    expect(r.status).toBe(1);
    expect(r.stdout).toContain('is not an ECR registry host');
    expect(r.githubEnv).toBe('');
  });
});
