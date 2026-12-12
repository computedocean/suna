import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

const bytes = Buffer.from('local synthetic runtime bytes\n');
const sha = createHash('sha256').update(bytes).digest('hex');
const entrypoint = '#!/bin/sh\nexit 0\n';
let directory = '';
// eslint-disable-next-line no-restricted-properties -- Runtime asset paths are documented per-process test seams.
const previous = { cli: process.env.KORTIX_SNAPSHOT_CLI_BIN_PATH, agent: process.env.KORTIX_SNAPSHOT_AGENT_BIN_PATH, entrypoint: process.env.KORTIX_SANDBOX_ENTRYPOINT_PATH };
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'authorization-runtime-'));
  await writeFile(join(directory, 'cli'), bytes);
  await writeFile(join(directory, 'agent'), bytes);
  await writeFile(join(directory, 'entrypoint'), entrypoint);
  // eslint-disable-next-line no-restricted-properties -- Point digest and streaming at owned fixture files, never installed binaries.
  process.env.KORTIX_SNAPSHOT_CLI_BIN_PATH = join(directory, 'cli');
  // eslint-disable-next-line no-restricted-properties -- Owned fixture file.
  process.env.KORTIX_SNAPSHOT_AGENT_BIN_PATH = join(directory, 'agent');
  // eslint-disable-next-line no-restricted-properties -- Owned fixture file.
  process.env.KORTIX_SANDBOX_ENTRYPOINT_PATH = join(directory, 'entrypoint');
});
afterAll(async () => {
  for (const [key, value] of Object.entries({ KORTIX_SNAPSHOT_CLI_BIN_PATH: previous.cli, KORTIX_SNAPSHOT_AGENT_BIN_PATH: previous.agent, KORTIX_SANDBOX_ENTRYPOINT_PATH: previous.entrypoint })) {
    // eslint-disable-next-line no-restricted-properties -- Restore documented per-process test seams.
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await rm(directory, { recursive: true, force: true });
});

const operations = ['runtime_assets.manifest.get', 'runtime_assets.cli.download', 'runtime_assets.agent.download', 'runtime_assets.entrypoint.download', 'runtime_assets.chunks.get', 'runtime_assets.chunk.download', 'runtime_assets.managed_skills.get'];
registerAuthorizationMatrix('apps-runtime', Object.fromEntries(operations.map(operation => [operation, async cell => {
  const params: Record<string, string> | undefined = operation === 'runtime_assets.chunks.get' ? { component: 'cli' } : operation === 'runtime_assets.chunk.download' ? { sha256: sha } : undefined;
  const response = await cell.request(operation, { params });
  // Internal bootstrap endpoints require a valid credential, not a human role
  // or connector policy. The daemon must fetch bytes under an agent token too.
  expect(response.status, `${operation}/${cell.caller}/${cell.role}/${cell.policy}`).toBe(200);
  if (operation === 'runtime_assets.manifest.get') expect(await response.json()).toMatchObject({ cli_sha256: sha, cli_size: bytes.length, components: { agent: { sha256: sha, size: bytes.length }, cli: { sha256: sha, size: bytes.length } } });
  else if (operation === 'runtime_assets.chunks.get') expect(await response.json()).toMatchObject({ sha256: sha, size: bytes.length, chunks: [sha] });
  else if (operation === 'runtime_assets.managed_skills.get') {
    const body = await response.json();
    expect(body.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(body.files).toEqual(expect.any(Array));
    expect(response.headers.get('etag')).toBe(`"${body.hash}"`);
  } else {
    expect(await response.text()).toBe(operation === 'runtime_assets.entrypoint.download' ? entrypoint : bytes.toString());
    expect(response.headers.get('etag')).toBe(`"${operation === 'runtime_assets.entrypoint.download' ? createHash('sha256').update(entrypoint).digest('hex') : sha}"`);
  }
  const unauthenticated = await cell.request(operation, { params, credential: 'kortix_pat_invalid_fixture' });
  expect(unauthenticated.status).toBe(401);
}])));
