import { createRoute, z } from '@hono/zod-openapi';
import { errorSqlstate } from '../../shared/error-cause';
import { auth, errors, json } from '../../openapi';
import { actorOf } from '../../middleware/actor';
import { loadProjectForUser } from '../lib/access';
import { projectsApp } from '../lib/app';
import { serviceAccountSecretInput } from '../secrets/service-account-input';
import { createServiceAccountSecret } from '../secrets/service-account';
import { PERSON_APPROVED_OPERATION } from '../../iam/kortix-rules';

export function registerSecretServiceAccountRoutes(): void {
  projectsApp.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/secrets/service-account', operationId: PERSON_APPROVED_OPERATION.CREATE_SERVICE_ACCOUNT_SECRET, 'x-kortix-action': 'project.credentials.issue', 'x-kortix-exposure': 'agent', tags: ['secrets'],
    summary: 'Create a member service account directly into an App-only secret', ...auth,
    request: { params: z.object({ workspaceId: z.string() }), body: { content: { 'application/json': { schema: serviceAccountSecretInput } } } },
    responses: { 201: json(z.object({ service_account_id: z.string(), secret_name: z.string() }), 'Credential stored without revealing its bearer'), ...errors(400, 403, 404, 409, 500) },
  }), async c => {
    const projectId = c.req.valid('param').workspaceId;
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    try {
      return c.json(await createServiceAccountSecret(await actorOf(c, loaded.row.accountId), projectId, c.req.valid('json')), 201);
    } catch (error) {
      // Unique name collisions roll the entire transaction back. Do not expose
      // SQL details: the failing insert contains the encrypted credential.
      if (errorSqlstate(error) === '23505') return c.json({ error: 'Secret or service account name already exists' }, 409);
      if (error instanceof Error && 'status' in error) throw error;
      // Do not let a query error serialize credential material or bound SQL.
      return c.json({ error: 'Credential creation failed; no credential was stored' }, 500);
    }
  });
}
