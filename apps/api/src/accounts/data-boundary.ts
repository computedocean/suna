/**
 * EU data boundary: one switch per account (`accounts.data_boundary = 'eu'`).
 *
 * While it is on, the workspace's own data stays in the EU, and the one
 * third party that holds the customer's accounts for it is refused with 403
 * `data_boundary` (the body of {@link dataBoundaryRefusal}). Nothing is
 * downgraded silently: the caller learns which feature was refused and why.
 *
 * Kept in the EU while on:
 * - Sandboxes and Files: only the Platinum home region (EU). Other regions and
 *   other sandbox providers are refused (platform/services/session-sandbox.ts).
 *
 * Refused while on:
 * - Composio connectors: they hold the customer's account tokens and run in
 *   the United States (decision 2026-12-04). Native connectors that call
 *   their service directly still work.
 * - Tavily, Serper and Firecrawl (decision 2026-12-06). Web search runs on
 *   Staan in the EU from its subprocessor effective date and is refused until
 *   then; on prod it is refused while Staan has no row (held out 2026-12-09);
 *   the Kortix API reads web pages itself; image search, crawl and map are
 *   refused (router/routes/proxy/eu-boundary.ts).
 *
 * Still works while on, through services in the United States (decisions
 * 2026-12-03 for models, 2026-12-04 for the rest): the customer chooses to
 * use each one, and the status names it with state `depends` so nobody is
 * surprised:
 * - AI models: where their data goes depends on the provider and its setup
 *   ({@link DATA_BOUNDARY_MODELS_NOTICE}, shown at provider setup on the web
 *   and in the CLI). A Bedrock key in an `eu-*` region never falls back to a
 *   `global.` profile (packages/llm-gateway dispatch.ts
 *   bedrockProfilePrefixes), and a new session prefers an EU Bedrock model
 *   when the workspace has one (llm-gateway/resolution/default-model.ts).
 * - Channels (Slack, Teams, Telegram, Discord, the email inbox, phone
 *   numbers, Kortix Bot over iMessage through Linq), Kortix Toolbox's paid
 *   data tools (Treg), dictation and push notifications to the mobile app.
 *
 * Two parts cannot be enforced per account; the status names them as open
 * until they move (`dataBoundaryStatus`):
 * - Kortix hosting (API servers, database, file storage): EU once the
 *   operator sets KORTIX_HOSTING_IN_EU.
 * - Workspace config (agents, skills, kortix.yaml): use your own Git repository
 *   instead of the Kortix-managed repository.
 *
 * Turning the switch on is refused while the account still uses a non-EU
 * part that a refusal at use time would not stop: Files in a non-EU region,
 * session sandboxes or /workspace volumes outside the EU (they hold workspace
 * data, and the session's next box starts there), and Composio
 * connections (their events arrive on their own).
 *
 * A new workspace can start with the switch on: `data_boundary: 'eu'` on its
 * create (projects/provision-core.ts) turns it on before the workspace has any
 * Files or sandbox, so nothing can block it.
 */
import { connectorConnections, connectors, drives, projectGitConnections, projectSessions, sessionSandboxes } from '@kortix/db';
import { formatSubprocessorDate } from '@kortix/shared/subprocessors';
import { and, eq, isNotNull, ne, sql } from 'drizzle-orm';

import { config } from '../config';
import { db } from '../shared/db';
import { isPlatinumConfigured } from '../shared/platinum';
import { workspaceRegionChoice } from '../shared/workspace-region-choice';
import { accountsView, projectsView, updateAccountRows } from '../workspaces/rows';
import { accountDataBoundary, type DataBoundary, EU_WEB_SEARCH_FROM, euWebSearchState } from './data-boundary-core';

// The rule itself (types, refusal body, error, reads, asserts) lives in
// data-boundary-core.ts, which imports nothing heavy: the LLM gateway and every
// gate import it. This file adds the status and the switch.
export * from './data-boundary-core';

// ─── status ────────────────────────────────────────────────────────────────

/**
 * What the boundary means for AI models while it is on. Every model and
 * provider stays usable; the web provider dialog and `kortix providers` show
 * this sentence (the `models` part's detail) when a provider is set up.
 */
export const DATA_BOUNDARY_MODELS_NOTICE =
  'Every model and provider still works. Where their data goes depends on the provider and how you set it up. ' +
  'Kortix models and Claude and ChatGPT logins run in the United States. ' +
  'Amazon Bedrock keeps data in the EU with an eu-* region and a bare or eu. model id.';

