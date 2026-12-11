/**
 * Unified feature-flag registry.
 *
 * We ship fast and we ship a lot. Any surface — experimental, beta, or fully
 * stable — can ship dark behind a per-project flag and be turned on from
 * Settings → Feature flags. "Experimental" is a stability badge on a flag,
 * not the system's name.
 *
 * Each flag has two gates:
 *   • available  — does the PLATFORM support it at all (operator env)? When a
 *                  flag is unavailable, the per-project toggle is hidden and
 *                  the surface stays dark no matter what a project has chosen.
 *   • enabled    — the EFFECTIVE per-project state: the project's explicit
 *                  choice (projects.metadata.experimental[key]) over the
 *                  operator default. `enabled` always implies `available`.
 *
 * Per-project state is DB-only (projects.metadata) — never in kortix.yaml.
 * The `experimental` metadata key is a stable storage detail; do not rename it.
 *
 * To add a flag, the key goes in SIX places. Typecheck forces only one of them
 * (the SDK union), so do not rely on a clean build:
 *
 *   1. `FeatureFlagMapSchema` — packages/api-contract/src/index.ts
 *   2. TWO sites in packages/api-contract/src/__tests__/schemas.test.ts: a
 *      project fixture, and a hand-written copy of the key list
 *   3. The `FeatureFlagKey` union AND the `FEATURE_FLAG_KEYS` array —
 *      packages/sdk/.../projects-client/projects.ts. Only the union is
 *      typechecked; a missing array entry compiles fine.
 *   4. Another hand-written copy in that package's projects.test.ts
 *   5. An entry below, DECLARING its enforcement mode
 *   6. One map entry: the served-key list is one line per new key in
 *      packages/sdk/src/react/use-feature-flag.ts (`useFeatureFlags`); every
 *      other copy — gate reads, `requiresFlag`, the palette map — derives from it.
 *
 * Then gate its routes with `requireFeatureFlag` (enforcement: 'routes'), or
 * its runtime behavior on `resolveFeatureFlag` (enforcement: 'behavioral').
 *
 * ## A flag gates EVERY surface
 *
 * Off, nothing of the feature exists in the project except the fact that its
 * flag is off. On, everything shows and loads. Each surface has one mechanism:
 *
 *   • API — `requireFeatureFlag` on its routes (403 `feature_disabled`).
 *   • Session box — the API lists the enabled flags in KORTIX_FEATURE_FLAGS
 *     (projects/lib/feature-flag-env.ts). Boot-only; a change reaches the next
 *     new box.
 *   • Managed skill — put the feature's agent docs in their own skill under
 *     packages/starter/templates/managed/skills, with `metadata:
 *     kortix-feature-flag: <key>` in its frontmatter. kortixd withholds it from a
 *     box without the flag; the project's skill list hides it. Never describe a
 *     flagged feature inside an unflagged skill (kortix-system, kortix-cli).
 *   • CLI command — `featureFlag: '<key>'` on its apps/cli/src/command-table.ts
 *     entry: listed and run only where the flag is known on — the box's list,
 *     or outside a box the linked project's flags from the API. Never suggested
 *     for a typo. `kortix system-skills` follows the same rule for a skill.
 *   • IAM — `iamActions` on the entry: the account permission catalog leaves
 *     them out until a project of the account has the flag on.
 *   • Notification kind — no kind is feature-flagged today. Before adding
 *     one, implement its settings and inbox gating together. Settings use
 *     the SDK's `hiddenNotificationKinds`, which currently returns only the
 *     preferences API's `hidden_kinds`; the projects argument is retained
 *     for compatibility, not flag evaluation. A flagged inbox kind must be
 *     hidden for a project with the flag off.
 *   • Web — `useFeatureFlag` hides every entry point (sidebar row, More menu,
 *     palette via `requiresFlag`, permission group via `featureFlag` in
 *     agent-editor-catalog.ts); a page a deep link still reaches renders
 *     `FeatureGateScreen` and loads no data. Public docs describe a feature
 *     once it is on by default; until then its reference lives in its skill.
 *
 * FOUR separate tests guard those six sites, each in its own package, so each
 * one fails only when that package's suite runs — they surface one CI round at
 * a time. `unit-feature-flag-drift.test.ts` compares contract <-> SDK <->
 * registry and catches 1/3/5 only. List every holder before you start:
 *
 *   rg -l "reminders" --glob '!node_modules' . | xargs rg -l "voice_call"
 *
 * The UI renders straight from {@link buildFeatureFlagCatalog}, so a new entry
 * lights up in Settings automatically. `unit-feature-flags.test.ts` pins the
 * catalog to the contract key list and requires every entry to declare its
 * enforcement.
 *
 * ## Hidden flags (`catalogHidden`)
 *
 * A flag that has become THE behavior is no longer a choice we present, but it
 * is not yet safe to delete: support still needs one lever to put a single
 * project back on the old behavior while that project migrates.
 * `catalogHidden: true` is exactly that state — RESOLVABLE but UNADVERTISED:
 *
 *   • `resolveFeatureFlag` / `resolveFeatureFlags` — UNCHANGED. The platform
 *     default still applies and an explicit project override still wins.
 *   • `buildFeatureFlagCatalog` — OMITS the entry while it is off, so
 *     Settings → Feature flags never offers it. While it is ON the catalog
 *     lists it with `operator_only: true`, so people and agents
 *     (`kortix projects features`) see it, read-only.
 *   • Writes — `PATCH /projects/:id/features` accepts the key only from a
 *     platform operator (403 `feature_operator_only` otherwise). The operator
 *     route is `PUT /v1/admin/api/projects/:id/features`. That is the support
 *     lever, and it is the whole reason this is not `available: () => false`
 *     (which would force the flag OFF for every project — the opposite of
 *     what a hidden default means).
 *
 * A hidden flag is a DATED state, not a parking spot: hide it in the release
 * that makes it the default, delete it in the next one. The comment on the
 * entry names the release and the spec section that ends it.
 *
 * The same state also serves INTERNAL-ONLY surfaces: not offered in Settings,
 * on by the operator default or per project by a Kortix operator on request.
 * Their 403 says "contact Kortix" instead of naming a toggle the caller cannot
 * see (gate.ts). `config_volume`, `change_request_automerge` and
 * `change_request_lifecycle` are hidden today (the Config Volume Plan,
 * `.agents/skills/learnings/work/config-volume/README.md`), and `path_access`
 * (the Drive-style Access Plan, `.agents/skills/learnings/work/drive-access/README.md`);
 * the last one before them, `workspace_volume` (stateless sandboxes), graduated
 * on 2026-11-23.
 */
import { config } from '../config';
import { platinumUsRegion } from '../shared/platinum-region';
import type { FeatureFlagKey, FeatureFlagStability } from '@kortix/api-contract';

export type { FeatureFlagKey, FeatureFlagStability } from '@kortix/api-contract';

/**
 * How the flag is actually enforced server-side. This is a declaration the
 * tests read — it makes "the switch does nothing on the server" an explicit,
 * reviewed decision instead of silent drift.
 *
 *  • 'routes'     — HTTP surface rejects with 403 `feature_disabled` when off
 *                   (via `requireFeatureFlag`).
 *  • 'behavioral' — no dedicated routes; the flag changes what the platform
 *                   does (connector materialization, env injection, agent
 *                   list). Off ⇒ the behavior does not occur.
 *  • 'ui-only'    — the server deliberately does NOT enforce; the flag only
 *                   hides client surface. Requires `enforcementNote` naming
 *                   the decision. Use sparingly.
 */
export type FeatureFlagEnforcement = 'routes' | 'behavioral' | 'ui-only';

export interface FeatureFlagDef {
  key: FeatureFlagKey;
  /** Short human label (Title Case). */
  name: string;
  /** One sentence: what it does and what to expect. */
  description: string;
  stability: FeatureFlagStability;
  /**
   * Experimental: it can change or break. Settings marks the row and lists it
   * only under Show experimental (or while it is on). Every listed flag that is
   * off by default is experimental (Marko, 2026-12-04); a flag on by default
   * for every project is not.
   */
  wip?: boolean;
  /** Platform support gate (operator env). Hidden in UI when false. */
  available: () => boolean;
  /** Per-project default when the project hasn't made an explicit choice. */
  platformDefault: () => boolean;
  enforcement: FeatureFlagEnforcement;
  /** Mandatory for 'ui-only': why the server does not enforce. */
  enforcementNote?: string;
  /**
   * Not offered as a toggle: the catalog ({@link buildFeatureFlagCatalog})
   * lists it only while it is on, marked `operator_only`, and only a platform
   * operator can write it. Resolution is untouched — see "Hidden flags" in
   * this file's header.
   */
  catalogHidden?: true;
  /**
   * Removed from the product as a switch: the catalog never lists it and no
   * project can turn it on. `off`: it always resolves false (its code stays
   * dormant). `channels`: it resolves exactly as the `channels` flag (merged
   * into it); its own stored override is ignored.
   */
  withdrawn?: 'off' | 'channels';
  /**
   * IAM actions that exist only with this flag. The account permission catalog
   * (`GET /accounts/:id/iam/permissions`) leaves them out until a project of the
   * account has the flag on ({@link hiddenIamActions}).
   */
  iamActions?: readonly string[];
  /**
   * A flag that builds on another: it resolves on only while that flag
   * resolves on, whatever it stored itself ({@link resolveFeatureFlag}). The
   * write path refuses to turn it on while the other is off
   * (feature-flags/write.ts, 409 `feature_requires_flag`).
   */
  requires?: FeatureFlagKey;
}

