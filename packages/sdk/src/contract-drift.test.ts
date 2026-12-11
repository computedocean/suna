/**
 * The SDK's REST types against `@kortix/api-contract`, the zod schemas
 * apps/api builds its responses through, for the routes every session view
 * reads. Checked by `pnpm --filter @kortix/sdk typecheck` (the packages lane);
 * `bun test` only proves the file loads.
 *
 * Two directions, per type:
 *  - `fits<Sdk>(contract)`: everything the server sends fits the SDK type. A
 *    field the SDK declares narrower than the wire (`string` where the server
 *    sends `null`) fails here.
 *  - `noPhantom`: every key the SDK declares is a key the server sends. A key
 *    the server never sends fails here unless it is listed as a known
 *    deprecated leftover.
 *
 * The SDK never imports the contract at runtime (zod stays out of its bundle),
 * and this file is outside every entry point's import graph.
 */
import { expect, test } from 'bun:test';
import type * as C from '../../api-contract/src/index';
import type * as SL from '../../api-contract/src/session-log';
import type * as MA from '../../api-contract/src/multi-agent';
import type * as TC from '../../api-contract/src/kortix-tool-card';
import type * as RR from '../../api-contract/src/runtime-relay';
import type * as CL from '../../api-contract/src/computer-link';
import type { SessionComputerStatus, SessionComputerUnavailableReason } from './core/session/computer-status';
import type { RuntimeCapability, RuntimeThreadStatus } from './index';
import type { SessionWorkingVerdict } from './core/session/working-server';
import type {
  PeerMessage,
  PeerMessageSendBody,
  PeerMessageSendResult,
  ReachableAgents,
  SessionTask,
  SessionTaskCreateBody,
  SessionTaskUpdateBody,
  WorkflowControlBody,
  WorkflowRunMetadata,
} from './core/rest/projects-client/multi-agent';
import type { SessionLogPage } from './core/session-log/source';
import type { AccountInviteDescribeRedacted, KortixAccount } from './core/rest/projects-client/accounts';
import type { RoleAssignment } from './core/rest/projects-client/assignments';
import type { ChangeRequest } from './core/rest/projects-client/change-requests';
import type { ConfigExportRunResult, ConfigExportState } from './core/rest/projects-client/config-export';
import type {
  ConfigChangeInput,
  ConfigChangeApplied,
  ConfigChangeHeld,
  ConfigChangeResult,
  ConfigRefusal,
  ConfigRestoreInput,
  ConfigRevertInput,
  ConfigVersionDetail,
  ConfigVersionList,
} from './core/rest/projects-client/config-versions';
import type { ConnectorSyncResult, setConnectorSecretBinding } from './core/rest/projects-client/connectors';
import type { getRolePermissions, updateRolePermissions } from './core/rest/projects-client/iam-roles';
import type { archiveWorkspace, KortixProject } from './core/rest/projects-client/projects';
import type { SchedulingState, WorkspaceSchedulingState } from './core/rest/projects-client/scheduling';
import type { ProjectSecret, setWorkspaceSecretStrategy, upsertWorkspaceSecret } from './core/rest/projects-client/secrets';
import type { ApprovalLinkDetails } from './core/rest/projects-client/setup-links';
import type { GitHubAppStatus } from './core/rest/platform-client/github-app';
import type { ProvidersInfo } from './core/rest/platform-client/types';
import type {
  SessionStartImageState,
  SessionStartImageStep,
  SessionStartResult,
} from './core/rest/projects-client/session-sandbox';
import type {
  AddProjectMemoryNoteInput,
  CreateProjectMemoryPageInput,
  ProjectMemoryDeleteResult,
  ProjectMemoryLayer,
  ProjectMemoryPage,
  ProjectMemoryPageSummary,
  ProjectMemorySearchInput,
  ProjectMemorySearchResult,
  ProjectMemoryVersionList,
  SessionMemoryUsage,
  UpdateProjectMemoryPageInput,
} from './core/rest/projects-client/memory';
import type {
  ChannelsOnboarding,
  ChannelsOnboardingMark,
  ProjectSpace,
  ProjectSpaceGeneralNotice,
  ProjectSpaceLink,
} from './core/rest/projects-client/spaces';
import type {
  CreateSessionPromptResult,
  ProjectSession,
  SessionAuditAction,
  SessionOpenBundle,
  SessionPrompt,
  SessionScope,
  SessionTurn,
  SessionTurnEnded,
  SessionTurnFailure,
  SessionTurnStatus,
} from './core/rest/projects-client/sessions';
import type {
  FireProjectTriggerResponse,
  ProjectTrigger,
  ProjectTriggerDryRunResult,
  ProjectTriggerListing,
  ProjectTriggerRun,
  ProjectTriggerRunList,
} from './core/rest/projects-client/triggers';
import type { CaptureSearchHit, CaptureSearchResult, CaptureWorkspace } from './core/rest/platform-client/capture';
import type {
  Bot,
  BotChannel,
  BotChat,
  BotCreateInput,
  BotImessageHandle,
  BotImessageHandleList,
  BotImessagePairing,
  BotInboxItem,
  BotInboxResolveInput,
  BotMember,
  BotMemberPrincipalType,
  BotRun,
  BotUpdateInput,
  BotCapability,
  BotLastMessage,
  BotTask,
  BotTaskCounts,
  BotTaskCreateInput,
  BotTaskDetail,
  BotTaskListResponse,
  BotTaskStatus,
  BotTaskUpdateInput,
  BotTaskView,
  BotMessage,
  BotMessageAuthor,
  BotMessageListOptions,
  BotMessageSource,
  BotMessagesResponse,
} from './core/rest/projects-client/bots';
import type { NeedsYouItem, NeedsYouKind, NeedsYouResponse } from './core/rest/projects-client/needs-you';

