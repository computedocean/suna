import { afterAll, expect, mock } from 'bun:test';
import { projectSessions, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { createLocalGitUpstream } from './helpers/local-git-upstream';
// eslint-disable-next-line kortix-api/projects-surface -- Approved scope calls persist but never deliver runtime resumes.
mock.module('../projects/session-lifecycle/drain', () => ({ drainSessionLifecycleQueue: async () => ({ claimed: 0, succeeded: 0, failed: 0, queued: 0, released: 0 }) }));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');
import type { AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const upstream = createLocalGitUpstream('matrix-session-scope', { 'kortix.yaml': `kortix_version: 3
default_agent: fixture-agent
project:
  name: local-scope
agents:
  fixture-agent:
    prompt: Maintain synthetic scope.
    tools: "*"
    connectors: []
    secrets: []
` });
afterAll(() => upstream.remove());

async function contract(cell: AuthorizationMatrixCell, operation: string) {
  const sessionId = cell.sessionId ?? crypto.randomUUID();
  let actor = cell.userId;
  if (cell.caller === 'service-account') {
    const [service] = await db.select().from(serviceAccounts).where(and(eq(serviceAccounts.accountId, cell.accountId), eq(serviceAccounts.name, 'fixture-service')));
    if (!service) throw new Error('Missing local service principal');
    actor = service.serviceAccountId;
  }
  if (!cell.sessionId) await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
    branchName: sessionId, createdBy: actor, agentName: 'fixture-agent', status: 'stopped', visibility: 'project', connectorBindingsInheritUnbound: true });
  else await db.update(projectSessions).set({ agentName: 'fixture-agent', connectorBindingsInheritUnbound: true }).where(eq(projectSessions.sessionId, sessionId));
  const row = async () => (await db.select().from(projectSessions).where(eq(projectSessions.sessionId, sessionId)))[0];
  const before = await row();
  const set = operation.endsWith('set');
  const input = { params: { sessionId }, ...(set ? { body: { connector_bindings: {} } } : {}) };
  const response = await cell.request(operation, input);
  let allowed = false;
  const output = { secrets_allowlist: null, required_connectors: null, connector_bindings: {}, dropped_secrets: [], added_secrets: [],
    dropped_bindings: [], retroactive: true, connector_bindings_configured: set, connector_bindings_inherit_unbound: true,
    ...(set ? { applied_live: false, detail: 'No change to the secrets scope.' } : { detail: 'Current session scope.' }) };
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await row()).toEqual(before);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      allowed = cell.decision === 'approve';
      const held = await cell.held(id);
      expect(held).toMatchObject(allowed ? { state: 'ok' } : { state: 'cancelled' });
      if (allowed) expect(JSON.parse(String(held?.outcome?.output_preview))).toEqual({ status: 200, data: { ...output,
        secrets_allowlist: '[redacted]', added_secrets: '[redacted]', dropped_secrets: '[redacted]',
        connector_bindings: '[object]', dropped_bindings: '[array]' } });
    }
  } else {
    allowed = cell.role !== 'none' || cell.caller === 'service-account';
    expect(response.status).toBe(allowed ? 200 : 403);
    const body = await response.json();
    if (allowed) expect(body).toEqual(output);
    else expect(body.message ?? body.error).toBe('You do not have access to this workspace');
  }
  if (set && allowed) expect(await row()).toMatchObject({ connectorBindingsConfigured: true, connectorBindingsInheritUnbound: true, secretsAllowlist: null });
  else expect(await row()).toEqual(before);
}

registerAuthorizationMatrix('sessions-scope', {
  'sessions.scope.get': cell => contract(cell, 'sessions.scope.get'),
  'sessions.scope.set': cell => contract(cell, 'sessions.scope.set'),
}, { repoUrl: upstream.repoUrl });
