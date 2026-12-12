import { afterAll, beforeAll, expect } from 'bun:test';
import { connectorProjectPolicies, serviceAccounts, workspaceEvents } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { request as httpRequest } from 'node:http';
import { db } from '../shared/db';
import { EVENT_DATA_MAX_BYTES, EVENT_EMIT_MAX_BATCH } from '../events/envelope';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// eslint-disable-next-line kortix-api/layers -- Exercise the assembled app through a real loopback socket.
const { app } = await import('../app');
let server: ReturnType<typeof Bun.serve>;
const wireHeaders: Array<{ length: string | null; encoding: string | null }> = [];
beforeAll(() => {
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, maxRequestBodySize: 32 * 1024 * 1024,
    fetch(request) {
      wireHeaders.push({ length: request.headers.get('content-length'), encoding: request.headers.get('transfer-encoding') });
      return app.fetch(request);
    },
  });
});
afterAll(() => server?.stop(true));

const operation = 'events.emit';
const type = 'synthetic.body.received';
const body = { type, subject: 'synthetic-body', data: { text: 'streamed ☃', n: 17 }, source: 'forged', actor: { type: 'person', id: 'forged' } };
const rows = (cell: AuthorizationMatrixCell) => db.select({ source: workspaceEvents.source, actorType: workspaceEvents.actorType,
  actorId: workspaceEvents.actorId, sessionId: workspaceEvents.sessionId, subject: workspaceEvents.subject, data: workspaceEvents.data })
  .from(workspaceEvents).where(and(eq(workspaceEvents.projectId, cell.projectId), eq(workspaceEvents.type, type)));

function loopback(cell: AuthorizationMatrixCell, path: string, text: string, chunked: boolean): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(new URL(path, server.url), { method: 'POST', headers: {
      authorization: `Bearer ${cell.token}`, 'content-type': 'application/json',
      ...(chunked ? {} : { 'content-length': Buffer.byteLength(text) }),
    } }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode })));
      response.on('error', reject);
    });
    request.on('error', reject);
    const bytes = Buffer.from(text);
    request.write(bytes.subarray(0, 19));
    request.end(bytes.subarray(19));
  });
}

async function checkStored(cell: AuthorizationMatrixCell, count: number) {
  const stored = await rows(cell);
  expect(stored).toHaveLength(count);
  const principal = cell.caller === 'service-account'
    ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId)))[0]?.id
    : cell.sessionId ?? cell.userId;
  expect(principal).toBeString();
  for (const row of stored) expect(row).toEqual({ subject: body.subject, data: body.data,
    source: `${cell.sessionCaller ? 'session' : 'person'}:${principal}`,
    actorType: cell.sessionCaller ? 'session' : 'person', actorId: principal, sessionId: cell.sessionId,
  });
}