/** What every flag carries with no feature code: the surfaces that read the resolved value generically. */
const GENERIC_SURFACES_NOTE =
  "The generic flag surfaces carry it: the project's experimental map, the Feature flags list while it is on, " +
  'KORTIX_FEATURE_FLAGS in new boxes, the kortix projects output and the copy into eval trial workspaces.';

/**
 * The registry. Order here is the order shown in Settings → Feature flags.
 *
 * Computers need no flag: a paired machine is an account on the project's
 * `computer` connector. The platform-wide `TUNNEL_ENABLED` env is the only gate.
 */
const FLAGS: readonly FeatureFlagDef[] = [
  // `desktop_toolbar` graduated (2026-12-07): in the desktop app the title bar
  // holds the sidebar toggle with Back and Forward, the sidebar foot holds the
  // workspace, Search and Help in one row, and Settings shows the same toolbar.
  // The web app never read it. A stored `experimental.desktop_toolbar` override
  // is inert; the API still sends `true` to older clients.
  // `marketplace` withdrawn (2026-11-20): the marketplace was removed (11
  // installs in the 90 days before). Its routes answer 410 (routes/retired.ts).
  // The API no longer lists, resolves or accepts the key. A stored
  // `experimental.marketplace` override is inert.
  // `connectors_api_discover` graduated (2026-10-24) with `connectors_v2`:
  // integrations.sh is part of the one Kortix catalog every project browses.
  // A stored override is inert.
  // `agentmail_email` graduated (2026-10-24): every project can connect an
  // email inbox. Turning it on never provisioned an inbox (only an explicit
  // connect does), so graduating creates nothing. A stored override is inert.
  // `llm_gateway` graduated (2026-10-20): the LLM gateway is the only model
  // path for every project. No flag, no native OpenCode provider mode, no
  // operator lever. A stored `experimental.llm_gateway` override is inert.
  // `meta_agent` removed (2026-11-02): My Kortix follows kortix.yaml
  // `builtin_agents.my_kortix` alone and is on when the key is not set
  // (projects/lib/my-kortix-agent.ts). The flag defaulted off until 2026-10-24,
  // so projects that saved Settings before then stored `false` and lost My
  // Kortix after it became the default. A stored `experimental.meta_agent`
  // override is inert; the API still sends `true` to older clients.
  // `apps` graduated (2026-10-14, spec §28): Apps is generally available —
  // every project can create and deploy Apps and there is no flag, no row and
  // no operator lever. A stored `experimental.apps` override is inert.
  // `monitors` (the per-project monitor box) was removed: an App with a
  // schedule or `type: app` trigger replaces it. A stored
  // `experimental.monitors` override is inert.
  // `warm_sessions` removed (2026-11-03): a session boots fast enough on its
  // own, and 66 % of the pre-created sessions were never used. Clients no
  // longer pre-create a session; POST /sessions/warm and /sessions/warm/claim
  // answer 410 (routes/retired.ts). A stored `experimental.warm_sessions`
  // override is inert; the API still sends `false` to older clients.
  {
    key: 'reminders',
    name: 'Loops',
    description:
      'Let agents and people schedule a Loop on a session — "in 24 hours, check whether the vendor replied", once or on repeat. Each fire re-prompts that session. Adds loops to the Triggers list, the session loop chip, and `kortix loop` in the CLI.',
    stability: 'beta',
    available: () => true,
    // On by default (2026-10-19): goals wake on a heartbeat reminder (kortix-goals).
    platformDefault: () => true,
    // Routes 403 `feature_disabled`; the scheduler also skips reminder rows of
    // a project with the flag off (trigger-execution-store claimDueScheduleSlots).
    enforcement: 'routes',
  },
  // `secrets_egress` graduated (2026-11-23): Network-Enforced Secrets is on for
  // every project. Any secret's exposure can be set to enforced: the sandbox
  // holds a handle and Kortix substitutes the value only on the approved hosts.
  // A new secret still defaults to the environment. On by default since
  // 2026-09-03; one prod project stored `false`. A stored
  // `experimental.secrets_egress` override is inert. The project detail still
  // sends the key as `true` for older SDKs, hosts and CLIs.
  // `pooled_provider_secrets` graduated (2026-11-12, Marko: "remove this as a
  // feature flag … 1 common across the board default"): every project has
  // named provider accounts with sharing, per-session key selection and named
  // ChatGPT/Claude sign-ins. A stored `experimental.pooled_provider_secrets`
  // override is inert. The project detail still sends the key as `true` for
  // older SDKs, hosts, CLIs and the terminal UI.
  // `pi_harness` graduated (2026-10-23): every new session runs pi; OpenCode is
  // sunset (kortixd has no OpenCode harness since 2026-10-30). No flag, no
  // operator lever, no manifest `runtime:` choice. A stored
  // `experimental.pi_harness` override is inert.
  // `genui` graduated (2026-10-24): generative UI is always on. Every session
  // lists the kortix-genui system skill; no flag, no kill switch. A stored
  // `experimental.genui` override is inert.
  {
    key: 'us_region',
    name: 'US sandboxes',
    description:
      "Run this workspace's sandboxes and Files in the United States instead of Europe. " +
      'It changes until the first session or file; after that, contact support to move them. ' +
      'The Kortix servers and database stay where they are.',
    stability: 'experimental',
    wip: true,
    // Two operator gates: Platinum must be the configured provider, and the
    // environment must name the region (KORTIX_PLATINUM_US_REGION), which is
    // also what says the Platinum org holds a grant for it. Unset ⇒ hidden.
    available: () => Boolean(config.PLATINUM_API_KEY) && platinumUsRegion() !== null,
    // Off unless the operator sets KORTIX_PLATINUM_US_REGION_DEFAULT (dev does).
    platformDefault: () => config.KORTIX_PLATINUM_US_REGION_DEFAULT === true,
    // The flag IS the workspace region (projects/workspace-region.ts): PATCH
    // /features with `us_region` goes through the region rules, so it is
    // refused once the workspace has a session or Files (409
    // workspace_region_locked) and under the EU data boundary (403), and it
    // writes `metadata.region` and this override together. Placement reads it
    // at drive creation and at provisioning (platform/services/sandbox-region.ts).
    enforcement: 'behavioral',
    enforcementNote:
      'BEHAVIORAL: new Files and new sandboxes of the workspace are created in KORTIX_PLATINUM_US_REGION while on. ' +
      'Once Files exist, every new box runs where they live, whatever the flag says (resolveSessionPlacement). ' +
      'WRITE: the toggle is refused with 409 workspace_region_locked after the first session or Files write, ' +
      'and with 403 data_boundary (feature sandbox_region) while the account keeps its data in the EU.',
  },
  {
    key: 'event_triggers',
    name: 'Composio event triggers',
    description:
      'Start an agent when something happens in a connected app: a new email, a pull request, a calendar event. ' +
      'Events come from Composio, and Kortix also checks your connected apps itself.',
    stability: 'beta',
    wip: true,
    // Always offered: on a deployment with no event source configured, the
    // triggers themselves say so (status `error` naming COMPOSIO_API_KEY).
    available: () => true,
    // Per-project opt-in on every environment (Marko, 2026-10-24: keep it behind the flag).
    platformDefault: () => false,
    enforcement: 'routes',
    enforcementNote:
      'ROUTES: GET /triggers/event-types, GET /triggers/event-apps, and POST|PATCH /triggers ' +
      'with `type: event` answer 403 `feature_disabled` when off (projects/routes/triggers.ts). ' +
      'BEHAVIORAL: a `type: event` trigger in kortix.yaml is not subscribed and reads status ' +
      '`error` (trigger-events/subscriptions.ts); turning the flag off releases every event ' +
      'subscription of the project and turning it on reconciles them (feature-flags/toggle-effects.ts); ' +
      'deliverEvents never fires for a project with the flag off (trigger-events/deliver.ts).',
  },
  // `notification_center` graduated (2026-11-06: "get rid of the feature flag,
  // they should be available by default"): every project writes inbox rows and
  // sends Web Push and mobile push to the people a session concerns, follows
  // sessions, and raises trigger, goal, reminder, share and permission alerts.
  // Email is opt-in per kind (@kortix/shared/notification-kinds). The
  // creator-only Expo push of a flag-off project is deleted. A stored
  // `experimental.notification_center` override is inert. The project detail
  // still sends the key as `true` for older SDKs, hosts, CLIs and mobile builds.
  // `volumes` and `drives` graduated (2026-11-02, Marko: "rm the feature flag
  // for volumes, make them default & always enabled"): every project has a
  // Drive wherever the platform stores one (Platinum configured,
  // drives/volumes.ts driveStorageAvailable). A stored `experimental.volumes`
  // or `experimental.drives` override is inert. The project detail still sends
  // both keys, equal to that availability, for older SDKs, hosts and CLIs.
  {
    key: 'goals',
    name: 'Goals',
    description:
      'Give an agent an objective and it owns the outcome until an independent check confirms it, for days or weeks: it plans, works, waits, chases people for what only they can give, and keeps its state in a Goals folder in the Drive. Needs Loops on (flag key `reminders`).',
    stability: 'beta',
    // Work in progress (Marko, 2026-11-01): Settings marks the row "Not
    // recommended yet" until Goals v1 is finished.
    wip: true,
    // A goal keeps its state in Files, and every drive is a Platinum volume.
    available: () => Boolean(config.PLATINUM_API_KEY),
    // Off by default; a project turns it on (Marko, 2026-10-28).
    platformDefault: () => false,
    enforcement: 'routes',
    enforcementNote:
      'Mixed, and every part is enforced on the server. ROUTES: every /v1/projects/:id/goals* route answers 403 ' +
      '`feature_disabled` when off (projects/routes/goals.ts). BEHAVIORAL: the goal admission gate ' +
      '(projects/goals/admission.ts, called from lib/trigger-fire.ts fireSessionReminder) refuses every heartbeat ' +
      'fire and every event wake of a goal while the flag is off: no turn runs, the goal is blocked `flag_off` and ' +
      'its heartbeat is switched off; a person resumes it after the flag is back on. A merged change request wakes ' +
      'no goal (projects/lib/goal-wake.ts). BOX: off, a session box has no kortix-goals skill and its CLI hides ' +
      '`kortix goals` (KORTIX_FEATURE_FLAGS → kortixd). The project_goals rows and the Goals folders in Files stay.',
  },
  // `artifacts` graduated (2026-11-06): every project has Artifacts wherever
  // the platform stores a Drive (an Artifact is a path in it). The routes
  // answer 403 `feature_disabled` only on a Kortix without a Drive
  // (projects/lib/artifact-access.ts). A stored `experimental.artifacts`
  // override is inert; the serializer sends the Drive availability for older
  // SDKs, hosts and CLIs.
  // `artifact_comments` removed (2026-11-06): comments, live presence, doc
  // co-editing and the activity feed left the product; their routes answer
  // 410 (routes/retired.ts). A stored `experimental.artifact_comments` override
  // is inert; the serializer sends `false` to older clients.
  {
    key: 'email_channel',
    name: 'Email channel',
    description:
      'Give the agent an email inbox on Resend: inbound mail starts and continues sessions, and the agent reads, replies and sends from the inbox. A Kortix inbox in one click, paid from credits at Resend\'s price, or your own Resend account.',
    stability: 'experimental',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'routes',
    enforcementNote:
      'ROUTES: …/channels/email/connect, /domains*, PATCH …/email/installation and an email `POST /connectors` answer 403 `feature_disabled`; ' +
      'GET …/email/installation answers null and …/email/mode `enabled: false`; the Resend webhook ignores the project\'s inboxes; ' +
      'channel materialize and sync drop the email connector; the catalog hides native:email.',
  },
  {
    key: 'phone_channel',
    name: 'Phone channel',
    description:
      'Give the agent a phone number on Telnyx: texts and calls to it start and continue sessions, and the agent texts, calls, presses keys, transfers and talks live from the number. Buy one through Kortix, or bring your own Telnyx API key. Off, the workspace keeps its numbers: texts and calls to them are ignored, and a number can still be removed.',
    stability: 'experimental',
    // Experimental (Marko, 2026-12-02): Settings marks the row "Not recommended
    // yet" until US texting (10DLC) and per-workspace carrier accounts land.
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'routes',
    enforcementNote:
      'ROUTES: …/channels/phone/* answer 403 `feature_disabled` except listing and removing a number; the Telnyx webhook ignores the ' +
      'project\'s numbers and rejects their incoming calls; the agent\'s phone actions answer 403; a call\'s audio stream is refused; ' +
      'channel materialize and sync drop the phone connector; the catalog hides native:phone.',
  },
  // `session_log` graduated (2026-10-22, P8.2): the session log is every session's
  // saved history and the v1 transcript mirror is no longer read. No flag and no
  // operator lever. A stored `experimental.session_log` override is inert.
  // `session_log_restore` graduated (2026-11-05): every box reads the session-log
  // manifest at boot and restores its native store when it is missing or behind
  // (kortixd harness/shared/session-log-boot.ts). The only off switch is the
  // deployment's SESSION_LOG_RESTORE_ENABLED (the restore answers 503). A stored
  // `experimental.session_log_restore` override is inert; the serializer keeps
  // sending `true` for older SDKs and hosts.
  // `connectors_v2` graduated (2026-10-24): the Kortix catalog (MCP apps,
  // integrations.sh, Composio), Telegram as a channel connector, the Kortix
  // app-event source (under `event_triggers`) and no seeded empty project
  // account are the only connectors path. A stored override is inert; the
  // serializer keeps sending `true` for older clients.
  {
    key: 'channels',
    name: 'Channels',
    description:
      "Slack-style channels and a chat with each of the workspace's agents, in one sidebar: Agents and Channels. Every message in a channel starts a thread. Replaces the session list; existing sessions move into #general.",
    stability: 'experimental',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'routes',
    enforcementNote:
      'The one switch for channels, DMs and agent chats (product owner, 2026-11-26). `chat` is withdrawn into it: `chat` resolves exactly as `channels`, ' +
      'so every `chat` gate below (spaces routes, chat threads, session filing, thread files, memory) follows this flag. A stored `experimental.chat` ' +
      'override no longer counts: a project that had `chat` on turns `channels` on. PATCH /features with `chat` or `project_channels` writes `channels` ' +
      '(released clients). Turning it on runs `chat`\'s toggle effects too: #general, and every session without a space filed into it ' +
      '(feature-flags/write.ts, toggle-effects.ts). API: GET /agent-directory and POST /agent-directory/:name/pause answer 403 feature_disabled ' +
      'while off (routes/agent-directory.ts); a paused agent starts no automatic trigger run only while on (lib/agent-directory.ts agentPauseReason). ' +
      'BOX: a person\'s thread in their chat with an agent gets `kortix.agent_chat` in runtime_context (lib/session-create.ts), and pi adds the ' +
      'reply note (harness/pi/agent-chat.ts). WEB: the chat sidebar shows Agents and Channels; /dm/:agent is the agent chat and is 404 while off. ' +
      'The flag adds no table of its own (project_space_activity belongs to channels); turning it off loses no data.',
  },
  {
    key: 'chat',
    // Withdrawn into `channels` (product owner, 2026-11-26): one switch. `chat` stays the code's name
    // for the channels and DMs and resolves exactly as `channels`. Its stored override no longer counts.
    withdrawn: 'channels',
    name: 'Slack-style Channels',
    description:
      "Use Slack-style channels and direct messages, where every message starts a thread. Switches the sidebar to the chat layout. Separate from Spaces, which groups sessions, files and tabs.",
    stability: 'experimental',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'routes',
    enforcementNote:
      'Off ⇒ every /projects/:id/spaces route and POST /projects/:id/chat/threads answer 403 feature_disabled (projects/routes/project-spaces.ts, projects/routes/chat-threads.ts); ' +
      'session create/list ignore space_id. On: the person\'s DM with My Kortix is their chat; each My Kortix thread in it gets the board of the other threads at turn start ' +
      '(projects/lib/chat-threads.ts). Turning it on creates #general and files every session without a space into it (feature-flags/toggle-effects.ts). ' +
      'THREAD FILES (memory/thread-files.ts): every session of a space thread (workers too) mounts the space\'s Files folder read-write ' +
      '(drives/service.ts sessionSpaceFolder; a private channel\'s as before). The conversation is never copied into files: ' +
      'each turn\'s system text names the thread\'s root session (read with `kortix sessions log <id>`), the thread folder ' +
      '(<space folder>/threads/<slug>-<id>/ with work/ and results/) and context.md. ' +
      'RESOLUTION: exactly `channels` (withdrawn); experimental.chat, experimental.project_channels and experimental.infinichat are inert. ' +
      'BOX: absent from KORTIX_FEATURE_FLAGS (projects/lib/feature-flag-env.ts), so kortixd withholds the kortix-channel-memory skill; a change reaches the next new box. ' +
      'WEB: a Chat row (/projects/:id/chat) and the spaces list replace New session and the session list; /projects/:id/chat renders FeatureGateScreen while off. ' +
      'PRIVATE CHANNELS (shared/space-access.ts) are enforced whatever this flag says, and created only with KORTIX_PRIVATE_CHANNELS_ENABLED. ' +
      'Revocation windows after a removal or a conversion: REST ≤ 10 s on another replica (access memo; busted at once on the serving one), ' +
      'proxy ≤ 10 s more (verdict cache; cleared on the serving replica), /events SSE, proxied SSE and proxied WebSockets ≤ 60 s (re-check; WebSockets of the serving replica at once). ' +
      'A channel created private reads as public on another replica for ≤ 10 s. ' +
      'Accepted limits: a private thread\'s git branch is readable like any branch, and agent config, skills, MCP tools and network egress are not private.',
  },
  {
    key: 'shared_drives',
    name: 'Shared drives',
    description:
      'Drives the whole team can use: an admin makes a Drive and adds agents to it. Every session of those agents mounts it, and everyone who may use one of them can open it. Off, every person has only My files.',
    stability: 'experimental',
    available: () => true,
    // On by default (Marko, 2026-11-05): teams share Drives out of the box; a project can still turn it off.
    platformDefault: () => true,
    enforcement: 'routes',
    enforcementNote:
      'PUT /v1/drives/:driveId/access answers 403 feature_disabled while off. Off, driveSubjectFor gives a person no agent reach (agentIds empty) and ' +
      'planSessionDrives mounts no folder granted to an agent: a session mounts only its person\'s own folder (and a private channel thread its channel folder). ' +
      'Grants made while on stay stored and count again when it is turned on; a change reaches running sessions at their next mount enforcement or boot. ' +
      'WEB: the Drive tree shows only My files while off (no Drives section, no All files, no Share).',
  },
  // `workspace_volume` graduated (2026-11-23): stateless sandboxes are the
  // default. Every new Platinum session keeps /workspace on its own volume
  // (platform/services/workspace-volume.ts), and a box stopped for
  // KORTIX_SANDBOX_IDLE_DELETE_MINUTES is replaced on the next open. The only
  // off switch is the deployment's KORTIX_WORKSPACE_VOLUMES=off. A stored
  // `experimental.workspace_volume` override is inert; the serializer sends
  // whether new sessions get a volume, for older SDKs, hosts and CLIs.
  {
    key: 'session_groups',
    // Product word "Spaces" since 2026-11-17; the key keeps its name (stored on projects).
    name: 'Spaces',
    description:
      'Group sessions into spaces, each with its own files and tabs. A new space is private to you; share it with people or with the whole workspace. Start a session in a space from its page or from the Space picker under the composer. Every session in a space knows what the space is for and mounts its Files folder.',
    stability: 'experimental',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'routes',
    enforcementNote:
      'ROUTES: every /projects/:id/session-groups route and PUT /projects/:id/sessions/:sid/group answer 403 ' +
      '`feature_disabled` while off (projects/routes/session-groups.ts). The session list ignores `group` while off, ' +
      "so the sidebar lists every session again. Turning it off deletes nothing: the groups and each session's " +
      '`group_id` stay and come back when it is turned on. WEB: no space sections, no Spaces page or picker, no New space and no Move to space. ' +
      'SESSIONS: session create ignores `group_id` while off. On, every session of a space (a child: its parent\'s) gets the "## This space" ' +
      'turn text (projects/lib/session-where.ts: name, description, mounted folder) and mounts /Spaces/<group_id> read-write at /drives/space (drives/service.ts sessionGroupFolder). SHARING: a group is private to its creator by default; sharing it (people or the whole project) shares every session in it and its folder (shared/session-group-access.ts).',
  },
  // `chrome` graduated (2026-11-24): Kortix in Chrome is on for every project
  // wherever the API serves /v1/chrome. The deployment's KORTIX_CHROME_ENABLED
  // is the only off switch (dev, staging and prod set it; self-host does not).
  // Each person still decides per browser: the extension, its Access mode and
  // Stop. A stored `experimental.chrome` override is inert. The box keeps
  // listing `chrome` in KORTIX_FEATURE_FLAGS where the API serves it
  // (projects/lib/feature-flag-env.ts): kortixd withholds the kortix-chrome
  // skill without it, and CLIs built before then hide `kortix chrome`.
  // The serializer sends `experimental.chrome` = KORTIX_CHROME_ENABLED.
  {
    key: 'agent_teams',
    name: 'Agent teams',
    description:
      'A lead session starts named teammates that share one task list: each teammate claims a task, works it in its own session and tells the lead when it is done. The lead and the person see every teammate and its tasks. Messages between sessions (`send_message`) work without this flag.',
    stability: 'experimental',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'routes',
    enforcementNote:
      'Off ⇒ a project has no team task list. ROUTES: GET/POST /projects/:id/sessions/:lead/tasks and ' +
      'PATCH/DELETE /projects/:id/sessions/:lead/tasks/:seq answer 403 `feature_disabled` (projects/routes/team-tasks.ts). ' +
      'BOX: absent from KORTIX_FEATURE_FLAGS (projects/lib/feature-flag-env.ts), so kortixd registers no task_* tool; ' +
      'a change reaches the next new box. Cross-session messages (`send_message`, `list_agents`, the peer-message ' +
      'routes) do not read this flag. The session list `team_lead` filter and the session row fields stay on: ' +
      'without teammates they return nothing new.',
  },
  {
    key: 'voice_call',
    name: 'Voice calls',
    description:
      'Call an agent from an empty message box, where the send button becomes a call button, or from its page (Customize → Agents), and talk it through. In a session, the call goes to that session\'s agent; on the workspace home, it starts a new session. The agent hears you, answers in a voice and sees a screen you share, and the conversation is the session\'s chat.',
    stability: 'experimental',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'behavioral',
    enforcementNote:
      'Off ⇒ nothing of the voice loads. BOX: absent from KORTIX_FEATURE_FLAGS (projects/lib/feature-flag-env.ts), so ' +
      'kortixd registers no voice extension and opens no voice port; a change reaches the next new box. WEB: no call ' +
      'button on the agent page, and an empty composer keeps its Send (packages/ui/src/session/voice/composer-call.ts: ' +
      'project home, the session boot shell and the session chat). The gateway\'s audio routes are inference like ' +
      'chat: billed per use, not gated here.',
  },
  {
    key: 'chat_input',
    // Withdrawn (product owner, 2026-11-25): not part of Channels. Always off, not listed; its code stays dormant.
    withdrawn: 'off',
    name: 'Channels-ChatInput',
    description:
      'One control under the composer for who answers and how: pick the agent, and every other setting stays on Auto, inherited from that agent. Open a row to override the model, thinking effort, secrets, provider keys or sandbox for this session, and reset it to Auto in one click.',
    stability: 'experimental',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'behavioral',
    enforcementNote:
      'WEB ONLY, presentation. The composer (packages/ui/src/session/composer/ComposerCard.tsx) reads the flag and, on, ' +
      'renders one chat-input control in place of the agent, model and effort pickers and the session-overrides gear. ' +
      'It writes through the same handlers, so every prompt carries the same agent/model/variant/scope fields either way. ' +
      'No route, box env, skill, CLI command or IAM action changes: the API enforces each override exactly as it does with the flag off.',
  },
  {
    key: 'chat_front',
    // Withdrawn (product owner, 2026-11-25): not part of Channels. Always off, not listed; its code stays dormant.
    withdrawn: 'off',
    name: 'Channels-Router',
    description:
      'With Slack-style Channels on, the agent you chat with in a thread is a router: it does quick work itself (an answer, a short text, a look at the thread files) and hands longer work to the channel\'s agents. It writes back like a person, in short messages. An agent saves its full result as a file in the thread, and the router links that file instead of retyping it. Show work under a message opens the work behind it. Needs My Kortix on in kortix.yaml.',
    stability: 'experimental',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'behavioral',
    enforcementNote:
      'Off ⇒ every thread runs as before. API: on together with `chat`, a top-level My Kortix session created in a space ' +
      '(no parent, no fork, no session caller) gets the reserved runtime_context key `kortix.front` and the server-managed ' +
      'metadata `kortix_front` (projects/lib/front-thread.ts); a request body cannot set either. Only such a front may start ' +
      'a My Kortix worker, an exception to META_AGENT_RECURSION; a worker of any other project agent is a normal hand-off. ' +
      'BOX: a front keeps its agent\'s own tools for quick work plus `agent`, `send_message` and `task_stop` (harness/pi/front.ts); ' +
      'each `agent` call starts or continues one named background worker as an agent of the thread\'s space (the API sends ' +
      '`space_agents`; a spawn outside it is 400 AGENT_NOT_IN_SPACE), else the project\'s agents from `/detail`. A worker writes ' +
      'its full result to the thread\'s results/<name>-<n>.md and reports the path; the front links it. KORTIX_PI_CLOUD_SUBAGENTS_MAX_DEPTH is 3 so a worker keeps its own ' +
      'subagents (projects/lib/feature-flag-env.ts). Each worker prompt ends with a "Context files" block (the thread ' +
      'folder, the thread\'s session id to read with `kortix sessions log`, context.md, the worker\'s work/<name>/ folder) from the prompt body\'s ' +
      '`thread_files`, which only the API sets (memory/thread-files.ts, with `chat`). WEB: a front thread\'s "Open full ' +
      'session" opens its worker.',
  },
  {
    key: 'spaces_proactive',
    // Withdrawn (product owner, 2026-11-25): not part of Channels. Always off, not listed; its code stays dormant.
    withdrawn: 'off',
    name: 'Channels-Proactive',
    description:
      'With Slack-style Channels on, a channel can watch itself: turn on Proactive in its details, and an agent reads what happens there (finished threads, questions left open, people who join) and writes in the chat only when it matters: a result worth sharing, a decision you need to make, or something overdue. It can also start a thread that does the work. Optional daily brief at 9:00.',
    stability: 'experimental',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'behavioral',
    enforcementNote:
      'Off ⇒ nothing is recorded and no watcher wakes. API: with `chat` and this flag on and a space\'s Proactive on ' +
      '(`project_space_watchers`, PUT /projects/:id/spaces/:spaceId/proactive), each finished turn of a top-level thread, ' +
      'an ask open over 2 h, and a person or agent joining write one row to `project_space_events` (projects/lib/space-watch/). ' +
      'The `space-watcher` job wakes the space\'s one watcher session (source `system:space-watcher`, private to the space\'s ' +
      'owner, not filed in the space) at most once per 10 min and 24 times a day, at once for an overdue ask. It mirrors the ' +
      'feed to events.md in the space folder. BOX: runtime_context `kortix.watcher` gives the watcher no tools ' +
      '(harness/pi/watcher.ts); its answer is one JSON decision that the API carries out at turn end through the space post ' +
      'path, in that space only, with the owner\'s rights. WEB: the Proactive and Daily brief rows in Space details.',
  },
  {
    key: 'program_agents',
    name: 'Program agents',
    description:
      'An agent that runs your code instead of a model. Give an agent `run: <command>` in kortix.yaml: each turn runs that command in the session\'s sandbox, with the agent\'s workspace, secrets and access. The message or trigger payload is the input, and what the command prints is the reply. Triggers, chat and Spaces start it like any other agent.',
    stability: 'experimental',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'behavioral',
    enforcementNote:
      'Off ⇒ a turn of an agent with `run` fails with "Program agents are off for this workspace" and runs nothing: no model call, no command. ' +
      'BOX: the API lists the flag in KORTIX_FEATURE_FLAGS (projects/lib/feature-flag-env.ts); pi reads the compiled agent `run` and, only with the flag, ' +
      'runs it per turn in place of the model step (harness/pi/program.ts). WEB: the agent page shows the command in place of the model.',
  },
  {
    key: 'evals',
    name: 'Evals',
    description:
      'Run your agents on a list of tasks and score the results. A task is an instruction, a sandbox and a test script that writes a score (the Harbor task format). Declare a set of tasks under `evals:` in kortix.yaml, run it against any agent and model, and compare runs to see whether a change made the agent better or worse.',
    stability: 'experimental',
    wip: true,
    // A job keeps its results in Files, and every drive is a Platinum volume.
    available: () => Boolean(config.PLATINUM_API_KEY),
    platformDefault: () => false,
    enforcement: 'routes',
    enforcementNote:
      'ROUTES: every /v1/workspaces/:id/evals* route answers 403 `feature_disabled` when off (projects/routes/evals.ts). ' +
      'The `eval-runner` worker job (worker/jobs/eval-runner.ts) starts no trial of a project whose flag is off: its queued trials ' +
      'wait, and its running trials finish. BOX: off, a session box has no kortix-evals skill and its CLI hides `kortix evals` ' +
      '(KORTIX_FEATURE_FLAGS → kortixd). The `evals:` section of kortix.yaml stays valid either way. The eval_jobs and eval_trials ' +
      'rows and the Evals folder in Files stay.',
  },
  {
    key: 'desktop_tabs',
    name: 'Desktop tabs',
    description:
      'The desktop app shows browser-style tabs in the title bar: each session, artifact and page opens in its own tab, and ⌘T, ⌘W and ⌘1–9 work like a browser. The web app is unchanged.',
    stability: 'beta',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'ui-only',
    enforcementNote:
      'UI-ONLY: tabs are window chrome in the desktop app (apps/web/src/features/desktop-tabs). They own no data and no route, so the server has nothing to refuse. ' +
      'Off, the desktop title bar is the one it was before, and the tabs saved in the window\'s local storage stay until the flag is on again.',
  },
  {
    key: 'review_swipe',
    name: 'Review cards',
    description:
      "The Review page's Needs you opens as a swipe deck: one item per card. Swipe right to approve or merge, left to send it back to the agent with what should change.",
    stability: 'experimental',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'ui-only',
    enforcementNote:
      'UI-ONLY: the deck is another view of the same review items (packages/ui/src/workspace/review/review-swipe-deck.tsx, ' +
      'apps/mobile/components/review/ReviewSwipeDeck.tsx). Every verdict goes through the routes the list already uses, ' +
      'so the server has nothing to refuse. Off, Needs you is the list.',
  },
  // `calendar` withdrawn (2026-12-04, Marko): the shared calendar was removed.
  // Its routes answer 410 (routes/retired.ts); the `mention` notification kind,
  // its only writer gone, is retired with it (notifications/inbox-read.ts). The
  // API no longer lists, resolves or accepts the key. A stored
  // `experimental.calendar` override is inert. The calendar_items,
  // calendar_item_people and calendar_comments tables are dropped one release
  // later, once no live API reads them.
  {
    key: 'platinum_cache',
    name: 'Workspace cache',
    description:
      'New sessions start with /workspace restored from this project\'s saved workspace cache on Platinum: a prepared checkout with its node_modules and pnpm store, in about a second instead of minutes of setup. A project admin saves a prepared session as the cache. Off, every session starts with an empty /workspace.',
    stability: 'experimental',
    wip: true,
    // The cache is a Platinum volume feature: no Platinum, no cache.
    available: () => Boolean(config.PLATINUM_API_KEY),
    platformDefault: () => false,
    enforcement: 'behavioral',
    enforcementNote:
      'Decided once, at POST /sessions (projects/lib/session-create.ts): with the flag on, the session\'s kws-<session_id> volume is restored from ' +
      'the Platinum cache namespace `proj:<project_id>:ws` (newest key starting `ws-`) instead of created empty, and the session record keeps ' +
      '`workspace_volume.cache`. A failed restore falls back to an empty volume, so the flag can never fail a session. BOX: a recorded cache gives ' +
      'the box KORTIX_WORKSPACE_CACHE and npm_config_store_dir=/workspace/.pnpm-store (platform/services/workspace-volume.ts). API: ' +
      'POST and GET /v1/projects/:id/workspace-cache (project admins) answer 403 feature_disabled while it is off. Turning it off changes the next ' +
      'new session only; saved entries stay in Platinum until their idle TTL.',
  },
  {
    key: 'sidebar_rail',
    name: 'Sidebar rail',
    description:
      'On desktop, a fixed icon rail sits beside the sidebar: Home, Search and More at the top, Help, Customize and the panel toggle at the bottom. More lists every other page, and a pin on a row puts that page on the rail. With the panel collapsed, hovering Home, Spaces or Customize shows the panel on that list.',
    stability: 'experimental',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'ui-only',
    enforcementNote:
      'UI-ONLY: the web project sidebar (packages/ui/src/workspace/sidebar/project-sidebar.tsx) mounts ProjectRail on desktop while this is on. ' +
      'Off, the sidebar is unchanged. Mobile never shows the rail. No route reads it. BOX: listed in KORTIX_FEATURE_FLAGS like every enabled flag; nothing in the box reads it.',
  },
  {
    key: 'kortix_bot',
    name: 'Agents',
    description:
      'Agents: an agent in the sidebar is one you chat with. Each person has their own one-to-one chat with each agent. The agent does the work in ' +
      'background tasks, lists what waits on you under Needs you, and keeps its files in its own Drive folder. ' +
      'Not ready yet: it still needs testing across different use cases before it is turned on for a workspace.',
    stability: 'experimental',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'routes',
    enforcementNote:
      'API: every /bots, /bot-runs, /bot-tasks and /needs-you route answers 403 feature_disabled while off. A Bot is a primary agent in kortix.yaml; ' +
      'tables agent_profiles, agent_chats, agent_chat_runs (migration 20261210094330822_agent_bots.sql) hold its owner, switches, per-person chat and runs; ' +
      'agent_chat_tasks (migration 20261211173254000_agent_chat_tasks.sql) holds the tasks a person sees, opens and closes; ' +
      'agent_chat_messages (migration 20261211173255000_agent_chat_messages.sql) holds the stored DM of each chat. ' +
      'Turning it off hides the Bots surfaces and the /Agents/<slug> Drive mount; a stored per-Bot capability list stays enforced. No data is lost.',
  },
  {
    key: 'agent_rail',
    name: 'Agent rail',
    description:
      'On desktop, the rail lists the project and its primary agents (My Kortix first). An agent opens its own sidebar: New session, a Customize fold with its pages, and its sessions. The project opens the shared pages (Review, All sessions, Drive, Apps, Goals) and every Customize page.',
    stability: 'experimental',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'ui-only',
    enforcementNote:
      'UI-ONLY: the web project sidebar (packages/ui/src/workspace/sidebar/project-sidebar.tsx) mounts AgentRail and the place panels on desktop while this is on. ' +
      'Off, the sidebar is unchanged. Mobile never shows the rail. No route reads it. BOX: listed in KORTIX_FEATURE_FLAGS like every enabled flag; nothing in the box reads it.',
  },
  {
    key: 'config_volume',
    name: 'Config volume',
    description:
      "This workspace's config (kortix.yaml, agents/, skills/) lives on one versioned Platinum volume instead of in git. Kortix turns it on, one workspace at a time.",
    stability: 'experimental',
    // A config volume is a Platinum block volume: a deployment without Platinum
    // cannot have one. KORTIX_CONFIG_VOLUMES=off is the kill switch: unavailable,
    // so it resolves off for every project whatever it stored.
    available: () => Boolean(config.PLATINUM_API_KEY) && configVolumesSwitch() !== 'off',
    // Off unless the operator sets KORTIX_CONFIG_VOLUMES=on. A project's own
    // choice still wins: `false` keeps that one project off.
    platformDefault: () => configVolumesSwitch() === 'on',
    // Internal-only, never a Settings toggle. A Kortix operator sets one
    // project's choice (PUT /v1/admin/api/projects/:id/features). Hidden for the
    // length of the Config Volume Plan (.agents/skills/learnings/work/config-volume/README.md).
    // The plan's rollout (P8) makes it the default; its last phase (P9) deletes
    // the git path and this flag.
    catalogHidden: true,
    enforcement: 'behavioral',
    enforcementNote:
      'BEHAVIORAL: on, with a config volume head, the workspace\'s config reads come from its config volume ' +
      '(`configSourceFor`, projects/config-source/index.ts). A session created then records the volume version its ' +
      'agent roster was read at (`project_sessions.metadata.config_version`); only the create compile reads it. ' +
      'Restart, open and reload compile at the session\'s `base_ref`: the current head, or git when the flag is off. ' +
      'A workspace served from its volume refuses every config write to its default branch (409 ' +
      '`served_from_config_volume`: the commit writer, change-request merges), and the git proxy refuses a push that ' +
      'changes a config path on any branch (`served_from_config_volume`, naming `kortix config push`). Config writes ' +
      'land on the volume, and the git export writes each version to the repository as one commit ' +
      '(projects/config-git-export). Turning the flag on makes the export due at once; turning it off first waits, ' +
      'at most 45 s and while the flag is still on, for the export to hold every version, and then reads return to ' +
      'git. ' + GENERIC_SURFACES_NOTE + ' KORTIX_CONFIG_VOLUMES=on makes it the default ' +
      'for every project without its own choice, KORTIX_CONFIG_VOLUMES=off is the kill switch (the flag resolves off ' +
      'for every project, whatever is stored), unset leaves it to each project (default off). With the switch off, ' +
      'a read at a config volume version id still reaches Platinum, because git cannot serve that version.',
  },
  {
    key: 'change_request_automerge',
    name: 'Change request auto-merge',
    description:
      "A change request from an agent that holds the permission `project.config.automerge` merges by itself instead of waiting for a review. Kortix turns it on, one workspace at a time.",
    stability: 'experimental',
    available: () => true,
    // Off everywhere: no environment switch. A project's own choice turns it on.
    platformDefault: () => false,
    // Internal-only, never a Settings toggle. A Kortix operator sets one
    // project's choice (PUT /v1/admin/api/projects/:id/features). Hidden for the
    // length of the Config Volume Plan (.agents/skills/learnings/work/config-volume/README.md).
    // It graduates when the rollout of auto-merge ends (P1.10); after that the
    // permission alone decides.
    catalogHidden: true,
    enforcement: 'behavioral',
    enforcementNote:
      'BEHAVIORAL. ' + GENERIC_SURFACES_NOTE + ' On: a change request an agent session opens merges by itself, at ' +
      'create and after each push through the Git proxy, when the agent holds project.config.automerge ' +
      '(projects/change-request-automerge.ts), and giving an agent that action needs a caller who holds it ' +
      '(agent config save and change request merge). Off: none of this runs and responses carry no auto_merge field. ' +
      'The same flag gates auto-merge on the config volume (plan task P4.4) until it graduates.',
  },
  {
    key: 'change_request_lifecycle',
    name: 'Change request lifecycle',
    description:
      'Kortix refuses a change request from an agent when its kortix.yaml does not validate or its branch conflicts with the base branch. An agent session keeps one open change request: opening it again updates it, and Kortix closes it after 7 days without activity. Kortix turns it on, one workspace at a time.',
    stability: 'experimental',
    available: () => true,
    // Off everywhere: no environment switch. A project's own choice turns it on.
    platformDefault: () => false,
    // Internal-only, never a Settings toggle. A Kortix operator sets one
    // project's choice (PUT /v1/admin/api/projects/:id/features). Hidden for the
    // length of the Config Volume Plan (.agents/skills/learnings/work/config-volume/README.md).
    // The change request rules for agent sessions: a request an agent can fix
    // itself is refused at create (plan task P1.4); a session keeps one open
    // request, and a request a session opened itself closes after 7 days
    // without activity (plan task P1.5). It graduates when the rollout of
    // auto-merge ends (P1.10); after that the rules apply to every workspace.
    catalogHidden: true,
    enforcement: 'behavioral',
    enforcementNote:
      'BEHAVIORAL. ' + GENERIC_SURFACES_NOTE + ' On: a change request an agent session opens from its own branch is ' +
      'refused before any row is written when its head conflicts with the base branch (409 MERGE_CONFLICT, ' +
      '`conflicts`) or its kortix.yaml does not validate (422 MANIFEST_INVALID, `issues`) ' +
      '(projects/change-request-lifecycle.ts). A check that cannot run lets the request through. The same ' +
      'session opening again while a request it opened itself from that branch into that base is open updates ' +
      'that request (200, `updated: true`) instead of writing a second one. The worker job change-request-expiry ' +
      'closes an open request a session opened itself (metadata `opened_by_session`) after 7 days without ' +
      'activity (an update in place, an edit, a request for changes, a reopen or an auto-merge hold; a read is ' +
      'not one) unless an auto-merge run holds its lease, with the audit reason `expired` and a notice to the ' +
      'session when the request\'s creator may prompt it now, as for a merge notice ' +
      '(projects/change-request-expiry.ts). A person\'s create never changes, and a person\'s request ' +
      'never expires, also one that names a session. Off: none of this runs.',
  },
  {
    key: 'path_access',
    name: 'Drive-style access',
    description:
      "People, teams and agents get read, write or manage on single files and folders of this workspace's config and Files, as in Google Drive. Needs Config volume. Kortix turns it on, one workspace at a time.",
    stability: 'experimental',
    // KORTIX_PATH_ACCESS=off is the kill switch: unavailable, so it resolves
    // off for every project whatever it stored.
    available: () => pathAccessSwitch() !== 'off',
    // Off unless the operator sets KORTIX_PATH_ACCESS=on. A project's own
    // choice still wins: `false` keeps that one project off.
    // The switch `on` runs no split (agents into `agents/<name>.yaml`, projects/agent-split.ts):
    // split a workspace first (the operator PUT) before the switch makes it the default, and the
    // fold (A8.5) must run the split for every workspace first.
    platformDefault: () => pathAccessSwitch() === 'on',
    // The access rules apply to the config volume: on only while `config_volume` is on.
    requires: 'config_volume',
    // Internal-only, never a Settings toggle. A Kortix operator sets one
    // project's choice (PUT /v1/admin/api/projects/:id/features). Hidden for the
    // length of the Drive-style Access Plan (.agents/skills/learnings/work/drive-access/README.md).
    // Its last task (A8.5) folds it into `config_volume`.
    catalogHidden: true,
    enforcement: 'behavioral',
    enforcementNote:
      'BEHAVIORAL: the Drive-style Access Plan adds the flag (task A0.3) before the access rules it switches. ' +
      'It resolves on only while `config_volume` resolves on (`requires`); the operator route refuses to turn it on ' +
      'while `config_volume` is off (409 `feature_requires_flag`). A write that turns it on first moves every agent ' +
      'into its own file `agents/<name>.yaml`, prompt inline, in one config volume version (projects/agent-split.ts; ' +
      'a refusal answers `agent_split_*` and nothing is written). While on, an agent the API creates gets its own ' +
      'file, a prompt edit writes the prompt inline, and a removed agent takes its file with it ' +
      '(projects/agent-files.ts). Off moves nothing back. The switch KORTIX_PATH_ACCESS=on runs no split: a workspace ' +
      'must be split (the operator PUT) before the switch makes the flag its default, and the fold (A8.5) must run the ' +
      'split for every workspace first. ' + GENERIC_SURFACES_NOTE +
      ' KORTIX_PATH_ACCESS=on makes it the default for every project without its own choice, KORTIX_PATH_ACCESS=off ' +
      'is the kill switch (the flag resolves off for every project, whatever is stored), unset leaves it to each ' +
      'project (default off).',
  },
  {
    key: 'agent_vault',
    name: 'Kortix Vault',
    description:
      'A password manager for agents, like 1Password: each agent keeps its own vault of logins, passwords, two-factor keys, recovery codes and secure notes, encrypted in Kortix, and signs in to sites with them.',
    stability: 'experimental',
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'routes',
    enforcementNote:
      'ROUTES: the connector catalog hides kortix:kortix_vault from listings, search and detail, and its install answers 404 ' +
      '(connectors/routes/catalogues.ts hiddenKortixApps). SERVER: every tools/call to agent.mcp.kortix.com/vault answers a tool error ' +
      'naming the flag while it is off, so an account added by URL or kortix.yaml cannot read an item (connectors/kortix-agent/server.ts); stored ' +
      'items stay encrypted and come back when it is on. BOX: kortixd withholds the kortix-vault skill.',
  },
  {
    key: 'agent_payments',
    name: 'Kortix Agentic Payments',
    description:
      'Payment cards for agents: a person gives an agent a card with a note on what it may buy, like sending it to a coworker, and the agent pays checkouts with it. Work in progress: the card is stored whole, CVC included, and the agent sees it when it pays.',
    stability: 'experimental',
    // Work in progress (Marko, 2026-12-03): v1 is the card as a person would send
    // it to a coworker, with a note; Kortix enforces no limit. Issuer cards per
    // payment (Ramp, Mercury, Stripe Issuing) and x402 are the build-out
    // (.agents/skills/learnings/work/agentic-payments/README.md).
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'routes',
    enforcementNote:
      'ROUTES: the connector catalog hides kortix:kortix_payments from listings, search and detail, and its install answers 404 ' +
      '(connectors/routes/catalogues.ts hiddenKortixApps). SERVER: every tools/call to agent.mcp.kortix.com/payments answers a tool error ' +
      'naming the flag while it is off, so no card is read (connectors/kortix-agent/server.ts); stored cards stay ' +
      'encrypted and come back when it is on. BOX: kortixd withholds the kortix-payments skill.',
  },
  {
    key: 'platinum_browser',
    name: 'Agent browser',
    description:
      'Agents browse in the Agent browser, which you can watch live and take over, and can use your saved website accounts without seeing passwords.',
    stability: 'experimental',
    // Work in progress. One switch since 2026-12-05: it replaced `browser_accounts` (the Browser connector) and
    // `session_browser` (a session's own browser), and a workspace that had either one on has it on (RENAMED_FROM).
    wip: true,
    // A Platinum browser runs in the sandbox org.
    available: () => Boolean(config.PLATINUM_API_URL && config.PLATINUM_API_KEY),
    platformDefault: () => false,
    enforcement: 'routes',
    enforcementNote:
      'ROUTES: every /v1/projects/:id/browser-accounts route, the session browser person routes (sessions/:sid/browser, ' +
      'browser-defaults) answer 403 feature_disabled; the connector catalog hides kortix:kortix_browser ' +
      '(connectors/routes/catalogues.ts hiddenKortixApps); session-browser/launch answers {kind:"local"}, so a box booted ' +
      'with it on falls back to the in-sandbox Chromium. SERVER: every tools/call to agent.mcp.kortix.com/browser answers a ' +
      'tool error naming the flag while it is off, so no browser opens (connectors/kortix-agent/server.ts); saved profiles ' +
      'stay in Platinum and come back when it is on. BOX: a box boots with AGENT_BROWSER_PROVIDER=kortix only while it is on ' +
      '(projects/lib/feature-flag-env.ts); off, agent-browser starts the image’s Chromium. kortixd withholds the ' +
      'kortix-browser-accounts skill. Boot-only: a change reaches the next new box. Turning it on adds the Browser connector ' +
      '(projects/routes/project-settings.ts).',
  },
  {
    key: 'library',
    name: 'Library',
    description: 'One Library page for everything agents make: the Apps they deploy and the docs, slides, sheets and pages they publish share one grid, one search and one set of folders, with a tab per kind and Create for slides and sheets. Off, Apps and Artifacts are two pages with their own sidebar rows. Work in progress.',
    stability: 'experimental',
    // Work in progress (2026-12-05): Apps and artifacts merged into one Library at /apps
    // (#13600). Off, the web app keeps Apps and Artifacts as two pages until the merged
    // view and its new artifact kinds (slides, sheets) are ready.
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'ui-only',
    enforcementNote:
      'UI-ONLY: on, the web sidebar shows one Library row and /apps lists Apps and artifacts together, by kind and in folders; ' +
      '/artifacts redirects there. Off, the sidebar shows an Apps row and an Artifacts row, /apps lists Apps only and /artifacts ' +
      'lists artifacts with their folders. No route reads it. BOX: listed in KORTIX_FEATURE_FLAGS like every enabled flag; nothing in the box reads it.',
  },
  {
    key: 'untrusted_sessions',
    name: 'Untrusted sessions',
    description:
      'A session that read a message from someone outside the workspace (an email, a Telegram or Discord message, a chat user with no Kortix identity) asks a person before every write and cannot reach secrets, keys, members or billing. The message may be written to hijack the agent. Off: sessions are still marked, and nothing is held.',
    stability: 'beta',
    // Off by default, so experimental (Marko, 2026-12-04).
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'behavioral',
    enforcementNote:
      'BEHAVIORAL: channel delivery always marks the session untrusted (shared/session-trust.ts). While the flag is off the agent rule gate ' +
      '(middleware/agent-operation-gate.ts) and the connector gateway (connectors/db-deps-gateway.ts sessionTrust) read every session as a principal, ' +
      'so nothing is held or refused for it; on, the untrusted rules apply (iam/kortix-rules.ts untrustedDecision, gateway writes ask).',
  },
  {
    key: 'artifact_feature_flag',
    name: 'Artifact editors',
    description:
      'Docs, sheets and slides open as editors: a doc as a page with tabs and a toolbar, an Excel or CSV file as a spreadsheet with formulas and formatting, each with a chat beside it. Create and the sidebar make a blank doc or sheet, or ask an agent for slides. Off, docs and sheets open read-only and Create makes none of them. Work in progress.',
    stability: 'experimental',
    // Work in progress (2026-12-08): the doc page editor (#14056) and the sheet editor ship dark
    // until they are tested further; slides join this flag when they are built.
    wip: true,
    available: () => true,
    platformDefault: () => false,
    enforcement: 'behavioral',
    enforcementNote:
      'BEHAVIORAL: off, PATCH …/artifacts/:id refuses a new editor in edit_user_ids (403 feature_disabled) and a share to edit grants no write ' +
      '(artifacts/service.ts sharedToEdit reads Viewer.editShares). UI: on, the web app opens a doc artifact in the page editor and an .xlsx/.csv/.tsv artifact in the sheet editor, ' +
      'and the library Create menu and the sidebar + make a doc or a sheet and offer Slides (a new agent session). Off, a doc opens as its rendered page ' +
      'and a sheet in the read-only file preview, Create offers none of the three, and the sidebar + is hidden. The publish and save routes stay open: an agent ' +
      'still publishes and edits docs and sheets. BOX: listed in KORTIX_FEATURE_FLAGS like every enabled flag; nothing in the box reads it.',
  },
  {
    key: 'canvas',
    name: 'Canvas',
    description:
      'A canvas artifact: live HTML artboards beside stickies, text, shapes, sections, arrows, pen and tasks on an infinite canvas. People edit it in the app (double-click a board to edit its page in place); agents build and change it with `kortix canvas` and claim its tasks. Work in progress.',
    stability: 'experimental',
    // Work in progress (2026-12-11): the canvas ships dark until it is tested further.
    wip: true,
    // A canvas is files in the project's Drive: every drive is a Platinum volume.
    available: () => Boolean(config.PLATINUM_API_KEY),
    platformDefault: () => false,
    enforcement: 'routes',
    enforcementNote:
      'ROUTES: GET and POST /v1/workspaces/:id/artifacts/:artifactId/canvas answer 403 `feature_disabled` when off (projects/routes/artifacts.ts). ' +
      'BEHAVIORAL: off, publishing, sharing or saving an artifact whose entry is canvas.json answers 403 `feature_disabled`, and GET …/artifacts/types ' +
      'lists no canvas type (artifacts/service.ts, routes/artifacts.ts). A canvas made while the flag was on stays a listed artifact and its served page still opens read-only. ' +
      'BOX: off, a session box has no kortix-canvas skill and its CLI hides `kortix canvas` (KORTIX_FEATURE_FLAGS → kortixd). ' +
      'UI: off, the web app offers no Canvas in Create, no Canvas tab, and opens a canvas as its read-only page instead of the editor; mobile shows no Canvas filter.',
  },
];

