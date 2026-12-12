import { expect } from 'bun:test';
import { connectorConnections, connectors } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const original = { mode: 'allow_all', allowedEmails: [], allowedDomains: [], allowedRegex: null };
const updated = { mode: 'restricted', allowedEmails: ['sender@example.test'], allowedDomains: ['example.test'], allowedRegex: null };
const senderPolicy = { mode: 'restricted', allowed_emails: [' Sender@Example.test '], allowed_domains: ['@Example.test'] };
const expectedWirePolicy = { mode: 'restricted', allowed_emails: ['sender@example.test'], allowed_domains: ['example.test'], allowed_regex: null };

async function verifyUpdate(cell: AuthorizationMatrixCell, legacy: boolean) {
  const operation = legacy ? 'channels.email.installation.update' : 'channels.email.inboxes.update';
  const scope = { accountId: cell.accountId, projectId: cell.projectId };
  // These routes edit stored inbox metadata. No provider credential or external inbox is needed.
  const [existing] = await db.select({ connectorId: connectors.connectorId }).from(connectors)
    .where(and(eq(connectors.projectId, cell.projectId), eq(connectors.slug, 'kortix_email')));
  const connectorId = existing?.connectorId ?? crypto.randomUUID();
  if (!existing) await db.insert(connectors).values({ ...scope, connectorId, slug: 'kortix_email', name: 'Email', providerType: 'channel' });
  // Include one shared default for legacy and a distinct non-default for the explicit route.
  const initialLabel = legacy ? 'Fixture default inbox' : 'Fixture inbox';
  const connectionId = crypto.randomUUID();
  const inboxId = crypto.randomUUID();
  // A concrete inbox agent avoids manifest reads and has its own configuration boundary.
  const metadata = { inbox_id: inboxId, email: 'inbox@example.test', sender_policy: original, agent_name: 'fixture-email-agent' };
  await db.insert(connectorConnections).values({ ...scope, connectorId, connectionId, label: initialLabel, isDefault: legacy, metadata });
  const params = legacy ? undefined : { connectionId };
  const body = legacy ? { sender_policy: senderPolicy } : { sender_policy: senderPolicy, label: ' Updated inbox ' };
  const readStored = async () => (await db.select({ metadata: connectorConnections.metadata, label: connectorConnections.label })
    .from(connectorConnections).where(eq(connectorConnections.connectionId, connectionId)))[0];
  const assertStored = async (changed: boolean) => expect(await readStored()).toEqual({
    metadata: { ...metadata, sender_policy: changed ? updated : original },
    label: changed && !legacy ? 'Updated inbox' : initialLabel,
  });

  const boundaryRefused = ['named-agent', 'child', 'cron'].includes(cell.caller);
  const canWrite = !boundaryRefused && cell.caller !== 'service-account' && (cell.role === 'owner' || cell.role === 'manager');
  if (cell.caller === 'person' && cell.role === 'owner' && cell.policy === 'allow') {
    const invalid = await cell.request(operation, { params, body: { sender_policy: { allowed_regex: '[' } } });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: expect.stringContaining('Email sender regex is invalid') });
    await assertStored(false);
  }
  const response = await cell.request(operation, { params, body });
  let changed = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (boundaryRefused) {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'agent_boundary', operation, source: 'boundary' });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    await assertStored(false);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
      else if (!canWrite) expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      else {
        expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') } });
        changed = true;
      }
    }
  } else {
    expect(response.status).toBe(canWrite ? 200 : 403);
    const output = await response.json();
    if (canWrite) {
      expect(output).toMatchObject(legacy
        ? { connection_id: connectionId, inboxId, senderPolicy: updated }
        : { connection_id: connectionId, inbox_id: inboxId, sender_policy: expectedWirePolicy, label: 'Updated inbox' });
      changed = true;
    } else expect(output.error ?? output.message).toBeTruthy();
  }
  await assertStored(changed);
}

registerAuthorizationMatrix('channels-email-policy', {
  'channels.email.installation.update': cell => verifyUpdate(cell, true),
  'channels.email.inboxes.update': cell => verifyUpdate(cell, false),
}, { metadata: { experimental: { email_channel: true } } });
