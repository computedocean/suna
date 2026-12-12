import { expect } from 'bun:test';
import { projectSessions, serviceAccounts, sessionTimings } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('sessions-prompt-timings', {
  'sessions.prompt_timings.report': async cell => {
    const sessionId = crypto.randomUUID();
    const actor = cell.caller === 'service-account'
      ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId)))[0]?.id
      : cell.userId;
    if (!actor) throw new Error('Missing local prompt author');
    await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: actor, status: 'stopped', visibility: 'project', agentName: 'mykortix' });
    const messageId = `local-${crypto.randomUUID()}`;
    const key = `${sessionId}:${messageId}`;
    // An unfinished prompt cannot emit analytics. Its genuine recorded author
    // is the credential's own principal, not the service account's creator.
    await db.insert(sessionTimings).values({ key, kind: 'prompt', projectId: cell.projectId, sessionId, messageId,
      startedAt: new Date(), facts: { person: actor, client: 'web' }, steps: { queue_ms: 7 } });
    const rows = () => db.select().from(sessionTimings).where(eq(sessionTimings.key, key));
    const before = await rows();
    const response = await cell.request('sessions.prompt_timings.report', { params: { sessionId }, body: {
      message_id: messageId, client_send_ms: 11, client_post_ms: 23, client_visible_ms: 47,
    } });
    const allowed = !cell.sessionCaller && (cell.role !== 'none' || cell.caller === 'service-account');
    expect(response.status).toBe(allowed ? 200 : 403);
    const output = await response.json();
    if (allowed) {
      expect(output).toEqual({ ok: true });
      expect((await rows())[0]).toMatchObject({ facts: { person: actor }, steps: { queue_ms: 7, client_send_ms: 11, client_post_ms: 23, client_visible_ms: 47 }, emittedAt: null, completedAt: null });
      // A member's own credential cannot report another person's prompt.
      await db.update(sessionTimings).set({ facts: { person: crypto.randomUUID(), client: 'web' } }).where(eq(sessionTimings.key, key));
      const otherAuthor = await rows();
      const refused = await cell.request('sessions.prompt_timings.report', { params: { sessionId }, body: {
        message_id: messageId, client_send_ms: 999,
      } });
      expect(refused.status).toBe(404);
      expect(await refused.json()).toEqual({ error: 'No record of this prompt by you' });
      expect(await rows()).toEqual(otherAuthor);
    } else {
      if (cell.sessionCaller) expect(output).toMatchObject({ code: 'operation_not_for_agents', operation: 'sessions.prompt_timings.report' });
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
      expect(await rows()).toEqual(before);
    }
  },
});