const FLAG_BY_KEY: Record<FeatureFlagKey, FeatureFlagDef> = Object.fromEntries(
  FLAGS.map((f) => [f.key, f]),
) as Record<FeatureFlagKey, FeatureFlagDef>;

/** Registry order, for tests and iteration. Same members as the contract's
 *  FEATURE_FLAG_KEYS — unit-feature-flags.test.ts pins the equality. */
export const REGISTERED_FEATURE_FLAGS: readonly FeatureFlagDef[] = FLAGS;

export function isFeatureFlagKey(value: unknown): value is FeatureFlagKey {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(FLAG_BY_KEY, value);
}

export function featureFlagDef(key: FeatureFlagKey): FeatureFlagDef {
  return FLAG_BY_KEY[key];
}

/** Read the per-project explicit override map from a project's metadata. */
function overridesOf(metadata: unknown): Record<string, unknown> {
  const meta = (metadata as Record<string, unknown> | null | undefined) ?? {};
  const exp = meta.experimental;
  return exp && typeof exp === 'object' ? (exp as Record<string, unknown>) : {};
}

/**
 * A flag's earlier keys: a workspace that set one keeps its choice, and a write of the flag clears them
 * (./write.ts). `agent_vault` was `agent_authenticator` until 2026-12-02. `platinum_browser` merged
 * `browser_accounts` and `session_browser` on 2026-12-05: either one on turns it on.
 */
