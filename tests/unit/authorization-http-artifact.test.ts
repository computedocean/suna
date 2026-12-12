import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { REPO_ROOT } from '../src/fixtures/repo';

const inventory = ['a.get', 'b.get'].map(id => ({ id, family: id[0], exposure: 'agent' }));
function cases(operation: string) {
  return ['person', 'my-kortix', 'named-agent', 'child', 'cron', 'service-account'].flatMap(caller =>
    ['owner', 'manager', 'member', 'none'].flatMap(personRole =>
      ['allow', 'ask-approve', 'ask-deny', 'deny'].map(policy => ({
        operation, caller, personRole, policy, agentPolicyApplies: caller !== 'person' && caller !== 'service-account', result: 'pass',
      })),
    ),
  );
}

const script = join(REPO_ROOT, 'tests/bin/authorization-http-artifact.ts');

test('publishes complete evidence and fails on missing, nonpassing or duplicate shards', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'auth-http-artifact-'));
  const output = join(cwd, 'tests/test-results/authorization-http-matrix.json');
  const read = () => JSON.parse(readFileSync(output, 'utf8'));
  const run = () => spawnSync('bun', [script, 'authorization-shards', '2'], { cwd, encoding: 'utf8' });
  const writeShard = (index: number, operation: string, result = 'pass', count = 96) => {
    const path = join(cwd, 'authorization-shards', `authorization-http-matrix-${index}`);
    mkdirSync(path, { recursive: true });
    const rows = cases(operation);
    rows[0].result = result;
    writeFileSync(join(path, 'authorization-http-matrix.json'), JSON.stringify({ inventory, cases: rows.slice(0, count) }));
  };
  try {
    writeShard(1, 'a.get');
    expect(run().status).toBe(1);
    expect(read()).toMatchObject({ missingSuites: ['authorization-http-matrix-2'], uncovered: ['b.get'] });
    writeShard(2, 'b.get');
    expect(run().status).toBe(0);
    expect(read()).toMatchObject({ cases: [...cases('a.get'), ...cases('b.get')], missingSuites: [], uncovered: [] });
    writeShard(2, 'b.get', 'pass', 95);
    expect(run().status).toBe(1);
    expect(read().families.b.notRun).toBe(1);
    writeShard(2, 'b.get', 'fail');
    expect(run().status).toBe(1);
    expect(read().families.b.failed).toBe(1);
    writeShard(2, 'a.get');
    const duplicate = run();
    expect(duplicate.status).toBe(1);
    expect(duplicate.stderr).toContain('Duplicate authorization shard ownership: a.get');
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
