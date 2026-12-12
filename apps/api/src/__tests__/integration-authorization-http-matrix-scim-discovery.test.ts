import { afterAll, expect } from 'bun:test';
import { config } from '../config';
import { createScimToken } from '../repositories/scim';
import { operationById } from '../shared/operation-registry';
import { registerAuthorizationMatrix, type AuthorizationMatrixCell } from './helpers/authorization-http-matrix';

// Match the existing local SCIM protocol tests: a self-host Enterprise license
// and a real directory token. Authentication and the account check stay real.
const previousLicense = config.ENTERPRISE_LICENSE_AVAILABLE;
config.ENTERPRISE_LICENSE_AVAILABLE = true;
afterAll(() => { config.ENTERPRISE_LICENSE_AVAILABLE = previousLicense; });

const core = 'urn:ietf:params:scim:schemas:core:2.0:';
const errorSchema = 'urn:ietf:params:scim:api:messages:2.0:Error';
const listSchema = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const reads: Record<string, { params?: Record<string, string>; result: object }> = {
  'scim.service_provider_config.get': {
    result: { schemas: [`${core}ServiceProviderConfig`], patch: { supported: true }, authenticationSchemes: [expect.objectContaining({ type: 'oauthbearertoken' })] },
  },
  'scim.resource_types.list': {
    result: { schemas: [listSchema], totalResults: 2, Resources: [expect.objectContaining({ id: 'User', endpoint: '/Users' }), expect.objectContaining({ id: 'Group', endpoint: '/Groups' })] },
  },
  'scim.resource_types.get': {
    params: { id: 'User' }, result: { schemas: [`${core}ResourceType`], id: 'User', endpoint: '/Users', schema: `${core}User` },
  },
  'scim.schemas.list': {
    result: { schemas: [listSchema], totalResults: 3, Resources: expect.arrayContaining([expect.objectContaining({ id: `${core}User` }), expect.objectContaining({ id: `${core}Group` })]) },
  },
  'scim.schemas.get': {
    params: { id: `${core}Group` }, result: { schemas: [`${core}Schema`], id: `${core}Group`, name: 'Group', attributes: expect.arrayContaining([expect.objectContaining({ name: 'displayName', required: true })]) },
  },
};

registerAuthorizationMatrix('scim-discovery', Object.fromEntries(Object.entries(reads).map(([operation, { params, result }]) => [
  operation, async (cell: AuthorizationMatrixCell) => {
    expect(operationById(operation)?.method).toBe('GET');
    const noCredential = await cell.request(operation, { params, credential: '' });
    expect(noCredential.status).toBe(401);
    expect(await noCredential.json()).toMatchObject({ schemas: [errorSchema], status: '401' });

    const wrongCredential = await cell.request(operation, { params });
    expect(wrongCredential.status).toBe(401);
    expect(await wrongCredential.json()).toEqual({ schemas: [errorSchema], status: '401', detail: 'Invalid SCIM token (malformed)' });

    const { secret } = await createScimToken({ accountId: cell.accountId, name: 'local discovery provisioner', createdBy: cell.userId });
    const allowed = await cell.request(operation, { params, credential: secret });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toMatchObject(result);
  },
])));
