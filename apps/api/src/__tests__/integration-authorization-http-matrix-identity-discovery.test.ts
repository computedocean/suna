import { expect } from 'bun:test';
import { config } from '../config';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Public metadata runs no workspace agent policy. Credential-bearing reads
// still receive the global private-cache response fence.
registerAuthorizationMatrix('identity-discovery', {
  'clients.mobile.get': async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request('clients.mobile.get');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ minimum_version: config.MOBILE_MIN_VERSION || null,
      store_url_ios: config.MOBILE_STORE_URL_IOS || null, store_url_android: config.MOBILE_STORE_URL_ANDROID || null });
  },
  'oauth.metadata.get': async (cell: AuthorizationMatrixCell) => {
    const response = await cell.request('oauth.metadata.get');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const body = await response.json();
    expect(body).toMatchObject({ response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
      grant_types_supported: ['authorization_code', 'refresh_token'], token_endpoint_auth_methods_supported: ['client_secret_post', 'none'] });
    expect(body.authorization_endpoint).toBe(`${body.issuer}/v1/oauth/authorize`);
    expect(body.token_endpoint).toBe(`${body.issuer}/v1/oauth/token`);
    expect(body.revocation_endpoint).toBe(`${body.issuer}/v1/oauth/revoke`);
  },
});
