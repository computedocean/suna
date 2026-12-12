import { expect } from 'bun:test';
import { chatDeliveryHealth } from '@kortix/db';
import { db } from '../shared/db';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

const reads: Record<string, object | null> = {
  'channels.slack.installation.get': null,
  'channels.slack.mode.get': { oauth_available: false, install_url: null },
  'channels.teams.installation.get': null,
  'channels.teams.mode.get': { enabled: true, available: false, appId: null, messagingEndpoint: null, adminConsentUrl: null, deepLinkUrl: null, byo: false, orgConsentUrl: null, orgInstalled: false },
  'channels.discord.installation.get': null,
  'channels.discord.mode.get': { available: false, install_url: null },
  'channels.telegram.installation.get': null,
  'channels.email.installation.get': null,
  'channels.email.inboxes.list': { inboxes: [] },
  'channels.email.mode.get': { provider: 'resend', enabled: false, managed_available: false, managed_domain: null, managed_price: null },
  'channels.phone.numbers.list': { numbers: [], available: false },
  'channels.health.list': { channels: [expect.objectContaining({ platform: 'slack', workspace_id: 'matrix-team', failure_count: 2, last_failure_code: 'fixture_failure', last_failure_message: 'Synthetic delivery failure' })] },
};

registerAuthorizationMatrix('channels-installations', Object.fromEntries(Object.entries(reads).map(([operation, output]) => [
  operation, async (cell: AuthorizationMatrixCell) => {
    if (operation === 'channels.health.list') await db.insert(chatDeliveryHealth).values({
      projectId: cell.projectId, platform: 'slack', platformTeamId: 'matrix-team', failureCount: 2,
      failingSince: new Date(), lastFailureAt: new Date(), lastFailureCode: 'fixture_failure', lastFailureMessage: 'Synthetic delivery failure',
    });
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
        const result = await cell.held(id);
        if (cell.decision === 'deny') expect(result).toMatchObject({ state: 'cancelled' });
        else {
          expect(result).toMatchObject({ state: 'ok' });
          expect(result?.outcome).toHaveProperty('output_preview');
          const outcome = result?.outcome;
          if (!outcome || typeof outcome !== 'object' || !('output_preview' in outcome) || typeof outcome.output_preview !== 'string') throw new Error('Missing replay output');
          const replay = JSON.parse(outcome.output_preview);
          expect(replay.status).toBe(200);
          if (output === null) expect(replay.data).toBeNull();
          // Held outcomes redact arrays; direct controls assert their contents.
          else if (!['channels.email.inboxes.list', 'channels.phone.numbers.list', 'channels.health.list'].includes(operation)) expect(replay.data).toMatchObject(output);
        }
      }
    } else {
      const allowed = cell.role !== 'none' || cell.caller === 'service-account';
      expect(response.status).toBe(allowed ? 200 : 403);
      const body = await response.json();
      if (!allowed) expect(body.message ?? body.error).toBe('You do not have access to this workspace');
      else if (output === null) expect(body).toBeNull();
      else expect(body).toMatchObject(output);
    }
  },
])));