export const RENAMED_FROM: Partial<Record<FeatureFlagKey, readonly string[]>> = {
  agent_vault: ['agent_authenticator'],
  platinum_browser: ['browser_accounts', 'session_browser'],
};

/**
 * The project's own stored choice for `key`, or undefined when it stored
 * none; a value that is not a boolean counts as none. With no choice under
 * `key`, the choices under its earlier keys ({@link RENAMED_FROM}) count: on
 * when any of them is on. Unlike {@link resolveFeatureFlag} it ignores
 * availability and the kill switch: a guard that must hold while the flag is
 * switched off reads this.
 */
export function explicitOverride(metadata: unknown, key: FeatureFlagKey): boolean | undefined {
  const overrides = overridesOf(metadata);
  if (typeof overrides[key] === 'boolean') return overrides[key] as boolean;
  const earlier = (RENAMED_FROM[key] ?? []).map((old) => overrides[old]).filter((value): value is boolean => typeof value === 'boolean');
  return earlier.length === 0 ? undefined : earlier.some(Boolean);
}

/**
 * Effective enablement for one flag: the project's explicit choice over the
 * operator default, AND-gated by platform availability. An unavailable flag
 * is never enabled regardless of what a project chose.
 */
export function resolveFeatureFlag(metadata: unknown, key: FeatureFlagKey): boolean {
  const def = FLAG_BY_KEY[key];
  if (!def || !def.available()) return false;
  if (def.withdrawn === 'off') return false;
  // Withdrawn into `channels`: exactly its value. The flag's own stored override no longer counts.
  if (def.withdrawn === 'channels') return resolveFeatureFlag(metadata, 'channels');
  if (def.requires && !resolveFeatureFlag(metadata, def.requires)) return false;
  return explicitOverride(metadata, key) ?? def.platformDefault();
}

