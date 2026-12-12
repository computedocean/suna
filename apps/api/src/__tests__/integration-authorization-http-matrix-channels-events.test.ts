import { expect } from 'bun:test';
import { appendEvent } from '../events/log';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const operations = ['events.list', 'events.catalog.get', 'events.types.list', 'events.get'];

registerAuthorizationMatrix('channels-events', Object.fromEntries(operations.map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const seeded = await appendEvent(cell.projectId, { type: 'matrix.fixture.recorded', source: 'matrix', data: { marker: operation } });
  const params = operation === 'events.get' ? { eventId: seeded.id } : undefined;
  const checkOutput = (output: unknown) => {
    if (operation === 'events.list') expect(output).toMatchObject({ events: expect.arrayContaining([expect.objectContaining({ id: seeded.id, type: 'matrix.fixture.recorded', data: { marker: operation } })]), head_cursor: expect.any(String) });
    if (operation === 'events.get') expect(output).toMatchObject({ event: { id: seeded.id, type: 'matrix.fixture.recorded', source: 'matrix' }, causes: [], effects: [], sessions: [], handled: 'ignored', handlers: [] });
    if (operation === 'events.catalog.get') expect(output).toMatchObject({ sources: [expect.objectContaining({ kind: 'kortix', connector: null, title: 'Kortix', events: expect.arrayContaining([expect.objectContaining({ type: 'session.turn.completed' })]) })] });
    if (operation === 'events.types.list') expect(output).toMatchObject({ types: expect.arrayContaining([expect.objectContaining({ type: 'matrix.fixture.recorded', count: 3 })]) });
  };
  const response = await cell.request(operation, { params });
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      const result = await cell.held(id);
      if (cell.decision === 'deny') expect(result).toMatchObject({ state: 'cancelled' });
      else {
        expect(result).toMatchObject({ state: 'ok' });
        const outcome = result?.outcome;
        if (!outcome || typeof outcome !== 'object' || !('output_preview' in outcome) || typeof outcome.output_preview !== 'string') throw new Error('Missing replay output');
        // Held outcomes redact arrays; direct controls check full responses.
        expect(JSON.parse(outcome.output_preview).status).toBe(200);
      }
    }
  } else {
    const allowed = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status).toBe(allowed ? 200 : 403);
    const output = await response.json();
    if (allowed) checkOutput(output);
    else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
  }
}])));
