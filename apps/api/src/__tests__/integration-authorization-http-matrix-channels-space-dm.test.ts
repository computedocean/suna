import { afterAll, beforeAll, expect } from 'bun:test';
import { projectSpaces, serviceAccounts } from '@kortix/db';
import { and, eq } from 'drizzle-orm';
import { isPlatinumConfigured } from '../shared/platinum';
import { db } from '../shared/db';
import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

const operation = 'spaces.dm.open';
const agent = 'fixture-agent';
const upstream = createLocalGitUpstream('matrix-space-dm', {
  'kortix.yaml': 'kortix_version: 3\nagents:\n  fixture-agent:\n    prompt_file: agents/fixture.md\n',
  'agents/fixture.md': 'Synthetic agent; this test opens a DM without starting a turn.\n',
});
beforeAll(() => expect(isPlatinumConfigured(), 'this fixture must not provision remote Drive storage').toBe(false));
afterAll(() => upstream.remove());

registerAuthorizationMatrix('channels-space-dm', {
  [operation]: async cell => {
    const body = { agent_name: agent };
    const rows = () => db.select({ id: projectSpaces.spaceId, userId: projectSpaces.dmUserId, agent: projectSpaces.dmAgentName, creator: projectSpaces.createdBy })
      .from(projectSpaces).where(and(eq(projectSpaces.projectId, cell.projectId), eq(projectSpaces.kind, 'dm')));
    const allowed = cell.role === 'owner' || cell.role === 'manager' || cell.caller === 'service-account'
      || (cell.caller === 'cron' && cell.role !== 'none');
    const response = await cell.request(operation, { body });
    let opened = false;
    if (cell.sessionCaller && cell.policy === 'deny') {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
    } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
      const id = await cell.approvalId(response, operation);
      expect(await cell.held(id)).toMatchObject({ state: 'held' });
      expect(await rows()).toEqual([]);
      expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
      if (cell.role !== 'none') {
        await cell.runHeldCall(id);
        if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
        else if (!allowed) expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
        else {
          expect(await cell.held(id)).toMatchObject({ state: 'ok', outcome: { output_preview: expect.stringContaining('"kind":"dm"') } });
          opened = true;
        }
      }
    } else {
      expect(response.status).toBe(allowed ? 200 : 403);
      const output = await response.json();
      if (allowed) {
        expect(output).toMatchObject({ kind: 'dm', dm_agent_name: agent, is_member: true, space_id: expect.any(String) });
        const repeat = await cell.request(operation, { body });
        expect(repeat.status).toBe(200);
        expect(await repeat.json()).toMatchObject({ space_id: output.space_id });
        expect(await rows()).toMatchObject([{ id: output.space_id }]);
        opened = true;
      } else expect(output.error ?? output.message).toBeTruthy();
    }
    if (opened) {
      const principal = cell.caller === 'service-account'
        ? (await db.select({ id: serviceAccounts.serviceAccountId }).from(serviceAccounts).where(eq(serviceAccounts.accountId, cell.accountId)))[0]?.id
        : cell.userId;
      expect(principal).toBeString();
      expect(await rows()).toEqual([{ id: expect.any(String), userId: principal, creator: principal, agent }]);
    } else expect(await rows()).toEqual([]);
  },
}, { metadata: { experimental: { channels: true } }, repoUrl: upstream.repoUrl });