/**
 * The IAM actions of every flag that is off in all of `projectMetadatas` (an
 * account's projects): a permission catalog leaves them out.
 */
export function hiddenIamActions(projectMetadatas: readonly unknown[]): Set<string> {
  const hidden = new Set<string>();
  for (const flag of FLAGS) {
    if (!flag.iamActions || projectMetadatas.some((metadata) => resolveFeatureFlag(metadata, flag.key))) continue;
    for (const action of flag.iamActions) hidden.add(action);
  }
  return hidden;
}

/** Effective enablement for every flag, keyed by flag id. */
export function resolveFeatureFlags(metadata: unknown): Record<FeatureFlagKey, boolean> {
  return Object.fromEntries(
    FLAGS.map((f) => [f.key, resolveFeatureFlag(metadata, f.key)]),
  ) as Record<FeatureFlagKey, boolean>;
}

/** Serialized catalog entry for the client (drives Settings → Feature flags). */
export interface FeatureFlagView {
  key: FeatureFlagKey;
  name: string;
  description: string;
  stability: FeatureFlagStability;
  /** Platform supports it (operator env). When false the UI hides the toggle. */
  available: boolean;
  /** Effective per-project state (the switch position). */
  enabled: boolean;
  /** True when this project set an explicit choice (vs inheriting the default). */
  overridden: boolean;
  /** What the flag resolves to without this project's choice: the state a reset returns it to. */
  default_enabled: boolean;
  /** A `catalogHidden` flag: listed only while on, writable only by a platform operator. */
  operator_only: boolean;
  /** Work in progress: not recommended yet. */
  wip: boolean;
  /** Always `project`: no flag is set for a whole organization. Kept for the wire contract. */
  scope: 'project' | 'organization';
}