export type DataBoundaryPartState = 'in_eu' | 'blocked' | 'open' | 'depends';

export interface DataBoundaryPart {
  id: 'hosting' | 'workspace_config' | 'sandboxes' | 'models' | 'dictation' | 'connectors' | 'channels' | 'web_search' | 'toolbox' | 'push_notifications' | 'browser_accounts';
  name: string;
  /**
   * in_eu: runs in the EU. blocked: refused while on. open: outside the EU
   * (every part while off; hosting and config until they move). depends:
   * allowed while on, outside the EU when the customer uses it (AI models,
   * channels, dictation, push notifications).
   */
  state: DataBoundaryPartState;
  detail: string;
  /** The day (`YYYY-MM-DD`) a `blocked` part starts to run in the EU, when one is set (web search before Staan's effective date). */
  available_from?: string;
}

export interface DataBoundaryBlocker {
  id: 'files_region' | 'connector' | 'sandbox';
  message: string;
  /** How many items the blocker covers: the sessions of the `sandbox` blocker. */
  count?: number;
}

/** A session whose sandbox or /workspace volume keeps the workspace's data outside the EU. */
export interface ForeignSessionSandbox {
  sessionId: string;
  projectId: string;
  provider: string;
  region: string | null;
}

/**
 * Stored keys, never renamed: `RETIRED_EXTERNAL_ID_KEY`
 * (platform/services/retired-sandbox-row.ts) and `WORKSPACE_VOLUME_SESSION_KEY`
 * (platform/services/workspace-volume.ts). Named here so this module does not
 * load their import graphs.
 */
const RETIRED_EXTERNAL_ID_KEY = 'ephemeralRetiredExternalId';
const SUPPORT_EMAIL = 'support@kortix.com';
const WORKSPACE_VOLUME_KEY = 'workspace_volume';

/** True for a sandbox row outside the EU: the database guard's predicate (migration 20261202205151102). */
export function sandboxOutsideEu(row: { provider: string; metadata: unknown }): boolean {
  if (row.provider !== 'platinum') return true;
  const region = ((row.metadata ?? {}) as Record<string, unknown>).platinumRegion;
  return !(typeof region === 'string' ? region : 'eu').startsWith('eu');
}

/** True for a /workspace volume outside the EU (`location` null = the Platinum home region, EU). */
export function workspaceVolumeOutsideEu(location: string | null): boolean {
  return !(location ?? 'eu').startsWith('eu');
}

/**
 * Every session of the account that keeps workspace data outside the EU:
 *
 * - Its sandbox sits outside the EU. The sandbox keeps the workspace on its
 *   disk until the session is deleted, and every restart, resume or wake
 *   starts that same box. The predicate is the database guard's (migration
 *   20261202205151102). A retired row (`isRetiredSandboxRow`) holds no box:
 *   the next open boots a fresh one where the workspace's policy says.
 * - Or its /workspace volume (`metadata.workspace_volume`,
 *   platform/services/workspace-volume.ts) sits outside the EU, and the
 *   session is not deleted. Every box of the session starts in the volume's
 *   region, also after an idle box was retired. While the switch is on, the
 *   database refuses such a session row, new or brought back from deleted
 *   (migration 20261203190232184).
 */
export async function foreignSessionSandboxes(accountId: string): Promise<ForeignSessionSandbox[]> {
  const volumeRegion = sql<string | null>`${projectSessions.metadata}->${WORKSPACE_VOLUME_KEY}->>'location'`;
  const [boxes, volumes] = await Promise.all([
    db
      .select({
        sessionId: sessionSandboxes.sessionId,
        projectId: sessionSandboxes.projectId,
        provider: sessionSandboxes.provider,
        region: sql<string | null>`${sessionSandboxes.metadata}->>'platinumRegion'`,
      })
      .from(sessionSandboxes)
      .where(
        and(
          eq(sessionSandboxes.accountId, accountId),
          ne(sessionSandboxes.status, 'archived'),
          sql`(${sessionSandboxes.provider} <> 'platinum' or coalesce(${sessionSandboxes.metadata}->>'platinumRegion', 'eu') not like 'eu%')`,
          sql`not (${sessionSandboxes.status} = 'stopped' and ${sessionSandboxes.externalId} is null and ${sessionSandboxes.metadata} ? ${RETIRED_EXTERNAL_ID_KEY})`,
        ),
      ),
    db
      .select({ sessionId: projectSessions.sessionId, projectId: projectSessions.projectId, region: volumeRegion })
      .from(projectSessions)
      .where(
        and(
          eq(projectSessions.accountId, accountId),
          sql`not (${projectSessions.metadata} ? 'deletedAt')`,
          sql`coalesce(${volumeRegion}, 'eu') not like 'eu%'`,
        ),
      ),
  ]);
  const sessions = new Map(boxes.map((box) => [box.sessionId, box]));
  for (const volume of volumes) {
    if (!sessions.has(volume.sessionId)) sessions.set(volume.sessionId, { ...volume, provider: 'platinum' });
  }
  return [...sessions.values()].sort((a, b) => a.sessionId.localeCompare(b.sessionId));
}

