/** Project members: the access roster and per-member role changes and removal. */
import { PROJECT_ACTIONS } from '../../iam';
import { invalidateIamCacheForUser } from '../../iam/cache-invalidation';
import { actorOf } from '../../iam/actor';
import { visibleDirectory, visibleProjectRoster } from '../../iam/directory-visibility';
import { revokeProjectRole } from '../../iam/assignments';
import { revokePersonShares } from '../../drives/service';
import { pathAccessSeedOf } from '../../iam/path-access';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { parseAssignableProjectRole, PROJECT_ROLE_INPUT_ERROR } from '../../iam/roles';
import { auth, errors, json, lenientBody } from '../../openapi';
import { isAccountManager, type AccountRole } from '../access';
import { buildProjectAccessView } from '../lib/project-access-view';
import { createRoute, z } from '@hono/zod-openapi';
import {
  grantProjectRole,
  loadProjectForUser,
  parseExpiresAtBody,
  assertProjectCapability,
} from '../lib/access';
import { AccessMemberSchema, projectsApp } from '../lib/app';
import { getAccountMembership } from '../lib/user-identity';
import { readJsonObject } from '../../shared/http-body';
import { workspaceIdParam } from '../../shared/route-params';

export function registerProjectAccessRoutes(): void {
  // GET /v1/projects/:projectId/access
  // Lists the account members the caller may see and their explicit/effective
  // project access: every member with `member.read`, only themselves without
  // it, and everyone with access when they manage the project
  // (iam/directory-visibility.ts).

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/access',
      operationId: 'access.members.list',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_MEMBERS_READ,
      'x-kortix-exposure': 'agent',
      tags: ['access'],
      summary: 'List project members and their roles',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string() }),
        },
      responses: {
          200: json(z.object({ members: z.array(AccessMemberSchema) }).passthrough(), 'Access members'),
          ...errors(404),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_MEMBERS_READ);

    const [view, visible] = await Promise.all([
      buildProjectAccessView(loaded),
      visibleDirectory(await actorOf(c, loaded.row.accountId)),
    ]);
    return c.json(visibleProjectRoster(view, visible), 200);
  },
  );

  projectsApp.openapi(
    createRoute({
      method: 'put',
      path: '/{workspaceId}/access/{userId}',
      operationId: 'access.members.set',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE,
      'x-kortix-exposure': 'agent',
      tags: ['access'],
      summary: 'Set a member\'s role on a project',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string(), userId: z.string() }),
          body: { content: { 'application/json': { schema: lenientBody({
              role: z.enum(['manager', 'member']).openapi({ description: 'Project role.' }),
              expires_at: z.string().optional().openapi({ description: 'ISO-8601 expiry. null removes it.' }),
            }) } } },
        },
      responses: {
          200: json(z.any(), 'OK'),
          ...errors(400, 404),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const targetUserId = c.req.param('userId');
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE);

    const body = await readJsonObject(c);
    const role = parseAssignableProjectRole(body.role);
    if (!role) return c.json({ error: PROJECT_ROLE_INPUT_ERROR }, 400);
    const expires = parseExpiresAtBody(body.expires_at);
    if (!expires.ok) return c.json({ error: expires.error }, 400);

    const targetMembership = await getAccountMembership(targetUserId, loaded.row.accountId);
    if (!targetMembership) {
      return c.json({ error: 'User is not a member of this account' }, 404);
    }

    const targetAccountRole = targetMembership.accountRole as AccountRole;
    if (isAccountManager(targetAccountRole)) {
      // An owner/admin already has implicit Manager on every project, so a direct
      // project-role assignment adds nothing and only confuses the members list.
      // The route asserted project.members.manage above; `revokeProjectRole`
      // carries that through rather than re-deriving a different permission.
      await revokeProjectRole(await actorOf(c, loaded.row.accountId), loaded.row.accountId, projectId, {
        type: 'user',
        id: targetUserId,
      });
      invalidateIamCacheForUser(targetUserId);

      return c.json({
        user_id: targetUserId,
        account_role: targetAccountRole,
        project_role: null,
        effective_project_role: 'manager',
        has_implicit_access: true,
      }, 200);
    }

    await grantProjectRole({
      accountId: loaded.row.accountId,
      projectId,
      userId: targetUserId,
      role,
      grantedBy: loaded.userId,
      expiresAt: expires.value,
    });

    return c.json({
      user_id: targetUserId,
      account_role: targetAccountRole,
      project_role: role,
      effective_project_role: role,
      has_implicit_access: false,
    }, 200);
  },
  );

  // DELETE /v1/projects/:projectId/access/:userId

  projectsApp.openapi(
    createRoute({
      method: 'delete',
      path: '/{workspaceId}/access/{userId}',
      operationId: 'access.members.delete',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE,
      'x-kortix-exposure': 'agent',
      tags: ['access'],
      summary: 'Remove a member from a project',
      ...auth,
        request: {
          params: z.object({ workspaceId: z.string(), userId: z.string() }),
        },
      responses: {
          200: json(z.any(), 'OK'),
          ...errors(404, 409),
      },
    }),
    async (c) => {
    const projectId = workspaceIdParam(c);
    const targetUserId = c.req.param('userId');
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) return c.json({ error: 'Not found' }, 404);
    await assertProjectCapability(c, loaded.userId, loaded.row.accountId, projectId, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE);

    const targetMembership = await getAccountMembership(targetUserId, loaded.row.accountId);
    if (!targetMembership) {
      return c.json({ error: 'User is not a member of this account' }, 404);
    }

    const targetAccountRole = targetMembership.accountRole as AccountRole;
    if (isAccountManager(targetAccountRole)) {
      return c.json({ error: 'Owners and admins have implicit access to every project' }, 409);
    }

    const writer = await actorOf(c, loaded.row.accountId);
    // `path_access` on: a Drive share with a person counts, so their manual shares in this
    // project go with them (Drive-style Access Plan A2.6). Off, they stay inert, as before.
    // Their config grants go whatever the flag: only a seeded workspace (or one with the
    // flag on) holds any, and they must not count again when the flag is on again. Before
    // the role: the role's revoke revokes the shares of whoever no longer reaches the
    // workspace (drives/service.ts `revokeSharesOfUnreached`), as Kortix; these name the
    // person who removed them.
    const pathAccess = resolveFeatureFlag(loaded.row.metadata, 'path_access');
    if (pathAccess || pathAccessSeedOf(loaded.row.metadata) !== null) {
      await revokePersonShares(writer, loaded.row.accountId, projectId, targetUserId, { folderShares: pathAccess });
    }
    await revokeProjectRole(writer, loaded.row.accountId, projectId, {
      type: 'user',
      id: targetUserId,
    });
    invalidateIamCacheForUser(targetUserId);

    return c.json({ ok: true }, 200);
  },
  );
}