/**
 * Build the per-project catalog the clients render. Self-contained so the UI
 * never hard-codes the flag list — add to FLAGS and it appears.
 *
 * A `catalogHidden` entry appears only while it is on for this project, with
 * `operator_only: true`, so the clients show it read-only (see "Hidden
 * flags" in this file's header).
 */
export function buildFeatureFlagCatalog(metadata: unknown): FeatureFlagView[] {
  return FLAGS.flatMap((f) => {
    // A withdrawn flag is no switch: never listed.
    if (f.withdrawn) return [];
    const enabled = resolveFeatureFlag(metadata, f.key);
    if (f.catalogHidden && !enabled) return [];
    return [{
      key: f.key,
      name: f.name,
      description: f.description,
      stability: f.stability,
      available: f.available(),
      enabled,
      overridden: explicitOverride(metadata, f.key) !== undefined,
      default_enabled: resolveFeatureFlag(null, f.key),
      operator_only: isOperatorOnlyFeatureFlag(f.key),
      wip: f.wip === true,
      scope: 'project' as const,
    }];
  });
}

/**
 * KORTIX_CONFIG_VOLUMES: `on` (or 1/true/yes) makes `config_volume` the
 * default for a project without its own choice; `off` (or 0/false/no) is the
 * kill switch: the flag resolves off for every project; unset or anything else
 * leaves it to each project (default off). With `off`, a read at a config
 * volume version id (`vc_…`, a session or release pinned to one) still reaches
 * Platinum, because git cannot serve that version (`configSourceFor`).
 */
