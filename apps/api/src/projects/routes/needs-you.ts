/**
 * Needs you: `GET /v1/workspaces/:workspaceId/needs-you` (flag `kortix_bot`).
 *
 * The route reads who calls and what they may do, then hands plain values to
 * `projects/lib/needs-you/service.ts`. Wire contract: @kortix/api-contract
 * needs-you.ts. Flag off: `403 feature_disabled`. A bad `tz`: `400 needs_you_invalid`.
 * The mobile app (no Tasks page yet) gets each `task_ready` item as a `review` of
 * the task session (`withoutTaskItems`).
 */
import { createRoute, z } from '@hono/zod-openapi';
import { NEEDS_YOU_LIMITS, NeedsYouResponseSchema } from '@kortix/api-contract';
import { canonicalAgentName } from '@kortix/shared';
import { requireFeatureFlag } from '../../feature-flags/gate';
import { actorOf } from '../../iam/actor';
import { auth, errors, json, queryText } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import { loadProjectForUser, projectCapabilityAllowed } from '../lib/access';
import { projectsApp } from '../lib/app';
import { isMobileClient, isTimeZone, startOfDay, withoutTaskItems } from '../lib/needs-you/map';
import { listNeedsYou } from '../lib/needs-you/service';
import { needsYouCallerOf } from '../lib/http-needs-you-caller';

const BOT_SLUG_MAX = 64;

export function registerNeedsYouRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/needs-you',
      operationId: 'needs_you.list',
      'x-kortix-action': 'project.read',
      'x-kortix-exposure': 'agent',
      tags: ['bots'],
      summary: 'List what waits on the caller',
      description:
        'Open questions, permission asks, connector approvals, colleague access asks, review items, change requests and goals that wait on the caller, ' +
        `newest first (at most ${NEEDS_YOU_LIMITS.items_max}), and what the caller resolved since the start of the day (at most ${NEEDS_YOU_LIMITS.resolved_max}). ` +
        'Only items the caller may decide, by each store\'s own rule. Each item names the agent that asked and the Bot it belongs to. Flag `kortix_bot`.',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        query: z
          .object({
            bot: queryText('Only the items of this Bot (a primary agent slug).'),
            tz: queryText('An IANA time zone for the start of the day of `resolved_today`. Default UTC. An unknown zone is a 400.'),
          })
          .passthrough(),
      },
      responses: { 200: json(NeedsYouResponseSchema, 'What waits on the caller'), ...errors(400, 403, 404) },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c) ?? '';
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      const gate = requireFeatureFlag(c, loaded.row.metadata, 'kortix_bot');
      if (gate) return gate;

      const tz = c.req.query('tz')?.trim() || null;
      if (tz && !isTimeZone(tz)) return c.json({ error: `"${tz.slice(0, 64)}" is not an IANA time zone.`, code: 'needs_you_invalid' }, 400);
      const rawBot = c.req.query('bot')?.trim() || null;
      if (rawBot && rawBot.length > BOT_SLUG_MAX) return c.json({ error: 'bot is not an agent slug.', code: 'needs_you_invalid' }, 400);
      const bot = rawBot ? canonicalAgentName(rawBot) : null;

      const [caller, actor] = await Promise.all([needsYouCallerOf(c, loaded), actorOf(c, loaded.row.accountId)]);
      const body = await listNeedsYou({
        project: loaded.row,
        dayStart: startOfDay(new Date(), tz),
        bot,
        // The request's own actor gates which Bots an item may name (a session credential's agent scope included).
        caller: { ...caller, actor, readsTaskContent: await projectCapabilityAllowed(c, loaded.userId, loaded.row.accountId, loaded.row.projectId, 'project.session.read') },
      });
      // The mobile app has no Tasks page yet: it reads a ready task as a review of the task's session.
      return c.json(isMobileClient(c.req.header('x-kortix-client-version')) ? withoutTaskItems(body) : body, 200);
    },
  );
}
