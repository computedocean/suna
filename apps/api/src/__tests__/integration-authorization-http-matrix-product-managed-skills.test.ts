import { expect } from 'bun:test';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const skill = { name: 'kortix-system' };
const contracts = {
  'skills.managed.list': { input: {}, output: { skills: expect.arrayContaining([expect.objectContaining(skill)]), count: expect.any(Number) } },
  'skills.managed.get': { input: { params: skill }, output: { ...skill, body: expect.stringContaining('<skill name="kortix-system">') } },
  'skills.managed.files.get': { input: { params: skill, query: { path: 'SKILL.md' } }, output: { ...skill, path: 'SKILL.md', content: expect.stringContaining('<skill name="kortix-system">') } },
};

registerAuthorizationMatrix('product-managed-skills', Object.fromEntries(Object.entries(contracts).map(([operation, { input, output }]) => [
  operation, async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request(operation, input);
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : {
          state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') },
        });
      }
    } else {
      // These catalog reads authenticate the principal; workspace membership is not required.
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject(output);
    }
    expect((await cell.request(operation, { ...input, credential: '' })).status).toBe(401);
  },
])));
