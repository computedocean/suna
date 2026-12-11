/**
 * What an agent may do on a connector: the accounts it runs as, each with its
 * rule set (`agent_connector_access`). The agent page's Connectors view and a
 * connector's Agents tab read the same view (`agent-access-view.ts`) and
 * write through the one PUT.
 */
import { type OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { auth, errors, json } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import { setAgentConnectorAccess } from '../agent-access';
import { agentAccessView } from '../agent-access-view';
import { assertAgentFileManager } from '../http-principal';
import { manifestAgentGrantsFor } from '../manifest-policies';
import type { ConnectorRouterDeps } from '../router';
import { OpaqueSchema, ProjectParam, ProjectSlugParam } from './shared';

const AgentParam = z.object({ workspaceId: z.string(), agentName: z.string() });
const AgentSlugParam = z.object({ workspaceId: z.string(), agentName: z.string(), slug: z.string() });
const AccessInputSchema = z
  .object({
    accounts: z
      .array(
        z.object({
          connection_id: z.string().uuid().nullable(),
          policy_set: z.string().min(1).nullable(),
          default: z.boolean().optional(),
        }),
      )
      .max(50),
  })
  .openapi('AgentConnectorAccessInput');

export function registerAgentAccessRoutes(app: OpenAPIHono, deps: ConnectorRouterDeps): void {
  app.openapi(
    createRoute({
      method: 'get',
      path: '/projects/{workspaceId}/agents/{agentName}/access',
      operationId: 'connectors.agent_access.get',
      'x-kortix-action': 'project.connector.write',
      'x-kortix-exposure': 'agent',
      tags: ['connector'],
      summary: "One agent's connectors: the accounts it runs as, each with its rule set",
      ...auth,
      request: { params: AgentParam },
      responses: { 200: json(OpaqueSchema, "The agent's connector access"), ...errors(403, 404) },
    }),
    async (c: Context) => {
      const projectId = workspaceIdParam(c)!;
      const agentName = c.req.param('agentName')!;
      const admin = await deps.resolveAdmin(c, projectId);
      if (!admin) return c.json({ error: 'forbidden' }, 403);
      const view = await agentAccessView(projectId, admin.accountId, admin.userId);
      const agent = view?.agents.find((row) => row.agent === agentName);
      if (!view || !agent) return c.json({ error: `No agent "${agentName}" in kortix.yaml.`, code: 'agent_not_found' }, 404);
      return c.json({
        agent: agentName,
        connectors: view.connectors.map((connector) => ({ ...connector, ...agent.cells[connector.slug]! })),
      });
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/projects/{workspaceId}/access',
      operationId: 'connectors.access_view.get',
      'x-kortix-action': 'project.connector.write',
      'x-kortix-exposure': 'agent',
      tags: ['connector'],
      summary: 'Every connector × every agent: the accounts each runs as and their rule sets',
      ...auth,
      request: { params: ProjectParam },
      responses: { 200: json(OpaqueSchema, 'The access view'), ...errors(403, 404) },
    }),
    async (c: Context) => {
      const projectId = workspaceIdParam(c)!;
      const admin = await deps.resolveAdmin(c, projectId);
      if (!admin) return c.json({ error: 'forbidden' }, 403);
      const view = await agentAccessView(projectId, admin.accountId, admin.userId);
      if (!view) return c.json({ error: 'kortix.yaml cannot be read', code: 'manifest_unreadable' }, 404);
      return c.json(view);
    },
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/projects/{workspaceId}/connectors/{slug}/access',
      operationId: 'connectors.access.list',
      'x-kortix-action': 'project.connector.write',
      'x-kortix-exposure': 'agent',
      tags: ['connector'],
      summary: "One connector's agents: the accounts each runs as, each with its rule set",
      ...auth,
      request: { params: ProjectSlugParam },
      responses: { 200: json(OpaqueSchema, "The connector's agents"), ...errors(403, 404) },
    }),
    async (c: Context) => {
      const projectId = workspaceIdParam(c)!;
      const slug = c.req.param('slug')!;
      const admin = await deps.resolveAdmin(c, projectId);
      if (!admin) return c.json({ error: 'forbidden' }, 403);
      const view = await agentAccessView(projectId, admin.accountId, admin.userId);
      const connector = view?.connectors.find((row) => row.slug === slug);
      if (!view || !connector) return c.json({ error: `No connector "${slug}".`, code: 'connector_not_found' }, 404);
      return c.json({ ...connector, agents: view.agents.map(({ agent, cells }) => ({ agent, ...cells[slug]! })) });
    },
  );

  app.openapi(
    createRoute({
      method: 'put',
      path: '/projects/{workspaceId}/agents/{agentName}/access/{slug}',
      operationId: 'connectors.agent_access.set',
      'x-kortix-action': 'project.agent.write',
      // People only for now: an agent giving accounts would need the grant
      // non-escalation check (iam/agent-grant-ceiling.ts) extended to accounts.
      'x-kortix-exposure': 'human',
      tags: ['connector'],
      summary: 'Set the accounts an agent runs a connector as, each with its rule set; [] returns it to kortix.yaml',
      ...auth,
      request: { params: AgentSlugParam, body: { content: { 'application/json': { schema: AccessInputSchema } } } },
      responses: { 200: json(OpaqueSchema, 'Access set'), ...errors(400, 403, 404) },
    }),
    async (c: Context) => {
      const projectId = workspaceIdParam(c)!;
      const agentName = c.req.param('agentName')!;
      const slug = c.req.param('slug')!;
      const admin = await deps.resolveAdmin(c, projectId);
      if (!admin) return c.json({ error: 'forbidden' }, 403);
      // The agent's permission lines (AD13, M4): manage on its file `/Agents/<name>.yaml`. `project.agent.write`
      // gives it; with `path_access` on, a person's config grant of manage too (A2.11).
      if (!(await assertAgentFileManager(c, projectId, agentName))) return c.json({ error: 'forbidden' }, 403);
      const parsed = AccessInputSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? 'invalid body', code: 'invalid_body' }, 400);
      const grants = await manifestAgentGrantsFor(projectId);
      if (!grants?.has(agentName)) return c.json({ error: `No agent "${agentName}" in kortix.yaml.`, code: 'agent_not_found' }, 404);
      const result = await setAgentConnectorAccess({
        projectId,
        accountId: admin.accountId,
        userId: admin.userId,
        agentName,
        slug,
        entries: parsed.data.accounts,
      });
      if (!result.ok) return c.json({ error: result.error, code: result.code }, result.status);
      return c.json({ ok: true, agent: agentName, slug, accounts: result.entries });
    },
  );
}
