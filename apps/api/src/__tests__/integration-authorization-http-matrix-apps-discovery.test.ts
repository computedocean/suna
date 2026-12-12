import { expect } from 'bun:test';
import { projectSigningKeys } from '@kortix/db';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { config } from '../config';

import { registerAuthorizationMatrix } from './helpers/authorization-http-matrix';

// Both routes deliberately serve deployment/public verification metadata without
// authentication. A bearer on a public route does not activate agent policy.
registerAuthorizationMatrix('apps-discovery', {
  'preview.config.get': async cell => {
    const response = await cell.request('preview.config.get');
    expect(response.status).toBe(200);
    const domain = config.KORTIX_PREVIEW_BASE_DOMAIN;
    expect(await response.json()).toEqual({ preview_url_template: domain ? `https://${config.INTERNAL_KORTIX_ENV}-p{port}-{sandbox}.${domain}` : null });
  },
  'apps.token_issuer.openid_configuration.get': async cell => {
    const response = await cell.request('apps.token_issuer.openid_configuration.get');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const body = await response.json();
    expect(body).toMatchObject({
      issuer: expect.stringContaining(cell.projectId),
      jwks_uri: expect.stringContaining(`${cell.projectId}/jwks.json`),
      id_token_signing_alg_values_supported: ['ES256'],
      response_types_supported: ['id_token'],
    });
    expect(body).not.toHaveProperty('authorization_endpoint');
    expect(await db.select().from(projectSigningKeys).where(eq(projectSigningKeys.projectId, cell.projectId))).toEqual([]);
    const missing = await cell.request('apps.token_issuer.openid_configuration.get', { params: { workspaceId: crypto.randomUUID() } });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'Not found' });
  },
});
