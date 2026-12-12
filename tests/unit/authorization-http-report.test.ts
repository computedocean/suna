import { expect, test } from 'vitest';
import { authorizationHttpReport } from '../src/core/authorization-http-report';

const inventory = ['a.get', 'a.list', 'b.get', 'b.list'].map(id => ({ id, exposure: 'agent', family: id[0] }));
function cases(operation: string) {
  return ['person', 'my-kortix', 'named-agent', 'child', 'cron', 'service-account'].flatMap(caller =>
    ['owner', 'manager', 'member', 'none'].flatMap(personRole =>
      ['allow', 'ask-approve', 'ask-deny', 'deny'].map(policy => ({
        operation, caller, personRole, policy, agentPolicyApplies: caller !== 'person' && caller !== 'service-account', result: 'pass' as const,
      })),
    ),
  );
}

test('aggregates only complete, successful operations across family shards', () => {
  const report = authorizationHttpReport([
    { inventory, cases: cases('a.get') },
    { inventory: [...inventory].reverse(), cases: [
      ...cases('b.get').slice(1),
      ...cases('b.list').slice(1),
      { ...cases('b.list')[0], result: 'fail' },
    ] },
  ]);
  expect(report.cases).toHaveLength(287);
  expect(report.families).toEqual({
    a: { registered: 2, passed: 1, failed: 0, notRun: 1 },
    b: { registered: 2, passed: 0, failed: 1, notRun: 1 },
  });
  expect(report.uncovered).toEqual(['a.list']);
});

test('preserves verified cases while identifying a missing report from the same run', () => {
  const report = authorizationHttpReport([{ inventory, cases: cases('a.get') }], ['integration-missing.test.ts']);
  expect(report.cases).toHaveLength(96);
  expect(report.uncovered).toEqual(['a.list', 'b.get', 'b.list']);
  expect(report.missingSuites).toEqual(['integration-missing.test.ts']);
});

test('marks an all-missing run without inventing inventory or passing cases', () => {
  expect(authorizationHttpReport([], ['integration-timed-out.test.ts'])).toEqual({
    cases: [], inventory: [], families: {}, uncovered: [], missingSuites: ['integration-timed-out.test.ts'],
  });
  expect(() => authorizationHttpReport([])).toThrow('Authorization HTTP registry is empty');
});

test('rejects duplicate verdicts and overlapping shard ownership rather than inflating coverage', () => {
  const full = cases('a.get');
  expect(() => authorizationHttpReport([{ inventory, cases: [...full.slice(1), full[1]] }])).toThrow('Duplicate authorization verdict');
  expect(() => authorizationHttpReport([{ inventory, cases: full }, { inventory, cases: full }])).toThrow('Duplicate authorization shard ownership');
});

test('rejects evidence for a distinct registry or an unregistered operation', () => {
  expect(() => authorizationHttpReport([{ inventory, cases: cases('a.get') }, { inventory: inventory.slice(1), cases: [] }])).toThrow('disagree on the registry');
  expect(() => authorizationHttpReport([{ inventory, cases: cases('unregistered') }])).toThrow('Unknown authorization operation');
});