declare function fits<Sdk>(contract: Sdk): void;
/** A parsed JSON body: `readonly` in a server-side type does not reach the wire. */
type Json<T> = T extends readonly (infer U)[]
  ? Json<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: Json<T[K]> }
    : T;
declare const wire: <T>() => Json<T>;
type NoPhantom<Sdk, Contract, Deprecated extends PropertyKey = never> = Exclude<
  keyof Sdk,
  keyof Contract | Deprecated
>;
declare function noPhantom<Keys extends never>(): void;

/** Never called: the body is checked by `tsc`. */
export function contractDrift(): void {
  fits<KortixProject>(wire<C.Project>());
  // `warm_pool*` are read by older hosts only; the API stopped sending them.
  noPhantom<NoPhantom<KortixProject, C.Project, 'warm_pool' | 'warm_pool_available'>>();

  // The runtime value sets: one canonical body (`@kortix/sdk/wire-values`); the
  // contract file re-exports it, so the SDK's types accept the wire's sets.
  fits<RuntimeCapability>(wire<RR.RuntimeCapability>());
  fits<RuntimeThreadStatus>(wire<RR.RuntimeThreadStatus>());
  // The turn verdict `kortix.control.turn` carries.
  fits<SessionWorkingVerdict>(wire<C.SessionWorking>());
  // `GET /kortix/computer` (the daemon's `ComputerLinkStatus`): both directions, so the copy stays equal.
  fits<SessionComputerStatus>(wire<CL.ComputerLinkStatus>());
  fits<CL.ComputerLinkStatus>(wire<SessionComputerStatus>());
  noPhantom<NoPhantom<SessionComputerStatus, CL.ComputerLinkStatus>>();
  fits<SessionComputerUnavailableReason>(wire<CL.ComputerLinkUnavailable>());
  fits<CL.ComputerLinkUnavailable>(wire<SessionComputerUnavailableReason>());
  noPhantom<NoPhantom<SessionWorkingVerdict, C.SessionWorking>>();

  fits<ProjectSession>(wire<C.ProjectSession>());
  noPhantom<NoPhantom<ProjectSession, C.ProjectSession>>();

  fits<ReachableAgents>(wire<MA.ReachableAgents>());
  noPhantom<NoPhantom<ReachableAgents, MA.ReachableAgents>>();
  fits<PeerMessage>(wire<MA.PeerMessage>());
  noPhantom<NoPhantom<PeerMessage, MA.PeerMessage>>();
  fits<PeerMessageSendResult>(wire<MA.PeerMessageSendResult>());
  noPhantom<NoPhantom<PeerMessageSendResult, MA.PeerMessageSendResult>>();
  fits<MA.PeerMessageSendBody>(wire<PeerMessageSendBody>());
  noPhantom<NoPhantom<PeerMessageSendBody, MA.PeerMessageSendBody>>();
  fits<SessionTask>(wire<MA.SessionTask>());
  noPhantom<NoPhantom<SessionTask, MA.SessionTask>>();
  fits<MA.SessionTaskCreateBody>(wire<SessionTaskCreateBody>());
  noPhantom<NoPhantom<SessionTaskCreateBody, MA.SessionTaskCreateBody>>();
  fits<MA.SessionTaskUpdateBody>(wire<SessionTaskUpdateBody>());
  noPhantom<NoPhantom<SessionTaskUpdateBody, MA.SessionTaskUpdateBody>>();
  fits<MA.WorkflowControlBody>(wire<WorkflowControlBody>());
  noPhantom<NoPhantom<WorkflowControlBody, MA.WorkflowControlBody>>();
  fits<WorkflowRunMetadata>(wire<TC.WorkflowRunMetadata>());
  noPhantom<NoPhantom<WorkflowRunMetadata, TC.WorkflowRunMetadata>>();

  fits<ProjectSpace>(wire<C.Space>());
  noPhantom<NoPhantom<ProjectSpace, C.Space>>();

  fits<ProjectSpaceLink>(wire<C.SpaceLink>());
  noPhantom<NoPhantom<ProjectSpaceLink, C.SpaceLink>>();
  // The fetched title and icon: the SDK declares every field the Links tab reads.
  noPhantom<NoPhantom<C.SpaceLink, ProjectSpaceLink>>();
  fits<ProjectSpaceGeneralNotice>(wire<NonNullable<C.SpaceList['general_notice']>>());
  noPhantom<NoPhantom<ProjectSpaceGeneralNotice, C.SpaceGeneralNotice>>();
  fits<ChannelsOnboarding>(wire<C.ChannelsOnboarding>());
  noPhantom<NoPhantom<ChannelsOnboarding, C.ChannelsOnboarding>>();
  noPhantom<NoPhantom<ChannelsOnboarding['get_started'], C.ChannelsOnboarding['get_started']>>();
  fits<C.ChannelsOnboardingMark>(wire<ChannelsOnboardingMark>());
  fits<ChannelsOnboardingMark>(wire<C.ChannelsOnboardingMark>());

  // Paused scheduling (`scheduling` on a loop or runtime trigger; `GET …/triggers/scheduling-state`).
  fits<SchedulingState>(wire<C.SchedulingState>());
  noPhantom<NoPhantom<SchedulingState, C.SchedulingState>>();
  fits<WorkspaceSchedulingState>(wire<C.WorkspaceSchedulingState>());
  noPhantom<NoPhantom<WorkspaceSchedulingState, C.WorkspaceSchedulingState>>();

  // Memory (`/projects/:id/memory/*`, files in Drive). The inputs are checked the other way: what the SDK sends parses.
  fits<ProjectMemoryLayer>(wire<C.MemoryLayer>());
  noPhantom<NoPhantom<ProjectMemoryLayer, C.MemoryLayer>>();
  fits<ProjectMemoryPageSummary>(wire<C.MemoryPageSummary>());
  noPhantom<NoPhantom<ProjectMemoryPageSummary, C.MemoryPageSummary>>();
  fits<ProjectMemoryPage>(wire<C.MemoryPage>());
  noPhantom<NoPhantom<ProjectMemoryPage, C.MemoryPage>>();
  fits<ProjectMemoryVersionList>(wire<C.MemoryVersionList>());
  noPhantom<NoPhantom<ProjectMemoryVersionList['versions'][number], C.MemoryVersion>>();
  fits<ProjectMemoryDeleteResult>(wire<C.MemoryDeleteResult>());
  noPhantom<NoPhantom<ProjectMemoryDeleteResult, C.MemoryDeleteResult>>();
  fits<C.MemoryPageCreateInput>(wire<CreateProjectMemoryPageInput>());
  fits<C.MemoryPageUpdateInput>(wire<UpdateProjectMemoryPageInput>());
  fits<C.MemoryNoteInput>(wire<AddProjectMemoryNoteInput>());
  fits<ProjectMemorySearchResult>(wire<C.MemorySearchResult>());
  noPhantom<NoPhantom<ProjectMemorySearchResult['hits'][number], C.MemorySearchHit>>();
  fits<C.MemorySearchHit['type']>(wire<NonNullable<ProjectMemorySearchInput['type']>>());
  fits<SessionMemoryUsage>(wire<C.MemoryUsage>());
  noPhantom<NoPhantom<SessionMemoryUsage, C.MemoryUsage>>();
  noPhantom<NoPhantom<SessionMemoryUsage['layers'][number], C.MemoryUsage['layers'][number]>>();

  // Bots (`/projects/:id/bots/*`, flag `kortix_bot`). Both directions for every record;
  // the inputs are checked the other way: what the SDK sends parses.
  fits<Bot>(wire<C.Bot>());
  fits<C.Bot>(wire<Bot>());
  noPhantom<NoPhantom<Bot, C.Bot>>();
  noPhantom<NoPhantom<C.Bot, Bot>>();
  fits<BotChat>(wire<C.BotChat>());
  noPhantom<NoPhantom<BotChat, C.BotChat>>();
  noPhantom<NoPhantom<C.BotChat, BotChat>>();
  fits<BotRun>(wire<C.BotRun>());
  noPhantom<NoPhantom<BotRun, C.BotRun>>();
  noPhantom<NoPhantom<C.BotRun, BotRun>>();
  fits<BotInboxItem>(wire<C.BotInboxItem>());
  noPhantom<NoPhantom<BotInboxItem, C.BotInboxItem>>();
  noPhantom<NoPhantom<C.BotInboxItem, BotInboxItem>>();
  fits<BotChannel>(wire<C.BotChannel>());
  noPhantom<NoPhantom<BotChannel, C.BotChannel>>();
  noPhantom<NoPhantom<C.BotChannel, BotChannel>>();
  fits<BotMember>(wire<C.BotMember>());
  noPhantom<NoPhantom<BotMember, C.BotMember>>();
  noPhantom<NoPhantom<C.BotMember, BotMember>>();
  fits<C.BotMember['principal_type']>(wire<BotMemberPrincipalType>());
  fits<C.BotCreateInput>(wire<BotCreateInput>());
  noPhantom<NoPhantom<BotCreateInput, C.BotCreateInput>>();
  fits<C.BotUpdateInput>(wire<BotUpdateInput>());
  fits<C.BotInboxResolveInput>(wire<BotInboxResolveInput>());
  // Bots v1 (Bots = Agents): the capability ids, the sidebar's last message, and the needs-you feed.
  fits<BotCapability>(wire<C.BotCapability>());
  fits<C.BotCapability>(wire<BotCapability>());
  fits<BotLastMessage>(wire<C.BotLastMessage>());
  noPhantom<NoPhantom<BotLastMessage, C.BotLastMessage>>();
  noPhantom<NoPhantom<C.BotLastMessage, BotLastMessage>>();
  fits<NeedsYouKind>(wire<C.NeedsYouKind>());
  fits<C.NeedsYouKind>(wire<NeedsYouKind>());
  fits<NeedsYouItem>(wire<C.NeedsYouItem>());
  noPhantom<NoPhantom<NeedsYouItem, C.NeedsYouItem>>();
  noPhantom<NoPhantom<C.NeedsYouItem, NeedsYouItem>>();
  fits<NeedsYouResponse>(wire<C.NeedsYouResponse>());
  noPhantom<NoPhantom<NeedsYouResponse, C.NeedsYouResponse>>();
  noPhantom<NoPhantom<C.NeedsYouResponse, NeedsYouResponse>>();
  // Bot chat messages (flag `kortix_bot`): the stored DM, both ways; the list options are the query's keys.
  fits<BotMessageAuthor>(wire<C.BotMessageAuthor>());
  fits<C.BotMessageAuthor>(wire<BotMessageAuthor>());
  fits<BotMessageSource>(wire<C.BotMessageSource>());
  fits<C.BotMessageSource>(wire<BotMessageSource>());
  fits<BotMessage>(wire<C.BotMessage>());
  fits<C.BotMessage>(wire<BotMessage>());
  noPhantom<NoPhantom<BotMessage, C.BotMessage>>();
  noPhantom<NoPhantom<C.BotMessage, BotMessage>>();
  fits<BotMessagesResponse>(wire<C.BotMessagesResponse>());
  noPhantom<NoPhantom<BotMessagesResponse, C.BotMessagesResponse>>();
  noPhantom<NoPhantom<C.BotMessagesResponse, BotMessagesResponse>>();
  fits<Partial<C.BotMessagesQuery>>(wire<BotMessageListOptions>());
  noPhantom<NoPhantom<BotMessageListOptions, C.BotMessagesQuery>>();
  noPhantom<NoPhantom<C.BotMessagesQuery, BotMessageListOptions>>();
  // Bot tasks (flag `kortix_bot`): every record both ways, the inputs the way the SDK sends them.
  fits<BotTaskStatus>(wire<C.BotTaskStatus>());
  fits<C.BotTaskStatus>(wire<BotTaskStatus>());
  fits<C.BotTaskView>(wire<BotTaskView>());
  fits<BotTaskView>(wire<C.BotTaskView>());
  fits<BotTask>(wire<C.BotTask>());
  fits<C.BotTask>(wire<BotTask>());
  noPhantom<NoPhantom<BotTask, C.BotTask>>();
  noPhantom<NoPhantom<C.BotTask, BotTask>>();
  fits<BotTaskDetail>(wire<C.BotTaskDetail>());
  noPhantom<NoPhantom<BotTaskDetail, C.BotTaskDetail>>();
  noPhantom<NoPhantom<C.BotTaskDetail, BotTaskDetail>>();
  fits<BotTaskCounts>(wire<C.BotTaskCounts>());
  noPhantom<NoPhantom<C.BotTaskCounts, BotTaskCounts>>();
  fits<BotTaskListResponse>(wire<C.BotTaskListResponse>());
  noPhantom<NoPhantom<BotTaskListResponse, C.BotTaskListResponse>>();
  fits<C.BotTaskCreateInput>(wire<BotTaskCreateInput>());
  noPhantom<NoPhantom<BotTaskCreateInput, C.BotTaskCreateInput>>();
  fits<C.BotTaskUpdateInput>(wire<BotTaskUpdateInput>());
  noPhantom<NoPhantom<BotTaskUpdateInput, C.BotTaskUpdateInput>>();
  // iMessage (flag `kortix_bot`, with a configured provider).
  fits<BotImessagePairing>(wire<C.BotImessagePairing>());
  noPhantom<NoPhantom<BotImessagePairing, C.BotImessagePairing>>();
  noPhantom<NoPhantom<C.BotImessagePairing, BotImessagePairing>>();
  fits<BotImessageHandle>(wire<C.BotImessageHandle>());
  noPhantom<NoPhantom<BotImessageHandle, C.BotImessageHandle>>();
  noPhantom<NoPhantom<C.BotImessageHandle, BotImessageHandle>>();
  fits<BotImessageHandle[]>(wire<C.BotImessageHandleListResponse['handles']>());
  fits<BotImessageHandleList>(wire<C.BotImessageHandleListResponse>());
  noPhantom<NoPhantom<BotImessageHandleList, C.BotImessageHandleListResponse>>();
  noPhantom<NoPhantom<C.BotImessageHandleListResponse, BotImessageHandleList>>();
  noPhantom<NoPhantom<SessionMemoryUsage['layers'][number]['pages'][number], C.MemoryUsage['layers'][number]['pages'][number]>>();

  fits<SessionStartResult>(wire<C.SessionStartResult>());
  noPhantom<NoPhantom<SessionStartResult, C.SessionStartResult>>();
  // `boot` both ways: a key the server adds to it (`image`) must reach the SDK type.
  fits<NonNullable<SessionStartResult['boot']>>(wire<NonNullable<C.SessionStartResult['boot']>>());
  noPhantom<NoPhantom<NonNullable<SessionStartResult['boot']>, NonNullable<C.SessionStartResult['boot']>>>();
  noPhantom<NoPhantom<NonNullable<C.SessionStartResult['boot']>, NonNullable<SessionStartResult['boot']>>>();
  fits<SessionStartImageStep>(wire<C.SessionStartImageStep>());
  noPhantom<NoPhantom<SessionStartImageStep, C.SessionStartImageStep>>();
  fits<SessionStartImageState>(wire<C.SessionStartImageState>());
  fits<C.SessionStartImageState>(wire<SessionStartImageState>());

  fits<ProjectTrigger>(wire<C.Trigger>());
  noPhantom<NoPhantom<ProjectTrigger, C.Trigger>>();
  noPhantom<NoPhantom<C.Trigger, ProjectTrigger>>();
  fits<ProjectTriggerListing>(wire<C.TriggerList>());
  noPhantom<NoPhantom<ProjectTriggerListing, C.TriggerList>>();
  fits<ProjectTriggerRun>(wire<C.TriggerRun>());
  noPhantom<NoPhantom<ProjectTriggerRun, C.TriggerRun>>();
  fits<ProjectTriggerRunList>(wire<C.TriggerRunList>());
  noPhantom<NoPhantom<C.TriggerRunList, ProjectTriggerRunList>>();
  noPhantom<NoPhantom<ProjectTriggerRunList, C.TriggerRunList>>();
  fits<ProjectTriggerDryRunResult>(wire<C.TriggerDryRunResult>());
  noPhantom<NoPhantom<ProjectTriggerDryRunResult, C.TriggerDryRunResult>>();

  fits<ProjectSecret>(wire<C.Secret>());
  noPhantom<NoPhantom<C.Secret, ProjectSecret>>();
  noPhantom<NoPhantom<NonNullable<C.Secret['mine']>, NonNullable<ProjectSecret['mine']>>>();

  fits<SessionScope>(wire<C.SessionScope>());
  noPhantom<NoPhantom<C.SessionScope, SessionScope>>();
  fits<Pick<SessionOpenBundle, 'log'>>({ log: { known: true, page: null } });
  fits<Pick<Awaited<ReturnType<typeof archiveWorkspace>>, 'deleted' | 'archived' | 'repo_deleted' | 'deletion_scheduled_for'>>({
    deleted: true, archived: true, repo_deleted: false, deletion_scheduled_for: null,
  });

  fits<Pick<FireProjectTriggerResponse, 'event_id'>>({ event_id: null });
  fits<Pick<AccountInviteDescribeRedacted, 'projects'>>({ projects: [] });
  fits<Pick<RoleAssignment, 'scope' | 'workspace_id'>>({ scope: 'object', workspace_id: null });
  fits<Pick<ApprovalLinkDetails, 'run_state'>>({ run_state: null });
  fits<Pick<GitHubAppStatus, 'reason'>>({ reason: 'installation_not_found_for_app' });
  fits<Pick<ProvidersInfo, 'capabilities'>>({
    capabilities: { platinum: { async: true, events: false, polling: false } },
  });
  fits<Pick<Awaited<ReturnType<typeof setConnectorSecretBinding>>, 'sync'>>({
    sync: wire<ConnectorSyncResult>(),
  });
  fits<Pick<Awaited<ReturnType<typeof getRolePermissions>>, 'workspace_actions'>>({ workspace_actions: [] });
  fits<Pick<Awaited<ReturnType<typeof updateRolePermissions>>, 'workspace_actions'>>({ workspace_actions: [] });
  const delivery_sync = { ok: false, targeted: 1, synced: 0, failed: 1, failures: [
    { session_id: 'session', sandbox_id: null, reason: 'not running' },
  ] };
  fits<Pick<Awaited<ReturnType<typeof upsertWorkspaceSecret>>, 'delivery_sync'>>({ delivery_sync });
  fits<Pick<Awaited<ReturnType<typeof setWorkspaceSecretStrategy>>, 'delivery_sync'>>({ delivery_sync });

  fits<SessionTurnStatus>(wire<C.SessionTurnStatus>());
  noPhantom<NoPhantom<SessionTurnStatus, C.SessionTurnStatus>>();
  noPhantom<NoPhantom<SessionTurn, C.SessionTurn>>();
  noPhantom<NoPhantom<SessionTurnEnded, C.SessionTurnEnded>>();
  noPhantom<NoPhantom<SessionTurnFailure, C.SessionTurnFailure>>();

  fits<SessionPrompt>(wire<C.SessionPrompt>());
  noPhantom<NoPhantom<SessionPrompt, C.SessionPrompt>>();
  fits<CreateSessionPromptResult>(wire<C.CreateSessionPromptResult>());
  noPhantom<NoPhantom<CreateSessionPromptResult, C.CreateSessionPromptResult>>();

  // The transcript leg is the pointer only (P8.3/P8.4): the v1 window is gone on both sides.
  fits<Omit<SessionOpenBundle, 'log'>>(wire<C.SessionSnapshot>());
  fits<SnapshotLogEnvelope<SessionOpenBundle['log']>>(wire<SnapshotLogEnvelope<C.SessionSnapshot['log']>>());
  noPhantom<NoPhantom<SessionOpenBundle, C.SessionSnapshot>>();
  noPhantom<NoPhantom<SessionAuditAction, C.SessionAuditAction>>();

  fits<ChangeRequest>(wire<C.ChangeRequest>());
  noPhantom<NoPhantom<ChangeRequest, C.ChangeRequest>>();

  // Config versions (P4.3 routes, P4.6 SDK). What the SDK sends fits the request schemas;
  // what the server answers fits the SDK types.
  fits<C.ConfigChangeRequest>(wire<ConfigChangeInput>());
  noPhantom<NoPhantom<ConfigChangeInput, C.ConfigChangeRequest>>();
  fits<C.ConfigRestoreRequest>(wire<ConfigRestoreInput>());
  noPhantom<NoPhantom<ConfigRestoreInput, C.ConfigRestoreRequest>>();
  fits<C.ConfigRevertRequest>(wire<ConfigRevertInput>());
  noPhantom<NoPhantom<ConfigRevertInput, C.ConfigRevertRequest>>();
  fits<ConfigVersionList>(wire<C.ConfigVersionList>());
  noPhantom<NoPhantom<ConfigVersionList, C.ConfigVersionList>>();
  noPhantom<NoPhantom<ConfigVersionList['versions'][number], C.ConfigVersionEntry>>();
  fits<ConfigVersionDetail>(wire<C.ConfigVersionDetail>());
  noPhantom<NoPhantom<ConfigVersionDetail, C.ConfigVersionDetail>>();
  noPhantom<NoPhantom<ConfigVersionDetail['files'][number], C.ConfigVersionFile>>();
  noPhantom<NoPhantom<ConfigVersionDetail['diff'][number], C.ConfigVersionDiffFile>>();
  // The two answers of a write: 200 applied, 202 held (P4.4).
  fits<ConfigChangeApplied>(wire<C.ConfigChangeResult>());
  noPhantom<NoPhantom<ConfigChangeApplied, C.ConfigChangeResult>>();
  fits<ConfigChangeHeld>(wire<C.ConfigChangeHeldResult>());
  noPhantom<NoPhantom<ConfigChangeHeld, C.ConfigChangeHeldResult>>();
  fits<ConfigChangeResult>(wire<C.ConfigChangeResult | C.ConfigChangeHeldResult>());
  fits<ConfigRefusal>(wire<C.ConfigRouteRefused>());
  noPhantom<NoPhantom<ConfigRefusal, C.ConfigRouteRefused>>();
  fits<ConfigExportState>(wire<C.ConfigExportState>());
  noPhantom<NoPhantom<ConfigExportState, C.ConfigExportState>>();
  fits<ConfigExportRunResult>(wire<C.ConfigExportRunResult>());
  noPhantom<NoPhantom<ConfigExportRunResult, C.ConfigExportRunResult>>();

  fits<KortixAccount>(wire<C.AccountSummary>());
  noPhantom<NoPhantom<KortixAccount, C.AccountSummary>>();

  // Kortix Capture data API (`/accounts/:id/capture/*`).
  fits<CaptureWorkspace>(wire<C.CaptureWorkspace>());
  noPhantom<NoPhantom<CaptureWorkspace, C.CaptureWorkspace>>();
  fits<CaptureSearchResult>(wire<C.CaptureSearchResult>());
  noPhantom<NoPhantom<CaptureSearchResult, C.CaptureSearchResult>>();
  noPhantom<NoPhantom<CaptureSearchHit, C.CaptureSearchHit>>();

  // GET .../log (P4.2). `SessionLogPage` is written out in the SDK (no zod). Its envelope is
  // checked both ways here; the records inside (`SessionLogMessage`, the thread and session
  // records) are the vendored `types.ts`, held byte-equal by `core/session-log/types.test.ts`.
  // They are not compared with `z.infer`: the schema infers `payload` optional and widens
  // `ModelRef.api`, a difference between api-contract's own types and schema.
  fits<PageEnvelope<SessionLogPage>>(wire<PageEnvelope<SL.SessionLogPage>>());
  fits<PageEnvelope<SL.SessionLogPage>>(wire<PageEnvelope<SessionLogPage>>());
  noPhantom<NoPhantom<SessionLogPage, SL.SessionLogPage>>();
  noPhantom<NoPhantom<SL.SessionLogPage, SessionLogPage>>();
  noPhantom<NoPhantom<SessionLogPage['session'], SL.SessionLogPage['session']>>();
  noPhantom<NoPhantom<SL.SessionLogPage['session'], SessionLogPage['session']>>();
}

/** A page with its records reduced to their presence: the envelope fields keep their types. */
type PageEnvelope<P> = { [K in keyof P]: K extends 'session' | 'threads' | 'messages' ? unknown : P[K] };
type SnapshotLogEnvelope<L> = L extends { known: true; page: infer P }
  ? { known: true; page: PageEnvelope<P> }
  : L;

test('the contract drift checks are a typecheck target', () => {
  expect(typeof contractDrift).toBe('function');
});
