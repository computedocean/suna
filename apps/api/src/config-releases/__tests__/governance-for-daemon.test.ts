import { describe, expect, test } from 'bun:test';
import { COMPILED_AGENT_CONFIG_GZ_CAPABILITY } from '@kortix/api-contract/compiled-agent-config-env';
import { CONFIG_VIEW_CAPABILITY, governanceForDaemon, viewForDaemon } from '../desired';

// A kortixd built before the gzip form stores a release's governance raw in its
// env, and every exec after that fails with E2BIG once it passes 128 KiB.
describe('governanceForDaemon', () => {
  type Descriptor = { compiled_governance: string | null; compiled_governance_etag: string | null; release_id: string };
  const small: Descriptor = { compiled_governance: '{"agent":{}}', compiled_governance_etag: 'e1', release_id: 'r' };
  const big: Descriptor = { compiled_governance: JSON.stringify({ agent: { a: { prompt: 'x'.repeat(140_000) } } }), compiled_governance_etag: 'e2', release_id: 'r' };

  test('a governance that fits in one env string reaches every daemon', () => {
    expect(governanceForDaemon(small, [])).toBe(small);
  });

  test('an oversized governance reaches only a daemon that declares the gzip form', () => {
    expect(governanceForDaemon(big, [COMPILED_AGENT_CONFIG_GZ_CAPABILITY])).toBe(big);
    const withheld = governanceForDaemon(big, []);
    // kortixd's descriptor schema rejects a governance without its etag (and the
    // reverse), so both go: an invalid descriptor boots the image default config.
    expect(withheld).toEqual({ ...big, compiled_governance: null, compiled_governance_etag: null });
    // The cached descriptor is not changed.
    expect(big.compiled_governance).not.toBeNull();
  });
});

// Drive-style Access Plan A5.2: only a daemon that cuts its kept releases to a view (kortixd PR7b) reads `view`.
describe('viewForDaemon', () => {
  const descriptor = { release_id: 'r', files: [] as string[] };
  const view = { key: 'c'.repeat(64) };

  test('not view mode: the descriptor as before, with no `view` key at all', () => {
    const { answer, viewBy } = viewForDaemon(descriptor, null, [CONFIG_VIEW_CAPABILITY]);
    expect([answer, viewBy]).toEqual([descriptor, 'none']);
    expect('view' in answer).toBe(false);
  });

  test('a daemon that declares config.view.v1 gets the key, in a new object: the cached descriptor is not changed', () => {
    const { answer, viewBy } = viewForDaemon(descriptor, view, ['agent-config.env-gz.v1', CONFIG_VIEW_CAPABILITY]);
    expect([answer, viewBy]).toEqual([{ ...descriptor, view: { key: view.key } }, 'descriptor']);
    expect('view' in descriptor).toBe(false);
  });

  test('an older daemon gets no `view`, and the caller queues its box for a restart (T31)', () => {
    const { answer, viewBy } = viewForDaemon(descriptor, view, ['agent-config.env-gz.v1']);
    expect([answer, viewBy]).toEqual([descriptor, 'restart']);
    expect('view' in answer).toBe(false);
  });

  test('the capability matches kortixd byte for byte', () => {
    expect(CONFIG_VIEW_CAPABILITY).toBe('config.view.v1');
  });
});