/**
 * A connector's name as people know it: the catalog name of a Kortix app
 * ("Google Drive"), else a slug written as words ("google_drive" → "Google
 * Drive"), else the name as stored.
 */
async function connectorDisplayName(name: string): Promise<string> {
  const { MCP_APPS } = await import('../connectors/mcp-apps');
  const app = MCP_APPS.find((candidate) => candidate.slug === name);
  if (app) return app.name;
  if (!/^[a-z0-9]+([_-][a-z0-9]+)*$/.test(name)) return name;
  return name
    .split(/[_-]/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export interface DataBoundaryStatus {
  boundary: DataBoundary | null;
  /** True when the boundary is on and no part is still open. A `depends` part is the customer's setup, not open. */
  complete: boolean;
  parts: DataBoundaryPart[];
  /** What must go before the switch can turn on. Empty = it can. */
  blockers: DataBoundaryBlocker[];
}

async function accountProjects(accountId: string) {
  return db
    .select({
      projectId: projectsView.projectId,
      name: projectsView.name,
      repoUrl: projectsView.repoUrl,
      managed: projectGitConnections.managed,
      metadata: projectsView.metadata,
    })
    .from(projectsView)
    .leftJoin(projectGitConnections, eq(projectGitConnections.projectId, projectsView.projectId))
    .where(eq(projectsView.accountId, accountId));
}

/**
 * What must go before the switch can turn on: parts that stay outside the EU
 * without passing a refusal at use time.
 */
export async function dataBoundaryBlockers(accountId: string): Promise<DataBoundaryBlocker[]> {
  const blockers: DataBoundaryBlocker[] = [];
  // Every drive of the account: project Files and personal drives alike.
  const foreignDrives = await db
    .select({ name: drives.name, region: drives.platinumVolumeRegion })
    .from(drives)
    .where(and(eq(drives.accountId, accountId), isNotNull(drives.platinumVolumeRegion)));
  for (const drive of foreignDrives) {
    blockers.push({
      id: 'files_region',
      // No product surface moves a drive to another region: support does
      // (scripts/move-drives-region.ts). The web card adds "Contact us".
      message: `The drive "${drive.name}" is stored in ${drive.region}, outside the EU. Contact us at ${SUPPORT_EMAIL} and we move it to the EU for you.`,
    });
  }

  // Named by count and place only: a session's id helps no one, and its
  // title can summarize a private conversation the caller may not read.
  const foreignSandboxes = await foreignSessionSandboxes(accountId);
  if (foreignSandboxes.length) {
    const places = new Map<string, number>();
    for (const box of foreignSandboxes) {
      const place = box.provider === 'platinum' ? `Platinum ${box.region}` : box.provider === 'daytona' ? 'Daytona' : box.provider;
      places.set(place, (places.get(place) ?? 0) + 1);
    }
    const where = [...places].map(([place, count]) => `${place}: ${count}`).join(', ');
    const one = foreignSandboxes.length === 1;
    blockers.push({
      id: 'sandbox',
      message:
        `${one ? '1 session keeps its sandbox' : `${foreignSandboxes.length} sessions keep their sandbox`} outside the EU (${where}). ` +
        `Delete ${one ? 'it' : 'them'} first: you can restore ${one ? 'it' : 'each one'} from Recently deleted for 30 days.`,
      count: foreignSandboxes.length,
    });
  }

  // Composio delivers connector events (triggers) on its own,
  // so a refusal at call time does not stop them: the connection must go.
  const thirdPartyConnections = await db
    .select({ name: connectors.name })
    .from(connectorConnections)
    .innerJoin(connectors, eq(connectors.connectorId, connectorConnections.connectorId))
    .where(
      and(
        eq(connectors.accountId, accountId),
        eq(connectors.providerType, 'composio'),
        ne(connectorConnections.status, 'revoked'),
      ),
    );
  for (const name of new Set(thirdPartyConnections.map((c) => c.name))) {
    blockers.push({
      id: 'connector',
      message: `The connector "${await connectorDisplayName(name)}" is connected through Composio, which runs outside the EU. Disconnect it first.`,
    });
  }

  return blockers;
}

export async function dataBoundaryStatus(accountId: string): Promise<DataBoundaryStatus> {
  const boundary = await accountDataBoundary(accountId);
  const projects = await accountProjects(accountId);
  const configOnManagedGit = projects.some((project) => {
    if (project.managed !== null) return project.managed;
    const metadata = project.metadata;
    if (!metadata || typeof metadata !== 'object' || !('git' in metadata)) return false;
    const git = metadata.git;
    return typeof git === 'object' && git !== null && 'managed' in git && git.managed === true;
  });
  const off = boundary === null;
  const webSearch = euWebSearchState();
  // Allowed while on, through services outside the EU: the customer
  // chooses to use each one (see the header). Off: plain `open`.
  const usState: DataBoundaryPartState = off ? 'open' : 'depends';
  const blockers = off ? await dataBoundaryBlockers(accountId) : [];
  // Off, the sandboxes part says where they are, not what could happen: on an
  // EU home region every sandbox and drive is in the EU unless a blocker lists
  // one, or a project's region (`us`) starts new sessions in
  // KORTIX_PLATINUM_US_REGION (shared/workspace-region-choice.ts; placement in
  // platform/services/sandbox-region.ts imports this module). Without Platinum
  // the provider decides, and the place is unknown.
  const sandboxesAbroad = blockers.some((blocker) => blocker.id === 'sandbox' || blocker.id === 'files_region');
  const newSessionsInUs = projects.some((project) => workspaceRegionChoice(project.metadata) === 'us');
  const sandboxesState: DataBoundaryPartState = !off || (isPlatinumConfigured() && !sandboxesAbroad && !newSessionsInUs) ? 'in_eu' : 'open';
  const parts: DataBoundaryPart[] = [
    {
      id: 'hosting',
      name: 'Kortix servers, database and file storage',
      state: config.KORTIX_HOSTING_IN_EU ? 'in_eu' : 'open',
      detail: config.KORTIX_HOSTING_IN_EU
        ? 'Hosted in the EU.'
        : 'Hosted outside the EU on this deployment. They move to the EU with the region move.',
    },
    {
      id: 'workspace_config',
      name: 'Workspace config (agents, skills, kortix.yaml)',
      state: configOnManagedGit ? 'open' : 'depends',
      detail: configOnManagedGit
        ? 'Connect your own Git repository instead of the Kortix-managed repository.'
        : 'Connected to your own Git repository. You control its hosting.',
    },
    {
      id: 'sandboxes',
      name: 'Sandboxes and Files',
      state: sandboxesState,
      detail: !off
        ? 'Every sandbox and file runs in the EU. Other regions and providers are refused.'
        : sandboxesState === 'in_eu'
          ? 'Sandboxes and files run in the EU.'
          : sandboxesAbroad
            ? 'Some sessions or files are outside the EU: see the blockers.'
            : newSessionsInUs
              ? 'New sessions start in the United States (the workspace region).'
              : 'The sandbox provider of this deployment decides where sandboxes run.',
    },
    {
      id: 'models',
      name: 'AI models',
      state: off ? 'open' : 'depends',
      detail: off ? 'Kortix models and subscription logins use providers in the United States.' : DATA_BOUNDARY_MODELS_NOTICE,
    },
    {
      id: 'dictation',
      name: 'Dictation',
      state: usState,
      detail: off ? 'Runs on a speech service in the United States.' : 'Still works. Runs on a speech service in the United States.',
    },
    {
      id: 'connectors',
      name: 'Composio connectors',
      state: off ? 'open' : 'blocked',
      detail: off
        ? 'Composio runs in the United States.'
        : 'Turned off. Connectors that call their service directly, such as Google, still work.',
    },
    {
      id: 'channels',
      name: 'Channels (Slack, Teams, Telegram, Discord, email, phone, iMessage)',
      state: usState,
      detail:
        (off ? '' : 'Still work. ') +
        'Messages pass through the service you connect: where it keeps them depends on that service and your plan with it. ' +
        'Kortix email inboxes (Resend), phone numbers (Telnyx) and iMessage with Kortix agents (Linq) run in the United States.',
    },
    {
      id: 'web_search',
      name: 'Web search and page fetch',
      state: off ? 'open' : webSearch === 'live' ? 'in_eu' : 'blocked',
      detail: off
        ? 'Tavily, Serper and Firecrawl run them, in the United States.'
        : (webSearch === 'live'
            ? 'Searches run on Staan, in the EU.'
            : webSearch === 'before_date'
              ? `Web search is off until ${formatSubprocessorDate(EU_WEB_SEARCH_FROM)}, then it runs on Staan, in the EU.`
              : 'Web search is off: no search service in the EU is set up.') +
          ' Kortix reads web pages itself, in the EU. Image search is off.',
      ...(!off && webSearch === 'before_date' ? { available_from: EU_WEB_SEARCH_FROM } : {}),
    },
    {
      // Kortix Toolbox (connectors/kortix-agent/toolbox.ts): an agent calls a
      // paid data tool, and treg (treg.ts) runs it with the tool's provider.
      id: 'toolbox',
      name: 'Kortix Toolbox',
      state: usState,
      detail: (off ? '' : 'Still works. ') + 'Its paid data tools run through Treg and each tool\'s provider, in the United States.',
    },
    {
      id: 'push_notifications',
      name: 'Push notifications',
      state: usState,
      detail:
        "Notifications to the Kortix mobile app. Every app's notifications reach iPhones through Apple and Android phones through Google. " +
        'Ours get there through Expo, in the United States. Browser notifications are encrypted: only your browser can read them.',
    },
    {
      // The Browser connector (connectors/kortix-agent/browser): each account's
      // browser runs on Platinum, like a sandbox, and reaches its site through
      // a residential exit in the account's country. With the boundary on, a
      // country outside the EU is refused when the account is added.
      id: 'browser_accounts',
      name: 'Agent browser',
      state: off ? 'open' : isPlatinumConfigured() ? 'in_eu' : 'open',
      detail: off
        ? 'Each Browser account reaches its site from the country picked for it.'
        : 'Browser accounts reach their sites from EU countries only. Other countries are refused.',
    },
  ];
  return {
    boundary,
    complete: !off && parts.every((p) => p.state !== 'open'),
    parts,
    blockers,
  };
}

/**
 * Turns the switch on unless a blocker exists, as one decision. The account
 * row stays locked FOR UPDATE from the blocker read to the write. Every write
 * that creates a blocker takes FOR KEY SHARE on the same row first (the
 * database write guard, migration 20261202205151102), so it commits before
 * this read and blocks the switch, or it waits and is refused.
 */
export async function enableAccountDataBoundary(
  accountId: string,
): Promise<{ before: DataBoundary | null; blockers: DataBoundaryBlocker[] }> {
  return db.transaction(async (tx) => {
    const locked = await tx.execute<{ data_boundary: string | null }>(
      sql`select data_boundary from kortix.accounts where account_id = ${accountId} for update`,
    );
    const before: DataBoundary | null = locked[0]?.data_boundary === 'eu' ? 'eu' : null;
    if (before) return { before, blockers: [] };
    // Read on other connections while this transaction holds the lock: they
    // see every committed row, and a guarded write in flight waits for the lock.
    const blockers = await dataBoundaryBlockers(accountId);
    if (blockers.length) return { before, blockers };
    await updateAccountRows(eq(accountsView.accountId, accountId), { dataBoundary: 'eu', updatedAt: new Date() }, tx);
    return { before, blockers: [] };
  });
}

/** Sets the switch. Returns the boundary before the change. Turning it on goes through {@link enableAccountDataBoundary}. */
export async function setAccountDataBoundary(accountId: string, boundary: DataBoundary | null): Promise<DataBoundary | null> {
  const before = await accountDataBoundary(accountId);
  if (before !== boundary) {
    await updateAccountRows(eq(accountsView.accountId, accountId), { dataBoundary: boundary, updatedAt: new Date() });
  }
  return before;
}
