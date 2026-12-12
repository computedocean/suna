import { afterAll, expect } from 'bun:test';
import { config } from '../../config';
import { createScimToken } from '../../repositories/scim';
import { operationById } from '../../shared/operation-registry';
import type { AuthorizationMatrixCell } from './authorization-http-matrix';

export const scimCore = 'urn:ietf:params:scim:schemas:core:2.0:';
export const scimMessages = 'urn:ietf:params:scim:api:messages:2.0:';

export function enableLocalScim() {
  const previous = config.ENTERPRISE_LICENSE_AVAILABLE;
  config.ENTERPRISE_LICENSE_AVAILABLE = true;
  afterAll(() => { config.ENTERPRISE_LICENSE_AVAILABLE = previous; });
}

export async function assertScimRefusals(
  cell: AuthorizationMatrixCell, id: string, method: string,
  input: NonNullable<Parameters<AuthorizationMatrixCell['request']>[1]>,
  assertUnchanged: () => Promise<void>,
) {
  expect(operationById(id)?.method).toBe(method);
  for (const credential of ['', cell.token]) {
    const response = await cell.request(id, { ...input, credential });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ schemas: [`${scimMessages}Error`], status: '401' });
    await assertUnchanged();
  }
  return (await createScimToken({ accountId: cell.accountId, name: 'local directory provisioner', createdBy: cell.userId })).secret;
}