export function configVolumesSwitch(): 'on' | 'off' | null {
  const value = (config.KORTIX_CONFIG_VOLUMES ?? '').trim().toLowerCase();
  if (/^(1|on|true|yes)$/.test(value)) return 'on';
  if (/^(0|off|false|no)$/.test(value)) return 'off';
  return null;
}

/**
 * KORTIX_PATH_ACCESS: `on` (or 1/true/yes) makes `path_access` the default for
 * a project without its own choice; `off` (or 0/false/no) is the kill switch:
 * the flag resolves off for every project; unset or anything else leaves it to
 * each project (default off). In every case it resolves on only while
 * `config_volume` does.
 */
export function pathAccessSwitch(): 'on' | 'off' | null {
  const value = (config.KORTIX_PATH_ACCESS ?? '').trim().toLowerCase();
  if (/^(1|on|true|yes)$/.test(value)) return 'on';
  if (/^(0|off|false|no)$/.test(value)) return 'off';
  return null;
}

/** The flag `key` builds on ({@link FeatureFlagDef.requires}), or null. */
export function requiredFeatureFlag(key: FeatureFlagKey): FeatureFlagKey | null {
  return FLAG_BY_KEY[key]?.requires ?? null;
}

/** True when only a platform operator may write this flag. */
export function isOperatorOnlyFeatureFlag(key: FeatureFlagKey): boolean {
  return FLAG_BY_KEY[key]?.catalogHidden === true;
}
