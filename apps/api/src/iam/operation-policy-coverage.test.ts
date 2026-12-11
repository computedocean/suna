import { describe, expect, test } from 'bun:test';
import { listOperations } from '@kortix/sdk';
import { isHumanOnlyAction } from '@kortix/shared/workspace-actions';
import { decideKortixOperation } from './kortix-rules';

// Contract of the policy layer only. An `always_run` verdict is permission to
// reach the handler, not proof that a particular caller may use the endpoint.
const catalog = listOperations();

// These actions always wait for a person when made available to agents. An
// agent's rule cannot waive review for changes to secret access or agent policy.
const requiresReview = new Set([
  'connectors.policies.set',
  'connectors.workspace_policies.set',
  'connectors.policy_sets.set',
  'connectors.policy_sets.rename',
  'connectors.policy_sets.delete',
  'connectors.sensitive.set',
  'secret_resources.grants.set',
  'secret_resources.access.set',
  'gateway.keys.list',
]);

for (const exposure of ['agent', 'human'] as const) {
  const operations = catalog.filter((operation) => operation.exposure === exposure);
  describe(`${exposure} operation policy (${operations.length} operations)`, () => {
    test('catalog includes this exposure', () => expect(operations.length).toBeGreaterThan(0));
    for (const operation of operations) {
      test(operation.id, () => {
        const allowVerdict = isHumanOnlyAction(operation.action) || requiresReview.has(operation.id)
          ? 'require_approval' : 'always_run';
        for (const policy of ['always_run', 'require_approval', 'block'] as const) {
          const expected = exposure === 'human' ? 'block' : policy === 'always_run' ? allowVerdict : policy;
          for (const agent of ['mykortix', 'fixture-named-agent']) {
            const decision = decideKortixOperation({
              operation: { ...operation, tags: [] },
              grant: { agent, permissions: 'all', connectors: 'all' },
              projectPolicies: [],
              setPolicies: [{ match: operation.id, action: policy }],
            });
            expect({ agent, policy, verdict: decision.action }).toEqual({ agent, policy, verdict: expected });
          }
        }
      });
    }
  });
}
