import { afterAll, expect } from 'bun:test';
import { chatChannelBindings } from '@kortix/db';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { removeSeeded, seedProject, type SeededProject } from './helpers/integration-fixtures';

const operation = 'channels.teams.conversations.list';
const unrelated: SeededProject[] = [];
afterAll(() => removeSeeded(unrelated));

registerAuthorizationMatrix('channels-teams-conversations', {
  [operation]: async cell => {
    const workspaceId = crypto.randomUUID();
    const conversationId = `19:${crypto.randomUUID()}@thread.tacv2`;
    await db.insert(chatChannelBindings).values({ platform: 'teams', platformTeamId: workspaceId,
      projectId: cell.projectId, channelId: conversationId, channelName: 'Synthetic Teams conversation', channelType: 'channel' });
    if (cell.caller === 'person' && cell.role === 'owner' && cell.policy === 'allow') {
      const other = await seedProject('matrix-teams-target-unrelated');
      unrelated.push(other);
      await db.insert(chatChannelBindings).values([
        { platform: 'teams', platformTeamId: workspaceId, projectId: other.project_id, channelId: 'other-project-conversation' },
        { platform: 'slack', platformTeamId: workspaceId, projectId: cell.projectId, channelId: 'other-platform-conversation' },
      ]);
    }
    const response = await cell.request(operation);
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
        else expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { output_preview: expect.stringContaining('"status":200') } });
      }
    } else {
      const allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status).toBe(allowed ? 200 : 403);
      const body = await response.json();
      if (allowed) expect(body).toEqual({ conversations: [{ conversationId, name: 'Synthetic Teams conversation', type: 'channel' }] });
      else expect(body.message ?? body.error).toBe('You do not have access to this workspace');
    }
  },
});
