import { expect } from 'bun:test';
import { chatInstalls, chatThreads } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { seedSession } from './helpers/integration-fixtures';

const operation = 'channels.slack.bind_thread';

registerAuthorizationMatrix('channels-slack-bind', {
  [operation]: async cell => {
    const workspaceId = `T${crypto.randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
    await db.insert(chatInstalls).values({ platform: 'slack', platformTeamId: workspaceId, projectId: cell.projectId });
    const sessionId = cell.sessionId ?? await seedSession({ account_id: cell.accountId, project_id: cell.projectId }, cell.userId);
    // Bind routing for a synthetic direct-message thread. No Slack token, external API or message delivery.
    const body = { session_id: sessionId, channel: 'D01FIXTURE', thread_ts: '1700000000.000100', workspace_id: workspaceId };
    const readBinding = () => db.select({ projectId: chatThreads.projectId, sessionId: chatThreads.sessionId })
      .from(chatThreads).where(and(eq(chatThreads.platform, 'slack'), eq(chatThreads.platformTeamId, workspaceId), eq(chatThreads.threadId, body.thread_ts)));
    // A session-bound credential can bind its own session; My Kortix also requires
    // its person to still belong to the workspace. Ordinary credentials need connector-write.
    const allowed = cell.sessionCaller
      ? cell.caller !== 'my-kortix' || cell.role !== 'none'
      : cell.caller === 'person' && (cell.role === 'owner' || cell.role === 'manager');
    if (cell.caller === 'my-kortix' && cell.role === 'owner' && cell.policy === 'allow') {
      const sibling = await seedSession({ account_id: cell.accountId, project_id: cell.projectId }, cell.userId);
      const wrongSession = await cell.request(operation, { body: { ...body, session_id: sibling } });
      expect(wrongSession.status).toBe(403);
      expect(await wrongSession.json()).toMatchObject({ error: 'sandbox token is not scoped to this session' });
      expect(await readBinding()).toEqual([]);
    }
    if (cell.caller === 'person' && cell.role === 'owner' && cell.policy === 'allow') {
      const unconnected = 'TUNCONNECT';
      const wrongWorkspace = await cell.request(operation, { body: { ...body, workspace_id: unconnected } });
      expect(wrongWorkspace.status).toBe(400);
      expect(await wrongWorkspace.json()).toMatchObject({ code: 'SLACK_WORKSPACE_NOT_CONNECTED' });
      const unexpected = await db.select({ sessionId: chatThreads.sessionId }).from(chatThreads)
        .where(and(eq(chatThreads.platform, 'slack'), eq(chatThreads.threadId, body.thread_ts), eq(chatThreads.platformTeamId, unconnected)));
      expect(unexpected).toEqual([]);
      expect(await readBinding()).toEqual([]);
    }
    const response = await cell.request(operation, { body });
    let bound = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect(await readBinding()).toEqual([]);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
        else {
          expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { output_preview: expect.stringContaining('"bound":true') } });
          bound = true;
        }
      }
    } else {
      expect(response.status).toBe(allowed ? 200 : 403);
      const output = await response.json();
      if (allowed) {
        expect(output).toEqual({ ok: true, bound: true, channel: body.channel, thread_ts: body.thread_ts, session_id: sessionId });
        bound = true;
      } else expect(output.error ?? output.message).toBeTruthy();
    }
    expect(await readBinding()).toEqual(bound ? [{ projectId: cell.projectId, sessionId }] : []);
  },
});
