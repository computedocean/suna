import { afterAll, expect } from 'bun:test';
import { chatInstalls, projectSecrets } from '@kortix/db';
import { and, eq, inArray } from 'drizzle-orm';
import { upsertSecret } from '../channels/core/install-secrets';
import { SLACK_TEAM_ID, SLACK_TEAM_NAME } from '../channels/slack/installs';
import { MS_TEAMS_APP_ID, MS_TEAMS_TEAM_NAME, MS_TEAMS_TENANT_ID } from '../channels/teams/installs';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

// Disconnect reconciles connectors. Give the real reconciler a disk-only Git remote.
const upstream = createLocalGitUpstream('matrix-channel-install-lifecycle');
afterAll(() => upstream.remove());

async function checkOperation(cell: AuthorizationMatrixCell, operation: string, allowed: boolean, checkOutput: (body: unknown) => void, checkStored?: (ran: boolean) => Promise<void>, checkReplay = checkOutput) {
  const response = await cell.request(operation);
  let ran = false;
  if (cell.sessionCaller && cell.policy === 'deny') {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'policy_block', operation });
  } else if (cell.sessionCaller && cell.policy.startsWith('ask')) {
    const id = await cell.approvalId(response, operation);
    expect(await cell.held(id)).toMatchObject({ state: 'held' });
    await checkStored?.(false);
    expect((await cell.resolve(id, cell.decision)).status).toBe(cell.role === 'none' ? 403 : 200);
    if (cell.role !== 'none') {
      await cell.runHeldCall(id);
      if (cell.decision === 'deny') expect(await cell.held(id)).toMatchObject({ state: 'cancelled' });
      else if (!allowed) expect(await cell.held(id)).toMatchObject({ state: 'error', outcome: { message: expect.stringContaining('answered HTTP 403') } });
      else {
        const result = await cell.held(id);
        expect(result).toMatchObject({ state: 'ok' });
        const outcome = result?.outcome;
        if (!outcome || typeof outcome !== 'object' || !('output_preview' in outcome) || typeof outcome.output_preview !== 'string') throw new Error('Missing replay output');
        const replay = JSON.parse(outcome.output_preview);
        expect(replay.status).toBe(200);
        checkReplay(replay.data);
        ran = true;
      }
    }
  } else {
    expect(response.status, operation).toBe(allowed ? 200 : 403);
    const body = await response.json();
    if (allowed) { checkOutput(body); ran = true; }
    else expect(body.message ?? body.error).toBeTruthy();
  }
  await checkStored?.(ran);
}

async function verifyDisconnect(cell: AuthorizationMatrixCell, platform: 'slack' | 'teams') {
  const teamId = crypto.randomUUID();
  const metadata = platform === 'slack'
    ? { [SLACK_TEAM_ID]: teamId, [SLACK_TEAM_NAME]: 'Synthetic Slack workspace' }
    : { [MS_TEAMS_TENANT_ID]: teamId, [MS_TEAMS_TEAM_NAME]: 'Synthetic Teams workspace' };
  // Public install metadata only: no bot token, password or service URL.
  await db.insert(chatInstalls).values({ platform, projectId: cell.projectId, platformTeamId: teamId });
  for (const [name, value] of Object.entries(metadata)) await upsertSecret(cell.projectId, name, value);
  const allowed = (cell.caller !== 'service-account' && (cell.role === 'owner' || cell.role === 'manager'))
    || (cell.role !== 'none' && ['named-agent', 'child', 'cron'].includes(cell.caller));
  await checkOperation(cell, `channels.${platform}.disconnect`, allowed,
    body => expect(body).toEqual({ status: 'disconnected' }),
    async ran => {
      const installs = await db.select({ teamId: chatInstalls.platformTeamId }).from(chatInstalls)
        .where(and(eq(chatInstalls.projectId, cell.projectId), eq(chatInstalls.platform, platform)));
      const names = Object.keys(metadata);
      const details = await db.select({ name: projectSecrets.name }).from(projectSecrets)
        .where(and(eq(projectSecrets.projectId, cell.projectId), inArray(projectSecrets.name, names)));
      expect(installs).toEqual(ran ? [] : [{ teamId }]);
      expect(details.map(row => row.name).sort()).toEqual(ran ? [] : names.sort());
    });
}

registerAuthorizationMatrix('channels-install-lifecycle', {
  'channels.teams.manifest.get': async cell => {
    const appId = crypto.randomUUID();
    await upsertSecret(cell.projectId, MS_TEAMS_APP_ID, appId);
    await checkOperation(cell, 'channels.teams.manifest.get', cell.role !== 'none' || cell.caller === 'service-account', body => {
      expect(body).toMatchObject({
        id: appId, manifestVersion: '1.16', webApplicationInfo: { id: appId },
        bots: [expect.objectContaining({ botId: appId, scopes: ['personal', 'team', 'groupchat'] })],
      });
    }, undefined, body => {
      // Held previews collapse nested bot scopes; the public app ID remains observable.
      expect(body).toMatchObject({ id: appId });
    });
  },
  'channels.teams.disconnect': cell => verifyDisconnect(cell, 'teams'),
  'channels.slack.disconnect': cell => verifyDisconnect(cell, 'slack'),
}, { repoUrl: upstream.repoUrl });
