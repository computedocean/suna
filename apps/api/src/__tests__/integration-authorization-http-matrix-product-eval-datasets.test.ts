import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { config } from '../config';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const previousKey = config.PLATINUM_API_KEY;
config.PLATINUM_API_KEY = 'synthetic-inert-unusable';
const reads: string[] = [];
const transport = spyOn(globalThis, 'fetch');
beforeAll(() => transport.mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  reads.push(url.toString());
  if (url.hostname === 'raw.githubusercontent.com' && url.pathname === '/harbor-framework/harbor/main/registry.json') {
    return Response.json([{ name: 'synthetic-legacy', version: '1', description: 'Synthetic legacy dataset', tasks: [{ path: 'tasks/one' }] }]);
  }
  if (url.hostname === 'ofhuhcpkvzjlejydnvyd.supabase.co' && url.pathname === '/rest/v1/dataset_version') {
    return Response.json([{ id: 'synthetic-version', content_hash: '1'.repeat(64), revision: 2, description: 'Synthetic Hub dataset', yanked_at: null, package: { name: 'synthetic', org: { name: 'fixture' } }, dataset_version_task: [{ count: 3 }], dataset_version_tag: [{ tag: 'latest' }] }]);
  }
  throw new Error(`Unexpected outbound request in local dataset fixture: ${url.origin}${url.pathname}`);
}, { preconnect: globalThis.fetch.preconnect })));
afterAll(() => { transport.mockRestore(); config.PLATINUM_API_KEY = previousKey; });

registerAuthorizationMatrix('product-eval-datasets', {
  'evals.datasets.list': async (cell: AuthorizationMatrixCell) => {
    const operation = 'evals.datasets.list';
    const before = [...reads];
    const allowed = cell.role !== 'none' || cell.caller === 'service-account';
    const response = await cell.request(operation);
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
      expect(reads).toEqual(before);
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(reads).toEqual(before);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        expect(await cell.held(id)).toMatchObject(cell.decision === 'deny' ? { state: 'cancelled' } : { state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') } });
      }
    } else if (allowed) {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ registry_error: null, datasets: expect.arrayContaining([
        expect.objectContaining({ name: 'fixture/synthetic', kind: 'hub', version: '2', n_tasks: 3 }),
        expect.objectContaining({ name: 'synthetic-legacy', kind: 'registry', version: '1', n_tasks: 1 }),
        expect.objectContaining({ kind: 'builtin' }),
      ]) });
    } else {
      expect(response.status).toBe(403);
      expect(reads).toEqual(before);
    }
  },
}, { metadata: { experimental: { evals: true } } });
