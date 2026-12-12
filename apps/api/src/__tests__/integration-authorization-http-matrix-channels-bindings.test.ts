import { expect } from 'bun:test';
import { chatChannelBindings } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('channels-bindings', Object.fromEntries(['channels.bindings.list', 'channels.bindings.update'].map(operation => [operation, async (cell: AuthorizationMatrixCell) => {
  const bindingId = crypto.randomUUID();
  // Discord needs no Slack/Teams name backfill. No provider credential or
  // explicit model is stored, so serialization stays entirely local.
  await db.insert(chatChannelBindings).values({ bindingId, projectId: cell.projectId, platform: 'discord', platformTeamId: bindingId, channelId: `fixture-${bindingId}`, channelName: 'Synthetic channel', conversationPolicy: 'owner_approval' });
  const update = operation === 'channels.bindings.update';
  const input = update ? { params: { bindingId }, body: { conversationPolicy: 'owner_only' } } : {};
  const privileged = cell.caller !== 'service-account' && (cell.role === 'owner' || cell.role === 'manager');
  const namedAgent = cell.role !== 'none' && ['named-agent', 'child', 'cron'].includes(cell.caller);
  const boundaryRefused = update && ['named-agent', 'child', 'cron'].includes(cell.caller);
  const authorized = !boundaryRefused && (privileged || namedAgent);
  const response = await cell.request(operation, input);
  let ran = false;
  const check = (body: unknown) => {
    const binding = { bindingId, platform: 'discord', channelName: 'Synthetic channel', conversationPolicy: update ? 'owner_only' : 'owner_approval', agentName: null, model: null };
    if (update) expect(body).toMatchObject(binding);
    else expect(body).toMatchObject({ projectDefaultAgent: null, bindings: expect.arrayContaining([expect.objectContaining(binding)]) });
  };
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (boundaryRefused) {
    // The fixture grants API actions, not authority to configure a different
    // agent. That independent boundary refuses before an ask is created.
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'agent_boundary', operation, source: 'boundary' });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    const [before] = await db.select().from(chatChannelBindings).where(eq(chatChannelBindings.bindingId, bindingId));
    expect(before?.conversationPolicy).toBe('owner_approval');
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
      else if (!authorized) expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      else { expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') } }); ran = true; }
    }
  } else {
    expect(response.status, `${operation}/${cell.caller}/${cell.role}/${cell.policy}`).toBe(authorized ? 200 : 403);
    const body = await response.json();
    if (authorized) { check(body); ran = true; }
    else expect(body.message ?? body.error).toBeTruthy();
  }
  const [stored] = await db.select().from(chatChannelBindings).where(eq(chatChannelBindings.bindingId, bindingId));
  expect(stored).toMatchObject({ agentName: null, model: null, conversationPolicy: ran && update ? 'owner_only' : 'owner_approval' });
}])));