registerAuthorizationMatrix('events-body-http', { [operation]: async cell => {
  // Preserve the wire reproduction independently of the in-process request.
  const wireCase = cell.caller === 'named-agent' && cell.role === 'owner' && cell.policy === 'allow';
  if (wireCase) {
    const response = await loopback(cell, `/v1/workspaces/${cell.projectId}/events`, JSON.stringify(body), true);
    expect(response.status).toBe(201);
    await checkStored(cell, 1);
  }
  const response = await cell.request(operation, { body });
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block' });
    await checkStored(cell, 0);
    return;
  }
  // An unattended agent may not call other agents by default; an event could reach any agent.
  if (cell.caller === 'cron') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'agent_boundary' });
    await checkStored(cell, 0);
    return;
  }
  if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    await checkStored(cell, 0);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') await cell.runHeldCall(id);
    const allowed = cell.role !== 'none' && cell.decision === 'approve';
    if (allowed) expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200, output_preview: '{"status":201,"data":{"events":"[array]"}}' } });
    await checkStored(cell, allowed ? 1 : 0);
    return;
  }
  const allowed = cell.role !== 'none' || cell.caller === 'service-account';
  expect(response.status).toBe(allowed ? 201 : 403);
  await checkStored(cell, allowed ? (wireCase ? 2 : 1) : 0);
  if (!wireCase) return;

  // Canonical and permanent legacy paths, truthful length and actual chunked wire transport.
  let count = 2;
  for (const prefix of ['workspaces', 'projects']) for (const chunked of [false, true]) {
    const emitted = await loopback(cell, `/v1/${prefix}/${cell.projectId}/events`, JSON.stringify(body), chunked);
    expect(wireHeaders.at(-1)).toEqual({ length: chunked ? null : String(Buffer.byteLength(JSON.stringify(body))), encoding: chunked ? 'chunked' : null });
    expect(emitted.status).toBe(201);
    expect(await emitted.json()).toMatchObject({ events: [{ type, deduped: false }] });
    await checkStored(cell, ++count);
  }

  await db.insert(connectorProjectPolicies).values({ projectId: cell.projectId, match: 'kortix.events.emit', action: 'block',
    position: 0, conditions: [{ arg: 'data.n', match: '18' }] });
  expect((await loopback(cell, `/v1/workspaces/${cell.projectId}/events`, JSON.stringify(body), true)).status).toBe(201);
  await checkStored(cell, ++count);
  const denied = await loopback(cell, `/v1/workspaces/${cell.projectId}/events`, JSON.stringify({ ...body, data: { n: 18 } }), true);
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ code: 'policy_block' });
  await checkStored(cell, count);

  // Exact byte boundary, never a forged Content-Length; policies still need the parsed body.
  const json = JSON.stringify(body);
  const atLimit = json + ' '.repeat(EVENT_EMIT_MAX_BATCH * (EVENT_DATA_MAX_BYTES + 4 * 1024) - Buffer.byteLength(json));
  for (const chunked of [false, true]) {
    expect((await loopback(cell, `/v1/workspaces/${cell.projectId}/events`, atLimit, chunked)).status).toBe(201);
    await checkStored(cell, ++count);
    const refused = await loopback(cell, `/v1/workspaces/${cell.projectId}/events`, atLimit + ' ', chunked);
    expect(refused.status).toBe(413);
    expect(await refused.json()).toMatchObject({ code: 'payload_too_large' });
    await checkStored(cell, count);
  }
  const oversized = await cell.request(operation, { body: { ...body, padding: atLimit } });
  expect(oversized.status).toBe(413);
  expect(await oversized.json()).toMatchObject({ code: 'payload_too_large' });
  await checkStored(cell, count);
  for (const malformed of ['{', '[]', 'null']) {
    const refused = await loopback(cell, `/v1/workspaces/${cell.projectId}/events`, malformed, true);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'policy_block' });
    await checkStored(cell, count);
  }
  await db.delete(connectorProjectPolicies).where(eq(connectorProjectPolicies.projectId, cell.projectId));
  await db.insert(connectorProjectPolicies).values({ projectId: cell.projectId, match: 'kortix.events.emit', action: 'require_approval',
    position: 0, conditions: [{ arg: 'data.n', match: '17' }] });
  for (const decision of ['deny', 'approve'] as const) {
    const pending = await loopback(cell, `/v1/workspaces/${cell.projectId}/events`, json, true);
    const id = await cell.approvalId(pending, operation);
    await checkStored(cell, count);
    expect((await cell.resolve(id, decision)).status).toBe(200);
    await cell.runHeldCall(id);
    if (decision === 'approve') {
      expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { upstream_status: 200 } });
      count++;
    } else expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
    await checkStored(cell, count);
  }
  await db.delete(connectorProjectPolicies).where(eq(connectorProjectPolicies.projectId, cell.projectId));
  await db.insert(connectorProjectPolicies).values({ projectId: cell.projectId, match: 'kortix.@call.other-agent', action: 'block', position: 0 });
  const boundary = await loopback(cell, `/v1/workspaces/${cell.projectId}/events`, JSON.stringify(body), true);
  expect(boundary.status).toBe(403);
  expect(await boundary.json()).toMatchObject({ code: 'agent_boundary' });
  await checkStored(cell, count);
} });
