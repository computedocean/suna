import { expect } from 'bun:test';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

registerAuthorizationMatrix('platform-edge', {
  'edge.tls_check': async (cell: AuthorizationMatrixCell) => {
    // The documented local preview hostname needs neither ACME nor a provider.
    for (const credential of [undefined, '']) {
      const accepted = await cell.request('edge.tls_check', { query: { domain: 'p8081-synthetic-box.localhost' }, credential });
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ ok: true });
      const refused = await cell.request('edge.tls_check', { query: { domain: 'not-a-domain' }, credential });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ message: 'Not a servable host', status: 403 });
    }
  },
  'webhooks.slack.manifest.get': async (cell: AuthorizationMatrixCell) => {
    // A public scaffolding template, not a read of a connected Slack account.
    for (const credential of [undefined, '']) {
      const response = await cell.request('webhooks.slack.manifest.get', { query: { name: 'Synthetic Matrix', command: 'matrix' }, credential });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.display_information.name).toBe('Synthetic Matrix');
      expect(body.features.slash_commands).toEqual([expect.objectContaining({ command: '/matrix', url: expect.stringContaining(`/v1/webhooks/slack/${cell.projectId}/commands`) })]);
      expect(body.settings.event_subscriptions.request_url).toEndWith(`/v1/webhooks/slack/${cell.projectId}`);
      expect(body.settings.interactivity.request_url).toEndWith(`/v1/webhooks/slack/${cell.projectId}/interactivity`);
      expect(body.oauth_config.redirect_urls).toBeUndefined();
    }
  },
});
