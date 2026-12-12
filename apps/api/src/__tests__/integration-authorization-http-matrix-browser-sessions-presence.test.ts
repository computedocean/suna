import { expect } from 'bun:test';
import { projectSessions, sessionPresenceLeases } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('sessions-presence', {
  'sessions.presence.set': async cell => {
    const sessionId = crypto.randomUUID();
    const tabId = crypto.randomUUID();
    await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: cell.userId, status: 'stopped', visibility: 'project', agentName: 'mykortix' });
    await db.insert(sessionPresenceLeases).values({ userId: cell.userId, sessionId, tabId, expiresAt: new Date(Date.now() + 86_400_000), alerts: true });
    const rows = () => db.select().from(sessionPresenceLeases).where(and(eq(sessionPresenceLeases.sessionId, sessionId), eq(sessionPresenceLeases.tabId, tabId)));
    const before = await rows();
    const credential = cell.caller === 'person' ? cell.browserSession?.token : cell.token;
    if (!credential) throw new Error('Missing genuine local browser sign-in');
    // Removing a tab lease is a positive write that cannot start or renew a box.
    const response = await cell.request('sessions.presence.set', { params: { sessionId }, body: { tab_id: tabId, active: false }, credential });
    const allowed = cell.caller === 'person' && cell.role !== 'none';
    expect(response.status).toBe(allowed ? 200 : 403);
    const output = await response.json();
    if (allowed) {
      expect(output).toEqual({ ok: true, awake_until: null, awake_cap_at: null });
      expect(await rows()).toEqual([]);
    } else {
      if (cell.sessionCaller) expect(output).toMatchObject({ code: 'operation_not_for_agents', operation: 'sessions.presence.set' });
      else if (cell.caller === 'service-account') expect(output).toEqual({ error: 'Human login required' });
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
      expect(await rows()).toEqual(before);
    }
  },
}, { browserAuth: true });
