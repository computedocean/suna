import { afterAll, expect } from 'bun:test';
import { drives, projectSessionGroups } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { setVolumeOpsForTests } from '../memory/volume-ops';
import { FakeVolume } from './helpers/memory-fake-volume';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// A real group with no changed sessions needs no model or external file IO.
// Storage availability is the existing local volume fixture, not a cloud drive.
setVolumeOpsForTests(new FakeVolume());
afterAll(() => setVolumeOpsForTests(null));

registerAuthorizationMatrix('sessions-group-memory', {
  'session_groups.memory.update': async cell => {
    const operation = 'session_groups.memory.update';
    const groupId = crypto.randomUUID();
    await db.insert(projectSessionGroups).values({ groupId, accountId: cell.accountId, projectId: cell.projectId,
      name: 'Synthetic memory group', createdBy: cell.userId, visibility: 'project', position: 0 });
    await db.insert(drives).values({ driveId: crypto.randomUUID(), accountId: cell.accountId, projectId: cell.projectId,
      kind: 'project', name: 'Synthetic Files', platinumVolumeName: `local-memory-${crypto.randomUUID()}` });
    const row = async () => (await db.select().from(projectSessionGroups).where(eq(projectSessionGroups.groupId, groupId)))[0];
    const before = await row();
    const response = await cell.request(operation, { params: { groupId } });
    const allowed = !cell.sessionCaller && (cell.role !== 'none' || cell.caller === 'service-account');
    expect(response.status).toBe(allowed ? 200 : 403);
    const output = await response.json();
    if (allowed) {
      const saved = await row();
      expect(saved?.memoryUpdatedAt).toBeInstanceOf(Date);
      expect(saved?.memoryUpdateLeaseUntil).toBeNull();
      expect(saved?.memoryUpdateRetryAt).toBeNull();
      expect(output).toEqual({ updated_pages: 0, sessions: 0, memory_updated_at: saved?.memoryUpdatedAt?.toISOString() });
    } else {
      if (cell.sessionCaller) expect(output).toMatchObject({ code: 'operation_not_for_agents', operation });
      else expect(output.message ?? output.error).toBe('You do not have access to this workspace');
      expect(await row()).toEqual(before);
    }
  },
}, { metadata: { experimental: { session_groups: true } } });
