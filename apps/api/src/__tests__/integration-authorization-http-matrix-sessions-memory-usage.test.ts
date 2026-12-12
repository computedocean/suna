import { expect } from 'bun:test';
import { memoryThreadLoads, projectSessions } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('sessions-memory-usage', {
  'sessions.memory_usage.get': async cell => {
    const operation = 'sessions.memory_usage.get';
    const sessionId = crypto.randomUUID();
    const loadedAt = new Date('2026-12-01T10:00:00.000Z');
    await db.insert(projectSessions).values({ sessionId, accountId: cell.accountId, projectId: cell.projectId,
      branchName: sessionId, createdBy: cell.userId, agentName: 'mykortix', status: 'stopped', visibility: 'project' });
    // An authentic recorded first-turn load with no mounted layers is distinct
    // from a missing load (which would return loaded_at: null).
    await db.insert(memoryThreadLoads).values({ sessionId, firstLoadedAt: loadedAt, layers: [] });
    const rows = () => db.select().from(memoryThreadLoads).where(eq(memoryThreadLoads.sessionId, sessionId));
    const before = await rows();
    const response = await cell.request(operation, { params: { sessionId } });
    const allowed = !cell.sessionCaller && (cell.role !== 'none' || cell.caller === 'service-account');
    expect(response.status).toBe(allowed ? 200 : 403);
    const output = await response.json();
    if (allowed) expect(output).toEqual({ loaded_at: loadedAt.toISOString(), layers: [] });
    else if (cell.sessionCaller) expect(output).toEqual({ code: 'use_files', error: 'Agents read and write memory as files in their /drives mounts.', operation });
    else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
    expect(await rows()).toEqual(before);
  },
});
