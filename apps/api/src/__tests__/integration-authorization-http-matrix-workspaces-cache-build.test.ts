import { afterAll, beforeAll, expect, mock } from 'bun:test';
import { accountMembers, projectSessions, sessionSandboxes } from '@kortix/db';
import { and, eq, sql } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../shared/db';
import { metadataMergeSubtree, projectsView, updateProjectRowsReturning } from '../workspaces/rows';
import { insertIntoView } from './helpers/compat-views';
import { createLocalGitUpstream } from './helpers/local-git-upstream';

// Keep the real session transaction. Stop at the same provider-facing seam as
// sessions.create-characterization; this suite must never start a sandbox.
const dispatches: Array<{ sandboxId: string; projectId: string; accountId: string; userId: string; agentName?: string }> = [];
const sandbox = await import('../platform/services/session-sandbox');
mock.module('../platform/services/session-sandbox', () => ({
  ...sandbox,
  provisionSessionSandbox: async ({ sandboxId, projectId, accountId, userId, agentName, initialTurn }: Parameters<typeof sandbox.provisionSessionSandbox>[0]) => {
    if (initialTurn) throw new Error('Cache dispatch fixture must not run a model turn');
    dispatches.push({ sandboxId, projectId, accountId, userId, agentName });
  },
}));
const { registerAuthorizationMatrix } = await import('./helpers/authorization-http-matrix');

const upstream = createLocalGitUpstream('matrix-workspace-cache-build', {
  'kortix.yaml': 'kortix_version: 3\ndefault_agent: fixture-builder\nagents:\n  fixture-builder:\n    description: Synthetic workspace cache builder\n    prompt: Local test fixture only\n',
});
const original = {
  KORTIX_URL: config.KORTIX_URL,
  KORTIX_BILLING_INTERNAL_ENABLED: config.KORTIX_BILLING_INTERNAL_ENABLED,
  PLATINUM_API_URL: config.PLATINUM_API_URL,
  PLATINUM_API_KEY: config.PLATINUM_API_KEY,
  POSTHOG_PROJECT_KEY: config.POSTHOG_PROJECT_KEY,
};
const builderUsers: string[] = [];
beforeAll(() => {
  // The static callback validator only checks the reserved hostname; no request is sent to it.
  config.KORTIX_URL = 'https://cache-matrix.invalid';
  config.KORTIX_BILLING_INTERNAL_ENABLED = false;
  config.PLATINUM_API_URL = 'http://127.0.0.1:1';
  // Capability detection requires a nonempty value; this string is not a provider credential.
  config.PLATINUM_API_KEY = 'synthetic-cache-capability-flag';
  config.POSTHOG_PROJECT_KEY = '';
});

registerAuthorizationMatrix('workspaces-cache-build', {
  'workspace_cache.build': async cell => {
    const operation = 'workspace_cache.build';
    const builder = crypto.randomUUID();
    builderUsers.push(builder);
    await db.execute(sql`insert into auth.users (id, email) values (${builder}::uuid, ${`${builder}@example.test`})`);
    await insertIntoView(db, accountMembers, { accountId: cell.accountId, userId: builder, accountRole: 'owner' });
    await updateProjectRowsReturning(eq(projectsView.projectId, cell.projectId), {
      metadata: metadataMergeSubtree('workspace_cache', { agent: 'fixture-builder', user_id: builder, named_at: new Date().toISOString() }),
    });
    const buildRows = () => db.select().from(projectSessions)
      .where(and(eq(projectSessions.projectId, cell.projectId), sql`${projectSessions.metadata} ? 'workspace_cache_build'`));
    const localDispatches = () => dispatches.filter(item => item.projectId === cell.projectId);
    const allowed = cell.caller === 'person' && (cell.role === 'owner' || cell.role === 'manager');
    const response = await cell.request(operation);
    expect(response.status, await response.clone().text()).toBe(allowed ? 202 : 403);
    if (!allowed) {
      if (cell.sessionCaller) expect(await response.json()).toMatchObject({ code: 'operation_not_for_agents', operation });
      expect(await buildRows()).toEqual([]);
      expect(localDispatches()).toEqual([]);
      return;
    }

    const [row] = await buildRows();
    if (!row) throw new Error('Cache build accepted without a durable session');
    expect(await response.json()).toEqual({ session_id: row.sessionId });
    expect(row).toMatchObject({
      accountId: cell.accountId, projectId: cell.projectId, createdBy: builder,
      agentName: 'fixture-builder', origin: 'system',
      metadata: { source: 'system:workspace-cache', workspace_cache_build: { state: 'starting', started_at: expect.any(String) } },
    });
    expect(localDispatches()).toEqual([{ sandboxId: row.sessionId, projectId: cell.projectId, accountId: cell.accountId, userId: builder, agentName: 'fixture-builder' }]);
    expect(await db.select({ id: sessionSandboxes.sandboxId }).from(sessionSandboxes).where(eq(sessionSandboxes.sessionId, row.sessionId))).toEqual([]);

    const duplicate = await cell.request(operation);
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ code: 'build_running' });
    expect((await buildRows()).map(item => item.sessionId)).toEqual([row.sessionId]);
    expect(localDispatches()).toHaveLength(1);
  },
}, {
  repoUrl: upstream.repoUrl,
  metadata: {
    experimental: { platinum_cache: true },
    // Native admission needs a catalog entry. It has no credentials or reachable model server.
    custom_llm_providers: [{ id: 'fixture-only', name: 'Synthetic catalog', base_url: 'http://127.0.0.1:1/v1', models: [{ id: 'never-run', name: 'Never run' }] }],
  },
});

afterAll(async () => {
  try {
    for (const id of builderUsers) await db.execute(sql`delete from auth.users where id = ${id}::uuid`);
  } finally {
    Object.assign(config, original);
    upstream.remove();
  }
});
