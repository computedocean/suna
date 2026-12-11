// /v1/drives: a project's Files. One drive per project; every route below the
// list resolves the drive and the caller's access at the path it touches.
// A folder the caller may not see answers 404, so a path is never an oracle
// for someone's private folder.

import { SESSION_GROUPS_DIR } from '@kortix/shared';
import { logger } from '../lib/logger';
import { createRoute, z } from '@hono/zod-openapi';
import { ConfigChangeHeldResultSchema } from '@kortix/api-contract';
import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { combinedAuth } from '../middleware/auth';
import { callerKortixSessionId } from '../middleware/caller-session';
import { getAgentGrant, isProjectSessionPrincipal } from '../middleware/agent-scope';
import { claimRequestAnswer, requestDeadlineSignal } from '../middleware/request-deadline';
import { isHumanCaller } from '../connectors/share';
import { actorFor } from '../middleware/actor';
import { usableDriveAgents } from './agent-drives';
import { agentOwnFolder } from './agent-folder';
import { featureDisabledBody } from '../feature-flags/gate';
import { pathAccessSwitch } from '../feature-flags/registry';
import { rejectSandboxTokens } from '../middleware/reject-sandbox-tokens';
import { impersonationDeniedError } from '../middleware/impersonation';
import { getImpersonationContext } from '../shared/impersonation';
import { auth, defaultHook, errors, json, makeOpenApiApp } from '../openapi';
import { actorOf } from '../iam/actor';
import { PROJECT_ACTIONS } from '../iam/actions';
import { listAccessible } from '../iam/authorize';
import { visibleDirectory } from '../iam/directory-visibility';
import {
  agentSessionWorkspaceAllowsRepository,
  assertAgentSessionWorkspaceAllowsRepository,
  assertProjectCapability,
  configGrantById,
  configGranteeInWorkspace,
  configShareView,
  configTreeShown,
  configTreeTopEntries,
  configTreeWriter,
  isVolumeVersion,
  listConfigTreeFolder,
  loadConfigTree,
  loadProjectForUser,
  moveConfigTreePath,
  projectCapabilityAllowed,
  readConfigTreeFile,
  removeConfigTreePath,
  resolveUserIdentities,
  shareConfigPath,
  unshareConfigGrant,
  writeConfigTreeFile,
  type ConfigTree,
  type ConfigTreeRequest,
  type ConfigTreeWrite,
  type ConfigTreeWriter,
} from '../projects/surface';
import { CONFIG_TREE_FOLDERS, configTreeFolderOf, configTreeSource, isConfigTreePath, mayWriteConfigPath, pathLevel } from '../iam/path-access';
import {
  FILES_RESERVED_NAME_CODE,
  agentsDrivePath,
  botFolderOf,
  botFoldersInAgents,
  listAgentsDir,
  reservedDriveName,
  reservedNameMessage,
  reservedNamesIn,
  reservedNamesMessage,
  strayAgentsEntry,
  strayAgentsMessage,
} from './reserved-names';
import { PROJECT_FOLDER_DIR, PROJECT_FOLDER_STRUCTURE, type ProjectFolderRight, projectDriveState, projectFolderOwnsPath } from './project-folder';
import { ensureAgentServiceAccount } from '../repositories/service-accounts';
import { isUuid } from '../shared/validate';
import type { AppEnv } from '../types';
import {
  dismissConflict,
  driveConflict,
  peopleReachingWorkspace,
  principalNames,
  projectAgentServiceAccount,
  projectNames,
  shareablePrincipals,
} from './queries';
import { normalizeDrivePath } from './access';
import { listAdminFolderReads, noteAdminFolderAccess } from './admin-access';
import { noteDriveWrite } from './conflicts';
import {
  type FolderAccess,
  type FolderGrant,
  type FolderLevel,
  type FolderSubject,
  AGENT_MOUNT_PATH,
  AGENTS_DIR,
  FOLDER_MARKER,
  USERS_DIR,
  adminOnlyPersonalFolder,
  folderAccess,
  folderAccessAtLeast,
  folderVisible,
  grantableFolder,
  grantCounts,
  grantReaches,
  grantsCovering,
  pathWithinFolder,
  folderKnownToTree,
  planFolderMounts,
  sessionMountCandidates,
  personalFolderOf,
  NO_PRIVATE_CHANNEL_FOLDERS,
  PRIVATE_CHANNELS_DIR,
  type PrivateChannelFolders,
  privateChannelFolderOf,
  reservedRootInUse,
} from './folders';
import {
  type DriveRow,
  driveStats,
  driveSubjectFor,
  driveVolume,
  privateChannelRows,
  sessionGroupFolderNames,
  enforceProjectMounts,
  ensureProjectDrive,
  getDrive,
  listFolderGrants,
  moveDriveFolder,
  openConflictRows,
  readDriveVolume,
  removeFolderGrant,
  type SessionFacts,
  planSessionDrives,
  projectPrivateChannelFolders,
  sessionFilesScopeFor,
  setFolderGrant,
  shareFolderWithPeople,
  toDriveJson,
  userEmails,
  sharedDrivesOn,
  writeDriveVolume,
} from './service';
import { type DriveUpload, openDriveUpload, sealDriveUpload } from './upload-token';
import {
  assertDriveWriteFits,
  driveFolderSizes,
  driveLimitsFor,
  driveVolumeUsage,
  accountDriveUsage,
  FOLDER_MOUNT_WARN_RATIO,
  forgetDriveUsage,
  MAX_DRIVE_REQUEST_BYTES,
} from './limits';
import {
  type DriveLimitDetail,
  DriveStorageError,
  type DriveStorageStatus,
  commitVolumeUpload,
  planVolumeUpload,
  putVolumeUploadBlock,
  listVolumeCommits,
  listVolumeFiles,
  readVolumeFile,
  removeVolumeFile,
  restoreVolume,
  sandboxMountLimit,
  statVolumeFile,
  writeVolumeFile,
  FILE_CHANGED_MESSAGE,
} from './volumes';
import { bareVersion, baseOnLive, volumeSameBytesStore, writeOnBase } from './same-bytes-write';
import { versionAuthor, versionKind } from './version-labels';

export const MAX_DRIVE_UPLOAD_BYTES = MAX_DRIVE_REQUEST_BYTES;
/** A block of the block upload, as storage takes it. */
const UPLOAD_BLOCK_BYTES = 1024 * 1024;
type DriveContext = Context<AppEnv>;

const AccessSchema = z.enum(['none', 'read', 'write', 'manage']);
const LevelSchema = z.enum(['read', 'write', 'manage']);

const DriveSchema = z
  .object({
    driveId: z.string(),
    accountId: z.string(),
    projectId: z.string(),
    kind: z.literal('project'),
    name: z.string(),
    sizeBytes: z.number().nullable(),
    sizeLimitBytes: z.number().nullable(),
    fileCount: z.number().nullable(),
    lastChangeAt: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    access: AccessSchema,
    personalFolder: z.string().nullable(),
    openConflicts: z.number(),
    /** The shared Drives the caller reaches through an agent they may use (`shared_drives` on); empty while it is off. */
    sharedWithMe: z.array(z.object({ path: z.string(), access: AccessSchema })).optional(),
    /** The project's `shared_drives` flag: off, Drive is My files only. */
    sharedDrives: z.boolean().optional(),
  })
  .openapi('Drive');

const FolderGrantSchema = z
  .object({
    /**
     * The stored grant, for `DELETE …/access/{grantId}`. `null`: Kortix derives
     * the grant on each request and stores no row, so it cannot be unshared:
     * the caller's level on `/Project` (it follows repository access), on a
     * Space's folder, a Bot's folder or an agent's own folder.
     */
    grantId: z.string().nullable(),
    path: z.string(),
    /** Granted on a folder above this one. */
    inherited: z.boolean(),
    /** Made by Kortix: a person's own folder, a private channel's members. */
    system: z.boolean(),
    principalType: z.enum(['user', 'group', 'agent']),
    principalId: z.string(),
    label: z.string(),
    level: LevelSchema,
  })
  .openapi('FolderGrant');

const DriveConflictSchema = z
  .object({
    conflictId: z.string(),
    path: z.string(),
    originalPath: z.string(),
    detectedAt: z.string(),
  })
  .openapi('DriveConflict');

const DriveEntrySchema = z
  .object({
    path: z.string(),
    name: z.string(),
    type: z.enum(['file', 'dir', 'symlink']),
    size: z.number(),
    mtime: z.number(),
    /** What the caller may do with this entry. */
    access: AccessSchema,
    /** The folder has sharing of its own (grants made on it). */
    shared: z.boolean().optional(),
  })
  .openapi('DriveEntry');

const DriveVersionSchema = z
  .object({
    id: z.string(),
    createdAt: z.string(),
    kind: z.enum(['created', 'edit', 'sync', 'restore']),
    author: z.enum(['drive', 'session', 'system']),
    changes: z.object({ changed: z.number(), deleted: z.number() }),
  })
  .openapi('DriveVersion');

const DriveParams = z.object({ driveId: z.string() });
/** Sessions whose mounts a sharing change has not reached yet (see enforceProjectMounts). */
const PendingSchema = z.object({ pendingSessions: z.number() });
/**
 * What every route says of the config tree. The text is shared, so the
 * routes' docs stay in step with projects/config-tree.ts.
 */
const CONFIG_TREE_DOC =
  ' With `path_access` on (and the config volume serving the workspace), `/Agents` (one `<name>.yaml` per agent), `/Skills` and `/Config` (every other config file, `kortix.yaml` included) show the config volume\'s head at the caller\'s level: ' +
  'a path at level none is absent and answers 404. A write there goes through the config write path as the caller: it saves a new config version, holds an agent session\'s change for a person (202, the write path\'s body: `status: "held"`, `change_request`), or answers the write path\'s refusal unchanged. ' +
  'Nothing moves between those folders and the rest of Files (409 `files_move_crosses_config`), and a Drive path never takes their names at its top level, in any case (409 `files_reserved_name_taken`, `folders`).';
const PathQuery = z.object({ path: z.string().optional() });

function fail(
  status: DriveStorageStatus,
  message: string,
  code?: string,
  detail?: DriveLimitDetail | { folders: string[] },
  retryAfterSeconds?: number,
): never {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (retryAfterSeconds !== undefined) headers['retry-after'] = String(retryAfterSeconds);
  throw new HTTPException(status, {
    message,
    // A limit refusal names its limit and numbers beside `code` (drives/limits.ts).
    res: new Response(JSON.stringify({ error: true, message, status, ...(code ? { code } : {}), ...(detail ?? {}) }), {
      status,
      headers,
    }),
  });
}

function callerId(c: DriveContext): string {
  const userId = c.get('userId');
  if (!userId) fail(403, 'Files require a signed-in user');
  return userId;
}

type LoadedProject = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

/** The project as the caller may use it, or null: the loader answers a refusal with its own 403. */
async function projectFor(c: DriveContext, projectId: string, action: 'read' | 'session' | 'write'): Promise<LoadedProject | null> {
  try {
    return await loadProjectForUser(c, projectId, action);
  } catch (err) {
    if (err instanceof HTTPException && (err.status === 403 || err.status === 404)) return null;
    throw err;
  }
}

/** Project access as a yes or no. */
async function mayUseProject(c: DriveContext, projectId: string, action: 'read' | 'session' | 'write') {
  return !!(await projectFor(c, projectId, action));
}

interface Caller {
  drive: DriveRow;
  /** The project row and the request's actor, as the read gate loaded them. */
  project: LoadedProject;
  userId: string;
  subject: FolderSubject;
  grants: FolderGrant[];
  /** The caller's own folder; null for a session that reaches only its own folders. */
  personalFolder: string | null;
  /** Set for a session token outside its person's own private session (`sessionCallerOn`). */
  session?: { principalId: string; agentName: string };
}

// replica-local: one entry per in-flight request, dropped with the request.
const sessionScopes = new WeakMap<Request, { sessionId: string; session: SessionFacts }>();

/**
 * The name each person's own folder lists under: their display name, else
 * their email, else the folder's handle. Owners come from the folder's
 * system grant (the one Kortix made for its person).
 */
async function personalFolderNames(grants: readonly FolderGrant[], paths: readonly string[]): Promise<Map<string, string>> {
  const owners = new Map<string, string>();
  for (const g of grants) {
    if (g.source === 'system' && g.principalType === 'user' && personalFolderOf(g.path) === g.path && paths.includes(g.path)) owners.set(g.path, g.principalId);
  }
  const people = await resolveUserIdentities([...owners.values()]);
  const names = new Map<string, string>();
  for (const [path, userId] of owners) {
    const who = people.get(userId);
    const name = who?.displayName?.trim() || who?.email || null;
    if (name) names.set(path, name);
  }
  return names;
}

/** The person behind the request on `drive` (`driveSubjectFor`), after the HTTP refusals. */
async function callerOn(c: DriveContext, drive: DriveRow): Promise<Caller> {
  const userId = callerId(c);
  const projectId = drive.projectId!;
  const project = await projectFor(c, projectId, 'read');
  if (!project) fail(404, 'Files not found');
  const scoped = sessionScopes.get(c.req.raw);
  if (scoped) return sessionCallerOn(drive, project, userId, scoped.sessionId, scoped.session);
  const bound = callerKortixSessionId(c);
  const actor = await actorFor(c, drive.accountId);
  const human = isHumanCaller({ credentialKind: actor?.credential.kind, boundSessionId: bound });
  // The project folder follows the rights the repository routes ask of this credential.
  const projectRights = (action: ProjectFolderRight) => projectCapabilityAllowed(c, userId, drive.accountId, projectId, action);
  return {
    drive,
    project,
    ...(await driveSubjectFor(
      drive,
      userId,
      (action) => mayUseProject(c, projectId, action),
      bound,
      human,
      () => usableDriveAgents(actor ?? null, projectId),
      projectRights,
      // With `kortix_bot` on, writing agents is the key to write every primary agent's own folder.
      () => mayWriteConfigPath('agents', (action) => projectCapabilityAllowed(c, userId, drive.accountId, projectId, action)),
    )),
  };
}

/**
 * A session outside its person's own private session (shared, chat,
 * scheduled, triggered): exactly the folders it mounts, at the mount's level,
 * with no slot limit (as `kortix search` reads them). Its person's folders and
 * an admin's reach never count. Every stored grant stays in `grants`, reaching
 * nobody here, so a move or delete still sees a shared folder and asks for
 * `manage`, which a session never has.
 */
async function sessionCallerOn(drive: DriveRow, project: LoadedProject, userId: string, sessionId: string, session: SessionFacts): Promise<Caller> {
  const projectId = drive.projectId!;
  if (session.projectId !== projectId) fail(404, 'Files not found');
  const [plan, grants, privateChannelFolders] = await Promise.all([
    planSessionDrives({
      accountId: drive.accountId,
      projectId,
      sessionId,
      bootingUserId: null,
      agentName: session.agentName,
      slots: Number.MAX_SAFE_INTEGER,
    }),
    listFolderGrants(drive),
    projectPrivateChannelFolders(projectId),
  ]);
  const principalId = `session:${sessionId}`;
  const reach: FolderGrant[] = plan.mounts.map((m) => ({
    path: m.path,
    level: m.readOnly ? 'read' : 'write',
    principalType: 'agent',
    principalId,
    source: 'system',
  }));
  return {
    drive,
    project,
    userId,
    grants: [...grants, ...reach],
    personalFolder: null,
    subject: { agentIds: new Set([principalId]), admin: false, privateChannelFolders, projectFolderMade: plan.projectFolderMade, pathAccess: plan.pathAccess },
    session: { principalId, agentName: session.agentName },
  };
}

/** An admin opened `path` in another person's own folder: the owner sees it, and the audit log has it. */
function noteAdminOpen(caller: Caller, path: string, level: FolderAccess | FolderLevel): void {
  const folder = adminOnlyPersonalFolder(path, caller.grants, caller.subject);
  if (!folder) return;
  void noteAdminFolderAccess({
    driveId: caller.drive.driveId,
    accountId: caller.drive.accountId,
    projectId: caller.drive.projectId!,
    folder,
    path,
    adminUserId: caller.userId,
    level,
  });
}

async function loadDrive(c: DriveContext): Promise<Caller> {
  const driveId = c.req.param('driveId') ?? '';
  const drive = isUuid(driveId) ? await getDrive(driveId) : null;
  if (!drive || drive.kind !== 'project' || !drive.projectId) fail(404, 'Files not found');
  // A project-bound token (a session's) reaches only its own project's drive.
  const tokenProjectId = c.get('tokenProjectId');
  if (tokenProjectId && tokenProjectId !== drive.projectId) fail(404, 'Files not found');
  return callerOn(c, drive);
}

/** The caller's access at `path`; 404 for a path they may not see, 403 when they see it but need more. */
function need(caller: Caller, path: string, level: FolderLevel): FolderAccess {
  const access = folderAccess(path, caller.grants, caller.subject);
  if (caller.session) needInSession(caller.session.agentName, path, access, level, folderVisible(path, caller.grants, caller.subject));
  if (!folderVisible(path, caller.grants, caller.subject)) fail(404, 'File or folder not found');
  if (!folderAccessAtLeast(access, level)) {
    if (level === 'manage') fail(403, 'You cannot change who has access to this folder', SHARE_NEEDS_MANAGE);
    if (level === 'write') fail(403, 'You can only view this folder', LEVEL_INSUFFICIENT);
    fail(403, 'You cannot open this folder');
  }
  noteAdminOpen(caller, path, level);
  return access;
}

/**
 * {@link need} for a session that reaches only its own folders. The message
 * names the fix (add the folder to the agent) and is the same for every path
 * the session does not reach, so it says nothing about what exists there.
 */
function needInSession(agentName: string, path: string, access: FolderAccess, level: FolderLevel, visible: boolean): void {
  if (level === 'manage' && access !== 'manage') {
    fail(403, 'A session cannot change who has access to a folder. Ask a project admin to change it in Drive.', 'session_cannot_share');
  }
  if (folderAccessAtLeast(access, level)) return;
  if (access === 'none' && !visible) {
    fail(
      404,
      `This session does not reach ${path}. A shared, chat or scheduled session reaches only the folders added to its agent "${agentName}" and its thread's folder. ` +
        `A project admin adds the folder in Drive (Share → agent "${agentName}") or runs \`kortix drive share <folder> --agent ${agentName} [--write]\` in their own session.`,
      'folder_not_granted_to_agent',
    );
  }
  if (level === 'write' && access === 'read') {
    fail(
      403,
      `This session can only read ${path}: agent "${agentName}" has read access. A project admin gives it write access in Drive or with \`kortix drive share <folder> --agent ${agentName} --write\`.`,
      'folder_read_only_for_agent',
    );
  }
}

/**
 * The folders shared with the caller, outside their own folder, top-most
 * only: each one granted to an agent they may use (a shared Drive) and, with
 * `path_access` on, each one shared with them or a team of theirs (a
 * `manual` grant `listFolderGrants` counts, Drive-style Access Plan A2.6).
 * Never a folder Kortix made for them (`system`: a private channel's, a
 * Space's, a Bot's), which has its own place in the tree. A session-bound
 * credential has no share with its person (`driveSubjectFor`, AD12).
 */
function sharedDrivesOf(caller: Caller): Array<{ path: string; access: FolderAccess }> {
  const paths = new Set<string>();
  const { userId, groupIds, agentIds } = caller.subject;
  for (const g of countingGrants(caller)) {
    const viaAgent = g.principalType === 'agent' && grantReaches(g, { agentIds });
    const viaShare = g.principalType !== 'agent' && g.source === 'manual' && grantReaches(g, { userId, groupIds });
    if (!viaAgent && !viaShare) continue;
    if (caller.personalFolder && pathWithinFolder(g.path, caller.personalFolder)) continue;
    paths.add(g.path);
  }
  return [...paths]
    .filter((p) => ![...paths].some((other) => other !== p && pathWithinFolder(p, other)))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((path) => ({ path, access: levelAt(caller, path) }));
}

/**
 * What the caller may do at `path` in Files: the Files level of `pathLevel`
 * (iam/path-access.ts) over the caller's grants and subject. With
 * `path_access` on, a share with the person counts there (`driveSubjectFor`).
 */
function levelAt(caller: Pick<Caller, 'grants' | 'subject'>, path: string): FolderAccess {
  return pathLevel({ files: { grants: caller.grants, subject: caller.subject } }, 'files', path);
}

/** The project's private channel folders, as the caller's folder rules know them. */
function privateFolders(caller: Pick<Caller, 'subject'>): PrivateChannelFolders {
  return caller.subject.privateChannelFolders ?? NO_PRIVATE_CHANNEL_FOLDERS;
}

/**
 * The caller's grants that count (`grantCounts`): for a reader that walks the
 * grants itself instead of asking `folderAccess`. A move, a delete and an
 * unshare still read every stored grant in `caller.grants`.
 */
function countingGrants(caller: Pick<Caller, 'grants' | 'subject'>): FolderGrant[] {
  return caller.grants.filter((g) => grantCounts(g, caller.subject.projectFolderMade, caller.subject.pathAccess));
}

/** Folders that hold the tree together: never moved, deleted or renamed. */
function structural(path: string, caller: Caller): boolean {
  return (
    path === '/' ||
    path === USERS_DIR ||
    // `/Channels` and `/Spaces` hold the tree together only while they hold a reserved folder.
    reservedRootInUse(path, privateFolders(caller)) ||
    personalFolderOf(path) === path ||
    privateChannelFolderOf(path, privateFolders(caller)) === path ||
    path === caller.personalFolder ||
    // The project folder the import made, and its memory and apps folders; what is in them follows its access.
    (!!caller.subject.projectFolderMade && PROJECT_FOLDER_STRUCTURE.includes(path))
  );
}

/** The project folder holds no stored grant: who reaches it follows repository access (drives/project-folder.ts). */
const PROJECT_FOLDER_NOT_SHAREABLE = 'project_folder_not_shareable';

/**
 * 403: changing who reaches a path needs manage there. Sharing, stopping a
 * share, and moving or deleting a shared folder; a config path takes the
 * same code. The body is otherwise as before the code (`error`, `message`,
 * `status`).
 */
const SHARE_NEEDS_MANAGE = 'share_needs_manage';

/**
 * 409: a person or a team named on `/Project` or a path in it while
 * `path_access` is on. Its people's access is their repository access
 * (A2.7); a share would outrank it. An agent is still shared there.
 */
const PROJECT_FOLDER_FOLLOWS_REPOSITORY = 'project_folder_follows_repository';

/**
 * 403: a Files write where the caller only reads (the name `@kortix/sdk`
 * gives it, `DRIVE_ACCESS_REFUSAL_CODES`). The body is otherwise as before
 * the code (`error`, `message`, `status`).
 */
const LEVEL_INSUFFICIENT = 'level_insufficient';

function drivePath(raw: string | undefined, opts: { allowRoot: boolean }): string {
  const path = normalizeDrivePath(raw);
  if (!path || (!opts.allowRoot && path === '/')) fail(400, 'Invalid path');
  return path;
}

async function withStorage<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof DriveStorageError) fail(err.status, err.message, err.code, err.detail, err.retryAfterSeconds);
    throw err;
  }
}

const notFound = (): never => fail(404, 'File or folder not found');

/** One raw request body over 64 MiB: the SDK sends such a file in 1 MiB blocks instead. */
const bodyTooLarge = (requested: number): never =>
  fail(413, `One upload request carries at most ${MAX_DRIVE_UPLOAD_BYTES / 1024 / 1024} MB. Send a larger file with the block upload (POST …/files/upload).`, 'payload_too_large', {
    limit: 'request_bytes',
    max: MAX_DRIVE_UPLOAD_BYTES,
    requested,
  });

/** The size of the file a write replaces, 0 when there is none: an overwrite frees what it replaces. */
async function existingFileSize(drive: DriveRow, path: string): Promise<number> {
  return readDriveVolume(
    drive,
    async (volume) => {
      try {
        const stat = await statVolumeFile(volume, path);
        return stat.type === 'file' ? stat.size : 0;
      } catch (err) {
        if (err instanceof DriveStorageError && err.status === 404) return 0;
        throw err;
      }
    },
    () => 0,
  );
}

/** The file's current version, as the download's ETag names it; null when there is no file. */
async function currentFileVersion(drive: DriveRow, path: string): Promise<string | null> {
  return readDriveVolume(
    drive,
    async (volume) => {
      try {
        const res = await readVolumeFile(volume, path);
        await res.body?.cancel().catch(() => undefined);
        return res.headers.get('etag');
      } catch (err) {
        if (err instanceof DriveStorageError && err.status === 404) return null;
        throw err;
      }
    },
    () => null,
  );
}

/**
 * The version a save that names `ifMatch` writes on: `ifMatch` itself, or the
 * current version when a mounted session only re-committed the same bytes
 * (`drives/same-bytes-write.ts`). Null: the file changed since, or is gone.
 */
async function baseFor(drive: DriveRow, path: string, ifMatch: string): Promise<string | null> {
  return readDriveVolume(drive, (volume) => baseOnLive(() => currentFileVersion(drive, path), volumeSameBytesStore(volume), path, ifMatch), () => null);
}

const baseName = (p: string) => p.split('/').filter(Boolean).pop() ?? '';
const parentOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';

/** The agents a project declares. Best effort. */
async function projectAgentNames(projectId: string): Promise<string[]> {
  try {
    const { listProjectAgents } = await import('../channels/slack/selection');
    return (await listProjectAgents(projectId)).map((a) => a.name);
  } catch (err) {
    logger.warn('[drives] reading the project agents failed:', { error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

// ─── The config in the Files tree (`path_access` on; projects/config-tree.ts) ───

/**
 * The config tree of the caller's workspace (`/Agents`, `/Skills`,
 * `/Config`), or null: `path_access` is off (read from the loaded row, no
 * query) or the config volume does not serve the workspace.
 */
async function configTreeOf(c: DriveContext, caller: Caller): Promise<ConfigTree | null> {
  const { row, actor } = caller.project;
  // IAM's answers as the raw config routes ask them: an agent session's repository gate runs for the repository actions.
  const may = (action: string) => projectCapabilityAllowed(c, caller.userId, row.accountId, row.projectId, action);
  return loadConfigTree(row, {
    actor,
    fileRead: () => may(PROJECT_ACTIONS.PROJECT_FILE_READ),
    may,
    repository: () => agentSessionWorkspaceAllowsRepository(c, row.accountId, row.projectId),
  });
}

/**
 * A read in a config tree folder by an agent session whose workspace has no
 * repository access: the raw config routes' 403
 * `session_repository_access_denied`, with their body. Nothing for any other
 * caller.
 */
async function configTreeReadGate(c: DriveContext, caller: Caller, tree: ConfigTree): Promise<void> {
  if (!tree.repository) await assertAgentSessionWorkspaceAllowsRepository(c, caller.project.row.accountId, caller.project.row.projectId);
}

/** One entry of a Files listing (`DriveEntrySchema`). */
interface FilesEntry {
  path: string;
  name: string;
  type: 'file' | 'dir' | 'symlink';
  size: number;
  mtime: number;
  access: FolderAccess;
  shared?: boolean;
}

/**
 * `GET …/files?path=/Agents` while Bot folders share it (decision AD36): the
 * config tree's definitions at the caller's config level, and the Bot
 * folders the caller sees on the Drive ({@link botFolderEntries}), in byte
 * order, one entry per path. `access` is the config level at `/Agents` (a
 * new definition's). Neither seen: the config tree's own answer (an agent
 * session without repository access: 403; else 404).
 */
async function agentsFolderListing(c: DriveContext, caller: Caller, tree: ConfigTree): Promise<{ access: FolderAccess; entries: FilesEntry[] }> {
  const [config, bots] = await Promise.all([tree.repository ? withStorage(() => listConfigTreeFolder(tree, AGENTS_DIR)) : null, botFolderEntries(caller)]);
  if (!config && bots.length === 0) {
    await configTreeReadGate(c, caller, tree);
    notFound();
  }
  const entries = new Map<string, FilesEntry>();
  for (const e of [...bots, ...(config?.entries ?? [])]) entries.set(e.path, e);
  return { access: config?.access ?? 'none', entries: [...entries.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) };
}

/**
 * The Bot folders in the Drive's `/Agents` that the caller sees (AD36),
 * under the Drive's rules (the grants Kortix computes for an agent's own
 * folder, `agentFolderGrants`; admins; folder grants): a folder on the volume
 * whose name is a Bot folder's (drives/reserved-names.ts `botFolderOf`), or
 * one that exists only as a grant so far (an agent's own folder before its
 * first write). A file or another folder in `/Agents` is never listed. One
 * listing of `/Agents`, only for a caller who sees it.
 */
async function botFolderEntries(caller: Caller): Promise<FilesEntry[]> {
  const { drive, grants, subject } = caller;
  if (!folderVisible(AGENTS_DIR, grants, subject)) return [];
  const counting = countingGrants(caller);
  const listed = await withStorage(() => readDriveVolume(drive, (volume) => listAgentsDir(volume), () => []));
  const folders = new Map<string, { size: number; mtime: number }>();
  for (const e of listed) if (e.type === 'dir' && botFolderOf(e.path) === e.path) folders.set(e.path, { size: Number(e.size ?? 0), mtime: Number(e.mtime ?? 0) });
  for (const g of counting) {
    const folder = botFolderOf(g.path);
    if (folder && !folders.has(folder)) folders.set(folder, { size: 0, mtime: 0 });
  }
  const shared = new Set(counting.filter((g) => g.source !== 'system').map((g) => g.path));
  return [...folders]
    .filter(([path]) => folderVisible(path, grants, subject))
    .map(([path, at]) => ({ path, name: baseName(path), type: 'dir' as const, ...at, access: levelAt(caller, path), ...(shared.has(path) ? { shared: true } : {}) }));
}

/**
 * The Files root with the config tree: the Drive's entries without the
 * config tree's top folders, then those the caller sees
 * (`configTreeTopEntries`). While Bot folders share `/Agents` (AD36), a
 * caller who sees a Bot folder there but no definition still finds `/Agents`
 * (the Drive's entry, at the config level `none`).
 */
function rootWithConfigTree(caller: Caller, tree: ConfigTree, listed: FilesEntry[]): FilesEntry[] {
  const tops = configTreeTopEntries(tree);
  const bots =
    botFoldersInAgents(caller.project.row.metadata) && !tops.some((e) => e.path === AGENTS_DIR)
      ? listed.filter((e) => e.path === AGENTS_DIR && e.type === 'dir').map((e) => ({ ...e, access: 'none' as const }))
      : [];
  return [...listed.filter((e) => !CONFIG_TREE_FOLDERS.includes(e.path)), ...bots, ...tops];
}

/**
 * The writer of a config tree write, or the answer `POST /config/changes`
 * gives where it refuses one (projects/routes/config-versions.ts
 * `forWrite`), with its status and body: its read right
 * (`project.file.read`, with an agent session's repository gate: 403; or a
 * config grant at read or above on the config path of every tree path of
 * `paths`, S4 `ConfigRequestPaths`, as that route takes one), then a
 * person's direct save without `project.gitops.push` (403). Asked before
 * every check of the tree, as that route asks it before its own. Under an
 * act-as grant: 403 `impersonation_invalid` first, as that route answers.
 */
async function configTreeWriterFor(c: DriveContext, caller: Caller, tree: ConfigTree, paths: readonly string[]): Promise<ConfigTreeWriter | Response> {
  // Act-as never saves the config: the projects routes that write it are refused for a grant (shared/impersonation.ts),
  // and so is every Files write in the config tree, with the same 403 `impersonation_invalid`, before any check.
  if (getImpersonationContext()) throw impersonationDeniedError();
  const { row } = caller.project;
  // The config path each tree path stands on (a folder's: a grant on it covers every file below). One that names none
  // (`/Config` itself, a path no config path maps to) takes no grant: IAM's read right decides.
  const configPaths = paths.map((path) => configTreeSource(path, tree.access.root));
  const request = configPaths.every((path): path is string => !!path) ? { row, paths: configPaths } : undefined;
  await assertProjectCapability(c, caller.userId, row.accountId, row.projectId, PROJECT_ACTIONS.PROJECT_FILE_READ, undefined, request);
  const gate = await configTreeWriter(tree, configTreeRequest(c));
  return gate.ok ? gate.writer : configTreeAnswer(c, gate.refused, () => notFound());
}

/** {@link configTreeOf} when Files path `path` is in a config tree folder ({@link configFolderAt}); null for every other path, with no query. */
async function configTreeAt(c: DriveContext, caller: Caller, path: string): Promise<ConfigTree | null> {
  return configFolderAt(caller, path) ? configTreeOf(c, caller) : null;
}

/**
 * The config tree folder that holds Files path `path` (exact case), or null:
 * the path is the Drive's. While Bot folders share `/Agents` (`kortix_bot`
 * on, decision AD36), only `/Agents` itself and a definition directly in it
 * (`<name>.yaml`) are the config tree's there; every other path below it is
 * the Drive's (drives/reserved-names.ts `agentsDrivePath`). Reads the loaded
 * row: no query.
 */
function configFolderAt(caller: Caller, path: string): string | null {
  const folder = configTreeFolderOf(path);
  return folder && agentsDrivePath(path) && botFoldersInAgents(caller.project.row.metadata) ? null : folder;
}

/** A path the share routes send to the config grants: `path_access` on and a config tree path the Drive does not keep (AD36, {@link configFolderAt}). */
function configSharePath(caller: Caller, path: string): boolean {
  return caller.subject.pathAccess === true && isConfigTreePath(path) && !(agentsDrivePath(path) && botFoldersInAgents(caller.project.row.metadata));
}

/** What the write path reads of this request beyond the actor, as `POST /config/changes` reads it. */
function configTreeRequest(c: DriveContext): ConfigTreeRequest {
  return {
    authType: (c.get('authType') as string | undefined) ?? '',
    sessionPrincipal: isProjectSessionPrincipal(c),
    agentGrant: getAgentGrant(c),
    sessionId: callerKortixSessionId(c),
    onBehalfOfUserId: c.get('onBehalfOfUserId') as string | null | undefined,
    claimAnswer: () => claimRequestAnswer(c),
  };
}

/**
 * The answer of a config tree write: the tree's refusal as Files answers
 * its own; else the write path's answer unchanged (a refusal with its body,
 * a change held for a person: 202 with its body); a save answers `saved`
 * of the new version's id.
 */
function configTreeAnswer(c: DriveContext, result: ConfigTreeWrite, saved: (version: string) => Response): Response {
  if (!result.ok) fail(result.refusal.status, result.refusal.message, result.refusal.code);
  const { answer } = result;
  if (!answer.ok) return c.json(answer.body, answer.status);
  if (answer.status === 202) return c.json(answer.body, 202);
  return saved((answer.body as { version: { id: string } }).version.id);
}

/**
 * `PUT …/files/content` in the config tree: the body (UTF-8 text) saved
 * whole through the write path, on the version `If-Match` names (the ETag
 * of the download: a path changed since then answers the write path's 409
 * `config_conflict`), else on the head this request read.
 */
async function saveConfigTreeFile(c: DriveContext, caller: Caller, tree: ConfigTree, path: string): Promise<Response> {
  const writer = await configTreeWriterFor(c, caller, tree, [path]);
  if (writer instanceof Response) return writer;
  const declared = Number(c.req.header('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > MAX_DRIVE_UPLOAD_BYTES) bodyTooLarge(declared);
  const body = new Uint8Array(await c.req.arrayBuffer());
  if (body.byteLength > MAX_DRIVE_UPLOAD_BYTES) bodyTooLarge(body.byteLength);
  const ifMatch = c.req.header('if-match');
  const base = ifMatch ? bareVersion(ifMatch) : undefined;
  if (base !== undefined && !isVolumeVersion(base)) fail(409, FILE_CHANGED_MESSAGE, 'file_changed');
  const saved = await writeConfigTreeFile(tree, path, body, { writer, ...(base ? { base } : {}), deadline: requestDeadlineSignal(c) });
  return configTreeAnswer(c, saved, (version) => {
    c.header('etag', `"${version}"`);
    return c.json({ path, size: body.byteLength, version: `"${version}"` });
  });
}

/**
 * 409 `files_reserved_name_taken` (decision AD30, drives/reserved-names.ts):
 * while the config tree shows, a Drive route does not create, rename, move
 * or share into a top-level name it takes, in any case. While Bot folders
 * share `/Agents` (AD36), a path below it is the Drive's when it is in a Bot
 * folder; the entry directly in `/Agents` it would make otherwise is named
 * (`file`: a file at `path`, so a Bot folder's own place takes none). Reads
 * nothing for any other path.
 */
async function refuseReservedName(caller: Caller, path: string, kind: 'file' | 'folder' = 'folder'): Promise<void> {
  const name = reservedDriveName(path);
  if (!name || !(await configTreeShown(caller.project.row))) return;
  if (agentsDrivePath(path) && botFoldersInAgents(caller.project.row.metadata)) {
    const stray = strayAgentsEntry(path, kind);
    if (stray) fail(409, strayAgentsMessage(stray), FILES_RESERVED_NAME_CODE, { folders: [stray] });
    return;
  }
  fail(409, reservedNameMessage([name]), FILES_RESERVED_NAME_CODE, { folders: [name] });
}

/**
 * While Bot folders share `/Agents` (AD36), a Bot folder's own place
 * (`/Agents/<agent>`) takes a folder only: a move of a file there answers
 * 409 `files_reserved_name_taken`, naming it. One stat of `from`, only for
 * such a destination.
 */
async function refuseFileAsBotFolder(caller: Caller, from: string, to: string): Promise<void> {
  if (botFolderOf(to) !== to || !botFoldersInAgents(caller.project.row.metadata) || !(await configTreeShown(caller.project.row))) return;
  const stat = await withStorage(() => readDriveVolume(caller.drive, (volume) => statVolumeFile(volume, from), notFound));
  if (stat.type !== 'dir') fail(409, strayAgentsMessage(to), FILES_RESERVED_NAME_CODE, { folders: [to] });
}

/** 409 `files_move_crosses_config`: a move between the config tree and the Drive, while the config tree shows. */
async function refuseMoveAcrossConfig(caller: Caller, from: string, to: string): Promise<void> {
  if (!configFolderAt(caller, from) === !configFolderAt(caller, to) || !(await configTreeShown(caller.project.row))) return;
  fail(
    409,
    `${CONFIG_TREE_FOLDERS.join(', ')} hold the workspace config, which keeps its own versions: nothing moves between them and the rest of Files. Copy the file instead.`,
    'files_move_crosses_config',
  );
}

export const drivesApp = makeOpenApiApp<AppEnv>();

drivesApp.use('*', combinedAuth);
// A sandbox token names no person, so it has no folder access to act with.
drivesApp.use('*', rejectSandboxTokens);
// A session token acts as the person who started the session in their own
// private session; in any other session it reaches only the folders the
// session mounts (`sessionFilesScope`, `sessionCallerOn`).
drivesApp.use('*', async (c, next) => {
  const sessionId = c.get('sessionId');
  if (c.get('authType') === 'pat' && sessionId) {
    const found = await sessionFilesScopeFor(sessionId, c.get('userId') ?? null);
    if (!found) fail(403, 'Only a session a person started can use Files');
    if (found.scope === 'session') sessionScopes.set(c.req.raw, { sessionId, session: found.session });
  }
  await next();
});

// GET /v1/drives?projectId=
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/',
    operationId: 'drives.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'The project’s Files',
    description: 'Creates the project’s drive and the caller’s own folder (`/Users/<name>`) on first use.',
    ...auth,
    request: { query: z.object({ projectId: z.string() }) },
    responses: { 200: json(z.object({ drives: z.array(DriveSchema) }), 'Files'), ...errors(401, 403, 404) },
  }),
  async (c) => {
    const projectId = c.req.query('projectId');
    if (!projectId || !isUuid(projectId)) fail(400, 'projectId is required');
    const tokenProjectId = c.get('tokenProjectId');
    if (tokenProjectId && tokenProjectId !== projectId) fail(404, 'Project not found');
    const loaded = await loadProjectForUser(c, projectId, 'read');
    if (!loaded) fail(404, 'Project not found');
    const drive = await ensureProjectDrive(loaded.row.accountId, projectId);
    const caller = await callerOn(c, drive);
    const [stats, conflicts, limits] = await Promise.all([
      driveStats(drive),
      openConflictRows(drive.driveId),
      driveLimitsFor(drive.accountId).catch(() => null),
    ]);
    const visible = conflicts.filter((r) => levelAt(caller, r.path) !== 'none');
    return c.json({
      drives: [
        {
          ...toDriveJson(drive, {
            access: levelAt(caller, '/'),
            personalFolder: caller.personalFolder,
            openConflicts: visible.length,
            stats,
            limitBytes: limits?.projectBytes ?? null,
          }),
          sharedWithMe: sharedDrivesOf(caller),
          sharedDrives: await sharedDrivesOn(drive.projectId!),
        },
      ],
    });
  },
);

// ─── Usage and limits ─────────────────────────────────────────────────────

const DriveLimitsSchema = z
  .object({
    /** What this project's Files may hold; null = no Kortix limit (Platinum's still applies). */
    projectBytes: z.number().nullable(),
    /** What all the account's projects' Files may hold together; null = no limit. */
    accountBytes: z.number().nullable(),
    /** The largest one file. */
    fileBytes: z.number(),
    /** One raw upload request (`PUT …/files/content`); the block upload takes larger files. */
    requestBytes: z.number(),
    /** The largest folder a session mounts. */
    folderMountBytes: z.number(),
    /** Folders one session mounts at most. */
    mountsPerSession: z.number(),
  })
  .openapi('DriveLimits');

const DriveFolderUsageSchema = z
  .object({
    path: z.string(),
    bytes: z.number(),
    /** False when storage stopped before the end of the folder: `bytes` is then a floor. */
    complete: z.boolean(),
    /** `near_limit` from 80 % of `folderMountBytes`; `over_limit` past it: sessions cannot mount the folder. */
    state: z.enum(['ok', 'near_limit', 'over_limit']),
  })
  .openapi('DriveFolderUsage');

const DriveUsageSchema = z
  .object({
    driveId: z.string(),
    projectId: z.string(),
    /** What the project's Files hold now; null when storage could not say. */
    usedBytes: z.number().nullable(),
    fileCount: z.number().nullable(),
    limits: DriveLimitsSchema,
    /** The account's Files across its projects, when the account has a limit. */
    account: z.object({ usedBytes: z.number(), limitBytes: z.number(), complete: z.boolean() }).nullable(),
    /** The folders the caller can see that sessions mount, each against the folder-mount cap. */
    folders: z.array(DriveFolderUsageSchema),
  })
  .openapi('DriveUsage');

const LimitsShape = (l: Awaited<ReturnType<typeof driveLimitsFor>>) => ({
  projectBytes: l.projectBytes,
  accountBytes: l.accountBytes,
  fileBytes: l.fileBytes,
  requestBytes: l.requestBytes,
  folderMountBytes: l.folderMountBytes,
  mountsPerSession: l.mountsPerSession,
});

// GET /v1/drives/usage?account_id=
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/usage',
    operationId: 'drives.usage.list',
    'x-kortix-action': 'billing.read',
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Files storage of an account, per project',
    description:
      'The account’s total Files storage against the plan’s limits, and what each project the caller may read holds. Needs `billing.read` on the account (`account_id`, else the caller’s own); a project the caller cannot read is counted in the total but not listed.',
    ...auth,
    request: { query: z.object({ account_id: z.string().optional() }) },
    responses: {
      200: json(
        z.object({
          accountId: z.string(),
          usedBytes: z.number(),
          /** False when storage could not say what some project holds. */
          complete: z.boolean(),
          limits: DriveLimitsSchema,
          projects: z.array(
            z.object({ projectId: z.string(), name: z.string(), driveId: z.string(), usedBytes: z.number().nullable(), fileCount: z.number().nullable() }),
          ),
        }),
        'Files storage',
      ),
      ...errors(401, 403),
    },
  }),
  async (c) => {
    const { resolveBillingReadAccountId } = await import('../billing/http-require-billing-write');
    const accountId = await resolveBillingReadAccountId(c);
    // billing.read shows the account's total, not every project's name: the
    // rows are the projects the caller may read (owners and admins: all), as
    // the account cost rollup does (router/routes/usage.ts).
    const [limits, usage, accessible] = await Promise.all([
      driveLimitsFor(accountId),
      accountDriveUsage(accountId),
      actorOf(c, accountId).then((actor) => listAccessible(actor, PROJECT_ACTIONS.PROJECT_READ, 'project')),
    ]);
    const visible = usage.projects.filter((p) =>
      accessible.mode === 'all' ? true : accessible.mode === 'allow_only' ? accessible.allowed.has(p.projectId) : false,
    );
    const names = await projectNames(visible.map((p) => p.projectId));
    return c.json({
      accountId,
      usedBytes: usage.usedBytes,
      complete: usage.complete,
      limits: LimitsShape(limits),
      projects: visible
        .map((p) => ({ ...p, name: names.get(p.projectId) ?? '' }))
        .sort((a, b) => (b.usedBytes ?? 0) - (a.usedBytes ?? 0)),
    });
  },
);

// GET /v1/drives/:driveId/usage
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/usage',
    operationId: 'drives.usage.get',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'What the project’s Files hold, and their limits',
    description:
      'The project’s Files against its plan’s limits (one file, one folder a session mounts, the project, the account), and each folder the caller can see that sessions mount, so a folder near the folder-mount cap shows before a session fails to mount it.',
    ...auth,
    request: { params: DriveParams },
    responses: { 200: json(DriveUsageSchema, 'Usage'), ...errors(401, 403, 404) },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const drive = caller.drive;
    const limits = await driveLimitsFor(drive.accountId);
    const candidates = [...new Set([caller.personalFolder, ...countingGrants(caller).map((g) => g.path)])].filter(
      (p): p is string => !!p && p !== '/' && p !== USERS_DIR && levelAt(caller, p) !== 'none',
    );
    const [usage, account, sizes] = await Promise.all([
      driveVolumeUsage(drive),
      limits.accountBytes === null ? Promise.resolve(null) : accountDriveUsage(drive.accountId),
      driveFolderSizes(drive, candidates),
    ]);
    const folders = [...sizes.values()]
      .map((f) => ({
        ...f,
        state:
          f.bytes > limits.folderMountBytes
            ? ('over_limit' as const)
            : f.bytes >= limits.folderMountBytes * FOLDER_MOUNT_WARN_RATIO
              ? ('near_limit' as const)
              : ('ok' as const),
      }))
      .sort((a, b) => b.bytes - a.bytes);
    return c.json({
      driveId: drive.driveId,
      projectId: drive.projectId ?? '',
      usedBytes: usage?.usedBytes ?? null,
      fileCount: usage?.fileCount ?? null,
      limits: LimitsShape(limits),
      account:
        account && limits.accountBytes !== null
          ? { usedBytes: account.usedBytes, limitBytes: limits.accountBytes, complete: account.complete }
          : null,
      folders,
    });
  },
);

// GET /v1/drives/:driveId/files
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/files',
    operationId: 'drives.files.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'List a folder',
    description: 'Only what the caller may see. Folders shared with the caller appear even before anything was written to them.' + CONFIG_TREE_DOC,
    ...auth,
    request: { params: DriveParams, query: PathQuery },
    responses: { 200: json(z.object({ entries: z.array(DriveEntrySchema), access: AccessSchema }), 'Folder entries'), ...errors(400, 401, 404, 503) },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const { drive, grants, subject } = caller;
    // A folder that exists only as a grant, and the shared badge, follow the grants that count.
    const counting = countingGrants(caller);
    const path = drivePath(c.req.query('path'), { allowRoot: true });
    // With `path_access` on, the config tree folders list the config volume's head at the caller's level.
    const tree = path === '/' ? await configTreeOf(c, caller) : await configTreeAt(c, caller, path);
    if (tree && path !== '/') {
      // One `/Agents` (AD36): the definitions and the Bot folders the caller sees on the Drive.
      if (path === AGENTS_DIR && botFoldersInAgents(caller.project.row.metadata)) return c.json(await agentsFolderListing(c, caller, tree));
      await configTreeReadGate(c, caller, tree);
      const listed = await withStorage(() => listConfigTreeFolder(tree, path));
      return listed ? c.json(listed) : notFound();
    }
    // A folder on the way to one the caller may read opens for traversal even
    // without access of its own (`/Users` for someone with a share in another
    // person's folder). The visibility filter below lists only the entries on
    // that way, never the folder's other contents.
    if (path !== '/' && !folderVisible(path, grants, subject)) notFound();
    noteAdminOpen(caller, path, 'read');
    const raw = await withStorage(() =>
      readDriveVolume(
        drive,
        (volume) =>
          listVolumeFiles(volume, path, false).catch((err) => {
            // A person's own folder, or a shared one, before its first write.
            if (err instanceof DriveStorageError && err.status === 404 && err.code !== 'volume_not_found' && folderKnownToTree(path, counting)) {
              return [];
            }
            throw err;
          }),
        () => [],
      ),
    );
    const entries = raw
      .filter((e) => !(e.type === 'file' && baseName(e.path) === FOLDER_MARKER && Number(e.size) === 0))
      .filter((e) => !(e.type === 'dir' && e.path === '/lost+found'))
      // Kortix's own bookkeeping (the fold job's markers) is not a folder of anyone's.
      .filter((e) => !e.path.startsWith('/.kortix'))
      .map((e) => ({ path: e.path, name: baseName(e.path), type: e.type, size: Number(e.size ?? 0), mtime: Number(e.mtime ?? 0) }));
    // Folders that exist only as grants so far (a new person's folder, an
    // Agent Drive before its first write): shown, so the tree can be walked to them.
    const seen = new Set(entries.map((e) => e.path));
    const virtual = new Set<string>();
    for (const g of counting) {
      if (!pathWithinFolder(g.path, path) || g.path === path) continue;
      const child = `${path === '/' ? '' : path}/${g.path.slice(path === '/' ? 1 : path.length + 1).split('/')[0]}`;
      if (!seen.has(child)) virtual.add(child);
    }
    if (path === '/' && !seen.has(USERS_DIR)) virtual.add(USERS_DIR);
    for (const v of virtual) entries.push({ path: v, name: baseName(v), type: 'dir', size: 0, mtime: 0 });
    const sharedPaths = new Set(counting.filter((g) => g.source !== 'system').map((g) => g.path));
    // A person's own folder is named by their handle (`/Users/ana.lima`); it lists under their name.
    const personNames = path === USERS_DIR ? await personalFolderNames(grants, entries.map((e) => e.path)) : null;
    // A private channel's folder is named by its id (`/Channels/<space_id>`); it lists under `#<slug>`.
    const channelNames = entries.some((e) => privateChannelFolderOf(e.path, privateFolders(caller)) === e.path)
      ? new Map((await privateChannelRows(drive.projectId!)).flatMap((r) => (r.folder && r.slug ? [[r.folder, `#${r.slug}`] as const] : [])))
      : null;
    // A space's folder is named by its id (`/Spaces/<group_id>`); it lists under the space's name.
    const spaceNames = path === SESSION_GROUPS_DIR ? await sessionGroupFolderNames(drive.projectId!) : null;
    const listed = entries
      .filter((e) => folderVisible(e.path, grants, subject))
      .map((e) => ({
        ...e,
        ...(channelNames?.has(e.path) ? { name: channelNames.get(e.path)! } : {}),
        ...(spaceNames?.has(e.path) ? { name: spaceNames.get(e.path)! } : {}),
        ...(personNames?.has(e.path) ? { name: personNames.get(e.path)! } : {}),
        access: folderAccess(e.path, grants, subject),
        ...(e.type === 'dir' && sharedPaths.has(e.path) ? { shared: true } : {}),
      }));
    return c.json({
      access: folderAccess(path, grants, subject),
      // The config tree's top folders take their names in the root: every route sends them to the config.
      entries: tree ? rootWithConfigTree(caller, tree, listed) : listed,
    });
  },
);

// GET /v1/drives/:driveId/files/content
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/files/content',
    operationId: 'drives.files.content.get',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Download a file',
    description:
      'Raw bytes. `download=1` adds `Content-Disposition: attachment`. Honors `Range`. A config file answers whole, with the config version it was read at as its ETag (the `If-Match` of a save).' +
      CONFIG_TREE_DOC,
    ...auth,
    request: { params: DriveParams, query: z.object({ path: z.string(), download: z.string().optional() }) },
    responses: {
      200: { description: 'File bytes', content: { 'application/octet-stream': { schema: z.any() } } },
      206: { description: 'Partial file bytes', content: { 'application/octet-stream': { schema: z.any() } } },
      416: { description: 'Requested range is not satisfiable; Content-Range names the file size' },
      ...errors(400, 401, 404, 503),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const path = drivePath(c.req.query('path'), { allowRoot: false });
    const download = c.req.query('download');
    const tree = await configTreeAt(c, caller, path);
    if (tree) {
      await configTreeReadGate(c, caller, tree);
      const bytes = await withStorage(() => readConfigTreeFile(tree, path));
      if (!bytes) return notFound();
      // The whole file at the head this request read; the ETag names that version, a save's `If-Match`.
      const headers = new Headers({
        'content-type': 'application/octet-stream',
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
        'content-length': String(bytes.byteLength),
        etag: `"${tree.head}"`,
      });
      if (download === '1' || download === 'true') headers.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(baseName(path))}`);
      return new Response(new Uint8Array(bytes), { status: 200, headers });
    }
    need(caller, path, 'read');
    const upstream = await withStorage(() =>
      readDriveVolume(caller.drive, (volume) => readVolumeFile(volume, path, c.req.header('range') ?? undefined), notFound),
    );
    const headers = new Headers({
      'content-type': 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
    });
    for (const h of ['content-length', 'content-range', 'etag', 'accept-ranges']) {
      const value = upstream.headers.get(h);
      if (value) headers.set(h, value);
    }
    if (download === '1' || download === 'true') {
      headers.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(baseName(path))}`);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  },
);

// PUT /v1/drives/:driveId/files/content
drivesApp.openapi(
  createRoute({
    method: 'put',
    path: '/{driveId}/files/content',
    operationId: 'drives.files.content.set',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Upload a file',
    description: `Raw request body, at most ${MAX_DRIVE_UPLOAD_BYTES} bytes (413 \`payload_too_large\`). Replaces an existing file at the path. With \`If-Match\` (the ETag the file was downloaded with), a file changed since then is refused with 409 \`file_changed\`. A file that does not fit the Files limits (\`GET …/usage\`) is refused before its bytes are read: 403 \`storage_limit_exceeded\` (\`limit\`: \`project_bytes\` or \`account_bytes\`, with \`max\`, \`used\`, \`requested\`), 413 \`file_too_large\` (\`limit: file_bytes\`); a write into a folder sessions mount that would take it past the folder-mount cap answers 422 \`sub_path_too_large\`; busy storage answers 429 with \`Retry-After\`. A config file is UTF-8 text (422 \`config_file_not_text\`), saved on the version \`If-Match\` names (a path changed since: 409 \`config_conflict\`); its answer names the new version.` + CONFIG_TREE_DOC,
    ...auth,
    request: { params: DriveParams, query: z.object({ path: z.string() }) },
    responses: {
      200: json(z.object({ path: z.string(), size: z.number(), version: z.string().optional() }), 'Uploaded'),
      202: json(ConfigChangeHeldResultSchema, 'A config file an agent session saved, held for a person: nothing saved'),
      ...errors(400, 401, 403, 404, 409, 413, 422, 429, 503),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const path = drivePath(c.req.query('path'), { allowRoot: false });
    if (parentOf(path) === '/' || parentOf(path) === USERS_DIR) fail(400, 'Put files in a folder');
    const tree = await configTreeAt(c, caller, path);
    // The write path's answers (a 202 held change, its refusals) are not this route's typed bodies.
    if (tree) return (await saveConfigTreeFile(c, caller, tree, path)) as never;
    await refuseReservedName(caller, path, 'file');
    need(caller, path, 'write');
    const declared = Number(c.req.header('content-length') ?? NaN);
    if (Number.isFinite(declared) && declared > MAX_DRIVE_UPLOAD_BYTES) bodyTooLarge(declared);
    // The limits are checked on the declared size before the body is read, so
    // an upload that cannot fit is refused before its bytes travel.
    if (Number.isFinite(declared)) await withStorage(() => assertDriveWriteFits(caller.drive, { bytes: declared, replaces: () => existingFileSize(caller.drive, path) }));
    const body = new Uint8Array(await c.req.arrayBuffer());
    if (body.byteLength > MAX_DRIVE_UPLOAD_BYTES) bodyTooLarge(body.byteLength);
    if (!Number.isFinite(declared)) await withStorage(() => assertDriveWriteFits(caller.drive, { bytes: body.byteLength, replaces: () => existingFileSize(caller.drive, path) }));
    // A save from an editor names the version it was opened at (the download's
    // ETag). Someone else's write since then refuses the save instead of
    // silently replacing their change. Storage enforces it atomically with the
    // write (If-Match on the volume write); the read here only refuses a save
    // that is already stale before its bytes are sent.
    const ifMatch = c.req.header('if-match');
    const base = ifMatch ? await withStorage(() => baseFor(caller.drive, path, ifMatch)) : null;
    if (ifMatch && !base) fail(409, FILE_CHANGED_MESSAGE, 'file_changed');
    const written = await withStorage(() =>
      writeDriveVolume(caller.drive, (volume) =>
        base
          ? writeOnBase(volumeSameBytesStore(volume), path, body, base)
          : writeVolumeFile(volume, path, body, { overwrite: true }),
      ),
    );
    noteDriveWrite(caller.drive.driveId);
    forgetDriveUsage(caller.drive.platinumVolumeName);
    // The version this write made, as storage answered it: a read afterwards
    // could name a later save's version and let the next save clobber it.
    const version = ifMatch && written.version ? `"${bareVersion(written.version)}"` : null;
    if (version) c.header('etag', version);
    return c.json({ path: written.path ?? path, size: written.size ?? body.byteLength, ...(version ? { version } : {}) }, 200);
  },
);

// The block upload, for files of any size (the PUT above takes at most 64
// MiB): plan names the file and the sha256 of each 1 MiB block, storage
// answers which blocks it lacks, only those are sent, and the commit lands
// the whole file at once. The upload id is sealed to the caller, the drive
// and the path (drives/upload-token.ts); write access at the path is checked
// again at every block and at the commit.

const UploadParams = z.object({ driveId: z.string(), uploadId: z.string() });

/** Storage forgot the upload: it lapsed (16 min without a block), was committed, or was cancelled. */
async function withUploadStorage<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await withStorage(fn);
  } catch (err) {
    if (err instanceof HTTPException && err.status === 404) fail(404, 'The upload expired. Start it again.', 'upload_not_found');
    throw err;
  }
}

/** The upload the caller planned on this drive, with write access at its path checked now. */
async function callerUpload(c: DriveContext): Promise<{ caller: Caller; upload: DriveUpload }> {
  const caller = await loadDrive(c);
  const upload = openDriveUpload(c.req.param('uploadId') ?? '', { driveId: caller.drive.driveId, userId: caller.userId });
  if (!upload) fail(404, 'Upload not found', 'upload_not_found');
  await refuseBlockUploadIntoConfig(caller, upload.path);
  need(caller, upload.path, 'write');
  return { caller, upload };
}

/**
 * While the config tree shows: a block upload into it answers 400 (a config
 * file is saved whole, with `PUT …/files/content`), one into a reserved
 * top-level name of the Drive 409 `files_reserved_name_taken`.
 */
async function refuseBlockUploadIntoConfig(caller: Caller, path: string): Promise<void> {
  if (configFolderAt(caller, path) && (await configTreeShown(caller.project.row))) {
    fail(400, 'A config file is saved whole: send it with PUT …/files/content.', 'config_tree_block_upload');
  }
  await refuseReservedName(caller, path, 'file');
}

// POST /v1/drives/:driveId/files/upload
drivesApp.openapi(
  createRoute({
    method: 'post',
    path: '/{driveId}/files/upload',
    operationId: 'drives.files.uploads.create',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Start a block upload',
    description:
      '`blocks` is the lowercase sha256 of each 1 MiB block of the file, in order (the last may be short). Answers the upload id and the blocks storage lacks: send each with `PUT …/files/upload/{uploadId}/blocks/{sha}`, then commit. Replaces an existing file at the path. With `If-Match`, a file changed since is refused with 409 `file_changed`, here and at the commit. An upload without a block for 16 minutes expires. ' +
      'With `path_access` on, a config file is saved whole with `PUT …/files/content` (400 `config_tree_block_upload`), and a Drive path never takes the name `Agents`, `Skills` or `Config` at its top level, in any case (409 `files_reserved_name_taken`).',
    ...auth,
    request: {
      params: DriveParams,
      body: {
        required: true,
        content: {
          'application/json': {
            schema: z.object({
              path: z.string(),
              size: z.number().int().positive(),
              blocks: z.array(z.string().regex(/^[0-9a-f]{64}$/)),
            }),
          },
        },
      },
    },
    responses: {
      200: json(z.object({ uploadId: z.string(), missing: z.array(z.string()), expiresAt: z.string().nullable() }), 'Planned'),
      ...errors(400, 401, 403, 404, 409, 413, 422, 429, 503),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const { path: rawPath, size, blocks } = c.req.valid('json') as { path: string; size: number; blocks: string[] };
    const path = drivePath(rawPath, { allowRoot: false });
    if (parentOf(path) === '/' || parentOf(path) === USERS_DIR) fail(400, 'Put files in a folder');
    await refuseBlockUploadIntoConfig(caller, path);
    need(caller, path, 'write');
    if (blocks.length !== Math.ceil(size / UPLOAD_BLOCK_BYTES)) fail(400, `A file of ${size} bytes has ${Math.ceil(size / UPLOAD_BLOCK_BYTES)} blocks`);
    // Before any block is sent: a file that does not fit is refused here.
    await withStorage(() => assertDriveWriteFits(caller.drive, { bytes: size, replaces: () => existingFileSize(caller.drive, path) }));
    const ifMatch = c.req.header('if-match');
    if (ifMatch && !(await withStorage(() => baseFor(caller.drive, path, ifMatch)))) fail(409, FILE_CHANGED_MESSAGE, 'file_changed');
    const plan = (await withStorage(() =>
      writeDriveVolume(caller.drive, (volume) => planVolumeUpload(volume, { files: [{ path, size, blocks }], overwrite: true })),
    )) as { upload_id?: unknown; missing?: unknown; expires_at?: unknown };
    if (typeof plan.upload_id !== 'string' || !plan.upload_id) fail(503, 'Drive storage is unavailable, try again shortly', 'drive_storage_unavailable');
    const uploadId = sealDriveUpload({
      uploadId: plan.upload_id,
      driveId: caller.drive.driveId,
      userId: caller.userId,
      path,
      size,
      ...(ifMatch ? { ifMatch } : {}),
    });
    return c.json({
      uploadId,
      missing: Array.isArray(plan.missing) ? plan.missing.filter((m): m is string => typeof m === 'string') : [],
      expiresAt: typeof plan.expires_at === 'string' ? plan.expires_at : null,
    });
  },
);

// PUT /v1/drives/:driveId/files/upload/:uploadId/blocks/:sha
drivesApp.openapi(
  createRoute({
    method: 'put',
    path: '/{driveId}/files/upload/{uploadId}/blocks/{sha}',
    operationId: 'drives.files.uploads.blocks.set',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Send one block of a block upload',
    description: 'Raw request body, at most 1 MiB; its sha256 must equal `sha`. Safe to send again.',
    ...auth,
    request: { params: UploadParams.extend({ sha: z.string() }) },
    responses: { 204: { description: 'Stored' }, ...errors(400, 401, 403, 404, 413, 429, 503) },
  }),
  async (c) => {
    const { caller, upload } = await callerUpload(c);
    const sha = c.req.param('sha') ?? '';
    if (!/^[0-9a-f]{64}$/.test(sha)) fail(400, 'A block is named by its lowercase sha256');
    const declared = Number(c.req.header('content-length') ?? NaN);
    const blockTooLarge = (requested: number): never =>
      fail(413, 'A block is at most 1 MiB', 'payload_too_large', { limit: 'block_bytes', max: UPLOAD_BLOCK_BYTES, requested });
    if (Number.isFinite(declared) && declared > UPLOAD_BLOCK_BYTES) blockTooLarge(declared);
    const body = new Uint8Array(await c.req.arrayBuffer());
    if (body.byteLength > UPLOAD_BLOCK_BYTES) blockTooLarge(body.byteLength);
    await withUploadStorage(() => putVolumeUploadBlock(driveVolume(caller.drive), upload.uploadId, sha, body));
    return c.body(null, 204);
  },
);

// POST /v1/drives/:driveId/files/upload/:uploadId/commit
drivesApp.openapi(
  createRoute({
    method: 'post',
    path: '/{driveId}/files/upload/{uploadId}/commit',
    operationId: 'drives.files.uploads.commit',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Commit a block upload',
    description: 'Lands the whole file at once, once every block storage lacked was sent. Safe to send again: a commit that landed answers the same.',
    ...auth,
    request: { params: UploadParams },
    responses: {
      200: json(z.object({ path: z.string(), size: z.number() }), 'Uploaded'),
      ...errors(400, 401, 403, 404, 409, 503),
    },
  }),
  async (c) => {
    const { caller, upload } = await callerUpload(c);
    // ponytail: storage's commit takes no If-Match, so the check and the commit
    // are two steps; a save landing between them is overwritten. Add it when storage does.
    if (upload.ifMatch && !(await withStorage(() => baseFor(caller.drive, upload.path, upload.ifMatch!)))) {
      fail(409, FILE_CHANGED_MESSAGE, 'file_changed');
    }
    await withUploadStorage(() =>
      writeDriveVolume(caller.drive, (volume) => commitVolumeUpload(volume, upload.uploadId)),
    );
    noteDriveWrite(caller.drive.driveId);
    forgetDriveUsage(caller.drive.platinumVolumeName);
    return c.json({ path: upload.path, size: upload.size });
  },
);

// POST /v1/drives/:driveId/files/mkdir
drivesApp.openapi(
  createRoute({
    method: 'post',
    path: '/{driveId}/files/mkdir',
    operationId: 'drives.files.mkdir',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Create a folder',
    description:
      'A new top-level folder needs a project admin; inside a folder, write access to it. A config folder holds files: save one in it instead (400 `config_tree_folder_needs_file`).' + CONFIG_TREE_DOC,
    ...auth,
    request: {
      params: DriveParams,
      body: { required: true, content: { 'application/json': { schema: z.object({ path: z.string() }) } } },
    },
    responses: { 200: json(z.object({ path: z.string() }), 'Folder'), ...errors(400, 401, 403, 404, 409, 503) },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const path = drivePath((c.req.valid('json') as { path: string }).path, { allowRoot: false });
    if (parentOf(path) === USERS_DIR) fail(400, 'People’s folders are made by Kortix');
    // Inside a config tree folder: no empty folder. The top folder's own name, in any case: the reserved name (409).
    if (configFolderAt(caller, path) && !CONFIG_TREE_FOLDERS.includes(path) && (await configTreeShown(caller.project.row))) {
      fail(400, 'A config folder holds config files: save a file in it (PUT …/files/content) and the folder is there.', 'config_tree_folder_needs_file');
    }
    await refuseReservedName(caller, path);
    need(caller, path, 'write');
    await withStorage(() =>
      writeDriveVolume(caller.drive, (volume) =>
        writeVolumeFile(volume, `${path}/${FOLDER_MARKER}`, new Uint8Array(), { overwrite: false }),
      ),
    );
    return c.json({ path });
  },
);

// POST /v1/drives/:driveId/files/move
drivesApp.openapi(
  createRoute({
    method: 'post',
    path: '/{driveId}/files/move',
    operationId: 'drives.files.move',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Move or rename a file or folder',
    description:
      'Refuses to overwrite: an existing destination answers 409. A folder’s sharing moves with it, so a shared folder never moves into the project folder (`/Project`): 409 `project_folder_not_shareable`. ' +
      '`/Project`, `/Project/Memory` and `/Project/Apps` are never moved or renamed once the project folder import made them (400).' +
      CONFIG_TREE_DOC,
    ...auth,
    request: {
      params: DriveParams,
      body: { required: true, content: { 'application/json': { schema: z.object({ from: z.string(), to: z.string() }) } } },
    },
    responses: {
      200: json(z.object({ from: z.string(), to: z.string(), pendingSessions: z.number().optional() }), 'Moved'),
      202: json(ConfigChangeHeldResultSchema, 'A config move an agent session made, held for a person: nothing moved'),
      ...errors(400, 401, 403, 404, 409, 422, 503),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const body = c.req.valid('json') as { from: string; to: string };
    const from = drivePath(body.from, { allowRoot: false });
    const to = drivePath(body.to, { allowRoot: false });
    if (to === from || to.startsWith(`${from}/`)) fail(400, 'A folder cannot be moved into itself');
    // A destination that takes a top folder's name (any case), or a reserved name outside the config tree: 409.
    if (!configFolderAt(caller, to) || CONFIG_TREE_FOLDERS.includes(to)) await refuseReservedName(caller, to);
    await refuseMoveAcrossConfig(caller, from, to);
    await refuseFileAsBotFolder(caller, from, to);
    const tree = await configTreeAt(c, caller, from);
    if (tree) {
      const writer = await configTreeWriterFor(c, caller, tree, [from, to]);
      if (writer instanceof Response) return writer as never;
      const moved = await moveConfigTreePath(tree, from, to, { writer, deadline: requestDeadlineSignal(c) });
      // The write path's answers (a 202 held change, its refusals) are not this route's typed bodies.
      return configTreeAnswer(c, moved, () => c.json({ from, to })) as never;
    }
    if (structural(from, caller)) fail(400, 'This folder cannot be moved or renamed');
    if (parentOf(to) === USERS_DIR) fail(400, 'Put files in a folder');
    need(caller, from, 'write');
    need(caller, to, 'write');
    // The top level holds only folders: renaming a team folder is fine, a file is not.
    if (parentOf(to) === '/') {
      const stat = await withStorage(() => readDriveVolume(caller.drive, (volume) => statVolumeFile(volume, from), notFound));
      if (stat.type !== 'dir') fail(400, 'Put files in a folder');
    }
    // Moving a shared folder changes who can reach it: only someone who may change its sharing.
    if (caller.grants.some((g) => g.source !== 'system' && pathWithinFolder(g.path, from))) need(caller, from, 'manage');
    // Its sharing moves with it, and no stored grant lands in the project folder. Read only for a destination in it.
    if (caller.grants.some((g) => g.grantId && pathWithinFolder(g.path, from)) && (await projectFolderOwnsPath(caller.drive.projectId!, to))) {
      fail(
        409,
        `${from} is shared, and nothing in ${PROJECT_FOLDER_DIR} is shared: who reaches it follows repository access. Stop sharing ${from} first, or move it elsewhere.`,
        PROJECT_FOLDER_NOT_SHAREABLE,
      );
    }
    const pendingSessions = await withStorage(() => moveDriveFolder(caller.drive, from, to, notFound));
    noteDriveWrite(caller.drive.driveId);
    return c.json({ from, to, ...(pendingSessions ? { pendingSessions } : {}) }, 200);
  },
);

// DELETE /v1/drives/:driveId/files
drivesApp.openapi(
  createRoute({
    method: 'delete',
    path: '/{driveId}/files',
    operationId: 'drives.files.delete',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Delete a file or folder',
    description:
      'A folder with contents needs `recursive=true`. Its sharing goes with it. ' +
      '`/Project`, `/Project/Memory` and `/Project/Apps` are never deleted once the project folder import made them (400); what is in them is.' +
      CONFIG_TREE_DOC,
    ...auth,
    request: { params: DriveParams, query: z.object({ path: z.string(), recursive: z.string().optional() }) },
    responses: {
      204: { description: 'Deleted' },
      202: json(PendingSchema.or(ConfigChangeHeldResultSchema), 'Deleted; running sessions not yet in line with its sharing. In the config tree: an agent session\'s delete, held for a person'),
      ...errors(400, 401, 403, 404, 409, 503),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const path = drivePath(c.req.query('path'), { allowRoot: false });
    const recursive = c.req.query('recursive') === 'true' || c.req.query('recursive') === '1';
    const tree = await configTreeAt(c, caller, path);
    if (tree) {
      const writer = await configTreeWriterFor(c, caller, tree, [path]);
      if (writer instanceof Response) return writer as never;
      const removed = await removeConfigTreePath(tree, path, recursive, { writer, deadline: requestDeadlineSignal(c) });
      return configTreeAnswer(c, removed, () => c.body(null, 204));
    }
    if (structural(path, caller)) fail(400, 'This folder cannot be deleted');
    need(caller, path, 'write');
    const shared = caller.grants.filter((g) => g.grantId && pathWithinFolder(g.path, path));
    if (shared.some((g) => g.source !== 'system')) need(caller, path, 'manage');
    await withStorage(() =>
      readDriveVolume(
        caller.drive,
        (volume) =>
          removeVolumeFile(volume, path, recursive).catch((err) => {
            if (!recursive && err instanceof DriveStorageError && err.status === 409 && err.code !== 'volume_busy') {
              fail(409, 'This folder is not empty: delete it with everything in it');
            }
            throw err;
          }),
        notFound,
      ),
    );
    for (const g of shared) await removeFolderGrant(caller.drive, g.grantId!);
    const pendingSessions = shared.length ? await enforceProjectMounts(caller.drive) : 0;
    noteDriveWrite(caller.drive.driveId);
    forgetDriveUsage(caller.drive.platinumVolumeName);
    if (pendingSessions) return c.json({ pendingSessions }, 202);
    return c.body(null, 204);
  },
);

// ─── Sharing ──────────────────────────────────────────────────────────────

async function grantLabels(drive: DriveRow, grants: FolderGrant[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const users = grants.filter((g) => g.principalType === 'user').map((g) => g.principalId);
  const groups = grants.filter((g) => g.principalType === 'group').map((g) => g.principalId);
  const agents = grants.filter((g) => g.principalType === 'agent').map((g) => g.principalId);
  const [emails, { groups: groupRows, agents: agentRows }] = await Promise.all([userEmails(users), principalNames(groups, agents)]);
  for (const [id, email] of emails) out.set(`user:${id}`, email);
  for (const g of groupRows) out.set(`group:${g.id}`, g.name);
  for (const a of agentRows) out.set(`agent:${a.id}`, a.name ?? 'agent');
  return out;
}

/** A session (its own token or a token bound to one) never changes who reaches a config path. */
async function refuseSessionShare(c: DriveContext, caller: Caller): Promise<NonNullable<Awaited<ReturnType<typeof actorFor>>>> {
  const actor = await actorFor(c, caller.drive.accountId);
  if (caller.session || callerKortixSessionId(c) || !actor || actor.credential.kind === 'agent_session') {
    fail(403, 'A session cannot change who has access to a folder. Ask a project admin to change it in Drive.', 'session_cannot_share');
  }
  return actor;
}

/** GET access for a config tree path (`path_access` on, A2.5): its config grants and the role rule as general access. */
async function configAccessOf(c: DriveContext, caller: Caller, path: string) {
  const actor = await actorFor(c, caller.drive.accountId);
  if (!actor) fail(404, 'File or folder not found');
  const view = await configShareView(actor, caller.drive.projectId!, path);
  if (!view.exists || (view.level === 'none' && !view.ownerOrAdmin)) fail(404, 'File or folder not found');
  const labels = await grantLabels(caller.drive, view.grants);
  return {
    path,
    access: view.level,
    grantable: true,
    grants: view.grants.map((g) => ({
      grantId: g.grantId,
      path: g.path,
      inherited: g.path !== path,
      system: g.source === 'system',
      principalType: g.principalType,
      principalId: g.principalId,
      label: labels.get(`${g.principalType}:${g.principalId}`) ?? g.principalId,
      level: g.level,
    })),
    generalAccess: { action: view.general.action, level: view.general.level, others: view.general.others },
  };
}

/**
 * The caller may change who reaches config tree path `path`: manage there, or a workspace owner or admin (AD18),
 * inside the scope of the workspace key it acts with. A path at none for it (the read scope hides it) answers 404.
 */
async function mayShareConfig(c: DriveContext, caller: Caller, path: string) {
  const actor = await refuseSessionShare(c, caller);
  const view = await configShareView(actor, caller.drive.projectId!, path);
  if (!view.exists || (view.level === 'none' && !view.ownerOrAdmin)) fail(404, 'File or folder not found');
  if (view.outOfKeyScope) fail(403, `This key's scope does not hold ${view.general.action}, so it cannot change who has access to this path`, 'key_scope_insufficient');
  if (!view.mayShare) fail(403, 'You cannot change who has access to this path', SHARE_NEEDS_MANAGE);
  return view;
}

/** PUT access for a config tree path: a config grant to a person, a team or an agent. */
async function shareConfig(c: DriveContext, caller: Caller, path: string, body: z.infer<typeof ShareBody>): Promise<{ grantId: string }> {
  const view = await mayShareConfig(c, caller, path);
  // A path whose level its agent's file decides (`/Config/agents/<n>.md`): a grant on it would open nothing.
  if (view.decidedAt !== path) fail(400, `Access to ${path} follows ${view.decidedAt}: share that instead.`, 'config_path_follows_agent');
  const { drive } = caller;
  const projectId = drive.projectId!;
  const id = body.principalId.trim();
  let principal: { type: 'user' | 'group' | 'agent'; id: string };
  if (body.principalType === 'agent') {
    const declared = await projectAgentNames(projectId);
    const existing = await projectAgentServiceAccount(projectId, id);
    if (!declared.includes(id) && !existing) fail(404, 'No agent by that name in this project');
    principal = { type: 'agent', id: existing ?? (await ensureAgentServiceAccount({ accountId: drive.accountId, projectId, agentName: id })) };
  } else {
    principal = await granteeInWorkspace(drive, { type: body.principalType, id });
  }
  const grantId = await shareConfigPath({ accountId: drive.accountId, projectId, path, principal, level: body.level, grantedBy: caller.userId });
  return { grantId };
}

/**
 * `principal` when a grant to it can count in the drive's workspace: a person
 * who reaches the workspace or a team of the account (projects/config-share.ts
 * `configGranteeInWorkspace`); else 400 `grantee_not_in_workspace`. A config
 * share and a Files share (A2.10) take the same principals.
 */
async function granteeInWorkspace(drive: DriveRow, principal: { type: 'user' | 'group'; id: string }): Promise<{ type: 'user' | 'group'; id: string }> {
  // Only a person of the workspace or a team of the account: a grant to anyone else would count for nothing.
  if (!(await configGranteeInWorkspace(drive.accountId, drive.projectId!, principal))) {
    fail(
      400,
      principal.type === 'user' ? 'This person has no access to this workspace. Add them to the workspace first, then share.' : 'No team by that id in this account.',
      'grantee_not_in_workspace',
    );
  }
  return principal;
}

/**
 * PUT access naming a person or a team on a Files folder (`path_access` on,
 * Drive-style Access Plan A2.10): a Files grant, as for an agent. Never from
 * a session (403 `session_cannot_share`, as on a config path); a folder a
 * grant may name (400) outside a reserved name (409) and outside `/Project`
 * (409 `project_folder_follows_repository`); manage there (403
 * `share_needs_manage`; an owner or admin has it); a principal of the
 * workspace (400 `grantee_not_in_workspace`); never over the access Kortix
 * gave them there (409: their own folder). No running session changes:
 * a share with a person never reaches a session (AD12).
 */
async function shareFolderWithPerson(c: DriveContext, caller: Caller, path: string, body: z.infer<typeof ShareBody>): Promise<{ grantId: string }> {
  await refuseSessionShare(c, caller);
  if (!grantableFolder(path, privateFolders(caller))) fail(400, 'Share a folder inside Files');
  await refuseReservedName(caller, path);
  // `/Project` follows repository access (A2.7), made or not yet: a share would outrank a person's repository level there.
  if (pathWithinFolder(path, PROJECT_FOLDER_DIR)) {
    fail(
      409,
      `${PROJECT_FOLDER_DIR} follows repository access: a person or a team reaches it at their repository level. Share the folder with an agent, or change their repository access.`,
      PROJECT_FOLDER_FOLLOWS_REPOSITORY,
    );
  }
  need(caller, path, 'manage');
  const principal = await granteeInWorkspace(caller.drive, { type: body.principalType as 'user' | 'group', id: body.principalId.trim() });
  const grantId = await shareFolderWithPeople({ drive: caller.drive, path, principal, level: body.level, grantedBy: caller.userId });
  // Kortix gave them their access here (a `system` row: their own folder): a share would replace it.
  if (!grantId) fail(409, `Kortix gives ${principal.type === 'user' ? 'this person' : 'this team'} their access to ${path}, and a share does not change it.`);
  return { grantId };
}

/** DELETE access for a config grant. An agent's running sessions take their narrower view (iam/assignments.ts `followAssignment`, A5.2). */
async function unshareConfig(c: DriveContext, caller: Caller, grant: Awaited<ReturnType<typeof configGrantById>> & object): Promise<void> {
  await mayShareConfig(c, caller, grant.path);
  await unshareConfigGrant(caller.drive.accountId, caller.drive.projectId!, grant.grantId);
}

// GET /v1/drives/:driveId/access?path=
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/access',
    operationId: 'drives.access.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Who has access to a folder',
    description:
      'The grants on the folder and the ones it inherits from folders above it. ' +
      'A grant Kortix derives on each request has `grantId: null`: no stored row, so `DELETE` cannot remove it. It is the caller\'s own level on `/Project` (it follows repository access), on a Space\'s folder, a Bot\'s folder or an agent\'s own folder. ' +
      '`grantable` is false for the project folder (`/Project`) and every path in it while Kortix made it or `config_volume` is on, unless `path_access` is on. ' +
      'With `path_access` on, a path of the config tree (`/Agents`, `/Skills`, `/Config` and below) lists its config grants, and `generalAccess` names the role rule: ' +
      'who holds `action` has `level`; everyone else with project access (a plain member) has `others`: `read` in `/Agents`, `none` in `/Skills` and `/Config`. ' +
      '404 for a config path the served config does not hold.',
    ...auth,
    request: { params: DriveParams, query: z.object({ path: z.string() }) },
    responses: {
      200: json(
        z.object({
          path: z.string(),
          access: AccessSchema,
          grantable: z.boolean(),
          grants: z.array(FolderGrantSchema),
          generalAccess: z.object({ action: z.string(), level: LevelSchema, others: z.enum(['read', 'none']) }).optional(),
        }),
        'Folder access',
      ),
      ...errors(400, 401, 404),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const path = drivePath(c.req.query('path'), { allowRoot: true });
    if (configSharePath(caller, path)) return c.json(await configAccessOf(c, caller, path));
    const access = path === '/' ? folderAccess('/', caller.grants, caller.subject) : need(caller, path, 'read');
    const covering = grantsCovering(path, caller.grants, privateFolders(caller)).filter((g) => g.principalId !== caller.session?.principalId);
    const labels = await grantLabels(caller.drive, covering);
    // The project folder is not shared while `path_access` is off (`PUT` answers `project_folder_not_shareable`); read only for a path in it.
    const grantable = grantableFolder(path, privateFolders(caller)) && (caller.subject.pathAccess === true || !(await projectFolderOwnsPath(caller.drive.projectId!, path)));
    return c.json({
      path,
      access,
      grantable,
      grants: covering.map((g) => ({
        // A grant Kortix derives per request (`/Project`, a Space, a Bot, an agent's own folder) has no row.
        grantId: g.grantId ?? null,
        path: g.path,
        inherited: g.path !== path,
        system: g.source === 'system',
        principalType: g.principalType,
        principalId: g.principalId,
        label: labels.get(`${g.principalType}:${g.principalId}`) ?? g.principalId,
        level: g.level,
      })),
    });
  },
);

// GET /v1/drives/:driveId/admin-reads?path=
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/admin-reads',
    operationId: 'drives.admin_reads.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Admins who opened a person\'s own folder',
    description:
      'Project admins may open every person\'s own folder (`/Users/<name>`). Each admin who did, per day, over the last 90 days, newest first. ' +
      'Only the folder\'s owner and the project\'s admins may read it; any other folder answers an empty list.',
    ...auth,
    request: { params: DriveParams, query: z.object({ path: z.string() }) },
    responses: {
      200: json(
        z.object({
          folder: z.string().nullable(),
          reads: z.array(
            z.object({ adminUserId: z.string(), label: z.string(), day: z.string(), firstAt: z.string(), lastAt: z.string(), opens: z.number() }),
          ),
        }),
        'Admin opens',
      ),
      ...errors(400, 401, 403, 404),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const path = drivePath(c.req.query('path'), { allowRoot: true });
    const folder = personalFolderOf(path);
    if (!folder) return c.json({ folder: null, reads: [] });
    if (folder !== caller.personalFolder) {
      if (!folderVisible(folder, caller.grants, caller.subject)) fail(404, 'File or folder not found');
      if (folderAccess(folder, caller.grants, caller.subject) !== 'manage') fail(403, 'Only the folder\'s owner and project admins see who opened it');
    }
    const reads = await listAdminFolderReads(caller.drive.driveId, folder);
    const admins = await resolveUserIdentities(reads.map((r) => r.adminUserId));
    const label = (id: string) => admins.get(id)?.displayName?.trim() || admins.get(id)?.email || id;
    return c.json({ folder, reads: reads.map((r) => ({ ...r, label: label(r.adminUserId) })) });
  },
);

const ShareBody = z.object({
  path: z.string(),
  /**
   * With `path_access` on, any shareable path: a person (`user`), a team (`group`) or an agent. Off: an agent only
   * (a person reaches a Files folder through an agent they may use).
   */
  principalType: z.enum(['user', 'group', 'agent']),
  /** The agent's name; a person's user id; a team's group id. */
  principalId: z.string().min(1).max(128),
  level: LevelSchema,
});

/** The body a share takes with `path_access` off (an agent only): the route's whole schema before config shares. */
const FolderShareBody = ShareBody.extend({ principalType: z.literal('agent') });

/**
 * The validation of `PUT access`. The schema names every principal a share
 * takes with `path_access` on: a person, a team or an agent. A body with a
 * person or a team goes on: the handler knows the flag, and answers
 * {@link FolderShareBody}'s 400 while it is off ({@link sharePerson}). Any
 * other invalid body answers that 400 here, with no read.
 */
function shareBodyHook(result: { success: boolean; data?: unknown; error?: { issues: readonly unknown[] }; target?: string }, c: DriveContext) {
  if (result.target !== 'json') return defaultHook(result, c);
  const folder = FolderShareBody.safeParse(result.data);
  if (folder.success || result.success) return undefined;
  return defaultHook(folder, c);
}

/**
 * Whether the Drive of the request's `driveId` takes people and teams on a
 * Files folder: its project resolves `path_access` on (A2.10). One read of
 * the drive and one of its project's flags, and no caller is loaded, so the
 * answer while it is off is the one the route gave before. No read under the
 * kill switch (`KORTIX_PATH_ACCESS=off`).
 */
async function folderPeopleSharesOn(c: DriveContext): Promise<boolean> {
  if (pathAccessSwitch() === 'off') return false;
  const driveId = c.req.param('driveId') ?? '';
  const drive = isUuid(driveId) ? await getDrive(driveId) : null;
  return !!drive?.projectId && (await projectDriveState(drive.projectId)).pathAccess;
}

/**
 * PUT access naming a person or a team, only with `path_access` on: on a
 * config tree path a config grant ({@link shareConfig}), on a Files folder a
 * Files grant ({@link shareFolderWithPerson}). Any other outcome answers as
 * the route answered before config shares: {@link FolderShareBody}'s 400. A
 * Files folder with the flag off answers it after the flag read only. So does
 * a Drive or a path the caller cannot load (a 4xx of `loadDrive` or of the
 * path parse): that 400 came before any read, so it tells nothing new.
 */
async function sharePerson(c: DriveContext, body: z.infer<typeof ShareBody>): Promise<{ grantId: string }> {
  const folderOnly = () => new HTTPException(400, { res: defaultHook(FolderShareBody.safeParse(body), c) });
  const clientError = (err: unknown) => err instanceof HTTPException && err.status < 500;
  if (!isConfigTreePath(normalizeDrivePath(body.path) ?? '') && !(await folderPeopleSharesOn(c))) throw folderOnly();
  let caller: Caller;
  let path: string;
  try {
    caller = await loadDrive(c);
    path = drivePath(body.path, { allowRoot: false });
  } catch (err) {
    throw clientError(err) ? folderOnly() : err;
  }
  if (configSharePath(caller, path)) return shareConfig(c, caller, path, body);
  if (caller.subject.pathAccess !== true) throw folderOnly();
  return shareFolderWithPerson(c, caller, path, body);
}

// PUT /v1/drives/:driveId/access
drivesApp.openapi(
  createRoute({
    method: 'put',
    path: '/{driveId}/access',
    operationId: 'drives.access.set',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Share a folder',
    description:
      'Adds an agent to a shared Drive (a folder) at `read`, `write` or `manage`: every session of the agent mounts it, and everyone who may use the agent reaches it. The caller needs manage on the folder (403 `share_needs_manage`; moving or deleting a shared folder needs it too). 403 `feature_disabled` while `shared_drives` is off. ' +
      'Sharing again changes the level. Running sessions pick the change up at once. With `path_access` off a Files folder is not shared with a person, a team or the whole project (400); the whole project never is. ' +
      '400 `project_folder_not_shareable` for the project folder (`/Project`) and every path in it while Kortix made it or `config_volume` is on and `path_access` is off: its access follows repository access. ' +
      'With `path_access` on, a path of the config tree (`/Agents`, `/Skills`, `/Config` and below) is shared with a person, a team or an agent: it must exist in the served config (404), ' +
      'the caller needs manage there or must be a workspace owner or admin (403 `share_needs_manage`, as on a Files folder), a workspace key shares only where its scope holds the path\'s write action (403 `key_scope_insufficient`), ' +
      'and a session never shares (403 `session_cannot_share`). A path of an agent or a skill the caller cannot see answers 404. ' +
      'A path in `/Config/agents` takes the access of its agent\'s file (`/Agents/<name>.yaml`): 400 `config_path_follows_agent` names it. ' +
      'With `path_access` on, a Files folder (a Bot\'s folder `/Agents/<agent>` too) is also shared with a person or a team at `read`, `write` or `manage`: the caller needs manage there (403 `share_needs_manage`), a session never shares (403 `session_cannot_share`), ' +
      'and the share counts for its person or team at once but never reaches a session of theirs: a session sees its agent\'s folders and its person\'s own folder. ' +
      'A share never replaces the access Kortix gives a person (their own folder): 409. `/Project` and every path in it follow repository access: a person or team share there answers 409 `project_folder_follows_repository`; share it with an agent instead. ' +
      'A person must reach the workspace (an account owner or admin, a member of an account whose one workspace this is, a project member, or a member of a team with a project grant) and a team must be one of the account: 400 `grantee_not_in_workspace` otherwise. An unknown agent name answers 404. ' +
      'With `path_access` off, a person or team share answers the 400 validation error, as a Files folder takes an agent only. ' +
      'With `path_access` on, a top-level Drive folder whose name looks like `Agents`, `Skills` or `Config` (another case, a lookalike) is the config tree\'s: 409 `files_reserved_name_taken`.',
    ...auth,
    request: { params: DriveParams, body: { required: true, content: { 'application/json': { schema: ShareBody } } } },
    responses: {
      200: json(z.object({ grantId: z.string(), pendingSessions: z.number().optional() }), 'Shared'),
      ...errors(400, 401, 403, 404, 409),
    },
  }),
  async (c) => {
    const body = c.req.valid('json') as z.infer<typeof ShareBody>;
    if (body.principalType !== 'agent') return c.json(await sharePerson(c, body));
    const caller = await loadDrive(c);
    const path = drivePath(body.path, { allowRoot: false });
    if (configSharePath(caller, path)) return c.json(await shareConfig(c, caller, path, body));
    if (!grantableFolder(path, privateFolders(caller))) fail(400, 'Share a folder inside Files');
    await refuseReservedName(caller, path);
    // Read only for a path in the project folder: sharing elsewhere runs no new query. With `path_access` on it is shared like any folder (A2.7).
    if (!caller.subject.pathAccess && (await projectFolderOwnsPath(caller.drive.projectId!, path))) {
      fail(
        400,
        `Kortix manages who reaches ${PROJECT_FOLDER_DIR}: it follows repository access, so no folder in it is shared. Share a folder outside it.`,
        PROJECT_FOLDER_NOT_SHAREABLE,
      );
    }
    need(caller, path, 'manage');
    const { drive } = caller;
    if (!(await sharedDrivesOn(drive.projectId!))) return c.json(featureDisabledBody('shared_drives'), 403);
    const name = body.principalId.trim();
    if (!name) fail(400, 'Name the agent');
    // An agent's identity is its service account; the first share makes it.
    // The agent must be one the project declares (or one that already ran).
    const declared = await projectAgentNames(drive.projectId!);
    const existing = await projectAgentServiceAccount(drive.projectId!, name);
    if (!declared.includes(name) && !existing) fail(404, 'No agent by that name in this project');
    const principalId =
      existing ?? (await ensureAgentServiceAccount({ accountId: drive.accountId, projectId: drive.projectId!, agentName: name }));
    const grantId = await setFolderGrant({
      drive,
      path,
      principal: { type: 'agent', id: principalId },
      level: body.level,
      grantedBy: caller.userId,
    });
    const pendingSessions = await enforceProjectMounts(drive);
    return c.json({ grantId, ...(pendingSessions ? { pendingSessions } : {}) });
  },
  (result, c) => shareBodyHook(result, c),
);

// DELETE /v1/drives/:driveId/access/:grantId
drivesApp.openapi(
  createRoute({
    method: 'delete',
    path: '/{driveId}/access/{grantId}',
    operationId: 'drives.access.delete',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Stop sharing a folder with someone',
    description:
      'Running sessions that no longer reach the folder lose it at once; later ones never mount it. The caller needs manage where the grant is (403 `share_needs_manage`). ' +
      'With `path_access` on, a share of a Files folder with a person or a team is removed the same way, and counts for them no more on their next request. ' +
      'With `path_access` on, a config grant (a path of `/Agents`, `/Skills`, `/Config`) is removed the same way; a removed agent grant narrows the config of the agent\'s running sessions to their new view.',
    ...auth,
    request: { params: z.object({ driveId: z.string(), grantId: z.string() }) },
    responses: {
      204: { description: 'Removed' },
      202: json(PendingSchema, 'Removed; running sessions not yet in line'),
      ...errors(400, 401, 403, 404, 409),
    },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const grantId = c.req.param('grantId');
    const grant = isUuid(grantId) ? caller.grants.find((g) => g.grantId === grantId) : undefined;
    if (!grant && caller.subject.pathAccess && isUuid(grantId)) {
      const config = await configGrantById(caller.drive.projectId!, grantId);
      if (config) {
        await unshareConfig(c, caller, config);
        return c.body(null, 204);
      }
    }
    if (!grant) fail(404, 'Grant not found');
    if (grant.source === 'system' && grant.principalType === 'user' && personalFolderOf(grant.path) === grant.path) {
      fail(400, 'A person always has their own folder');
    }
    need(caller, grant.path, 'manage');
    await removeFolderGrant(caller.drive, grantId);
    const pendingSessions = await enforceProjectMounts(caller.drive);
    // 202: the grant is gone, but a running session still mounts the folder
    // until its detach lands (retried by the drive worker, refused at the API meanwhile).
    if (pendingSessions) return c.json({ pendingSessions }, 202);
    return c.body(null, 204);
  },
);

// GET /v1/drives/:driveId/agents/:agentName/mounts
const AgentMountSchema = z.object({
  /** The Files folder, e.g. `/Sales`. */
  path: z.string(),
  /** Where a session sees it, e.g. `/drives/sales`. */
  mountPath: z.string(),
  readOnly: z.boolean(),
  /**
   * `agent`: a shared Drive added to the agent. `own`: the agent's own folder
   * (`/Agents/<agent>` at `/drives/agent`, flag `kortix_bot`), mounted by the
   * platform and never through a grant. `project` is never sent (nothing is
   * shared with the whole project).
   */
  via: z.enum(['agent', 'project', 'own']),
  /** The agent's grant on this folder, to change or remove. */
  grantId: z.string().optional(),
  level: LevelSchema,
});

const MountPlanSchema = z.object({ mounts: z.array(AgentMountSchema), skipped: z.array(z.string()), slots: z.number() });

/**
 * The folders a new session of `agentName` mounts, planned as a boot plans
 * them: the shared Drives added to it (`shared_drives` on) and, with
 * `kortix_bot` on, its own folder (a primary agent whose switch is on). None
 * without an agent (nothing mounts through the project). Lists only folders
 * the caller may see.
 */
async function mountPlan(c: DriveContext, agentName: string | null) {
  const caller = await loadDrive(c);
  const { drive } = caller;
  const slots = await sandboxMountLimit();
  if (!agentName) return { mounts: [], skipped: [], slots };
  const state = await projectDriveState(drive.projectId!);
  const agentFolder = state.kortixBot ? await agentOwnFolder(drive.projectId!, agentName) : null;
  if (!state.sharedDrives && !agentFolder) return { mounts: [], skipped: [], slots };
  const [grants, agentId]: [FolderGrant[], string | null] = state.sharedDrives
    ? await Promise.all([listFolderGrants(drive), projectAgentServiceAccount(drive.projectId!, agentName)])
    : [[], null];
  const candidates = sessionMountCandidates(grants, {
    agentId,
    owner: null,
    groupIds: new Set(),
    own: null,
    channelFolder: null,
    privateChannelFolders: privateFolders(caller),
    projectFolderMade: caller.subject.projectFolderMade,
    pathAccess: caller.subject.pathAccess,
    agentFolder,
  });
  const plan = planFolderMounts(candidates, slots, privateFolders(caller));
  const agentGrant = (path: string) =>
    agentId ? grants.find((g) => g.principalType === 'agent' && g.principalId === agentId && g.path === path) : undefined;
  return {
    mounts: plan.mounts
      .filter((m) => folderVisible(m.path, caller.grants, caller.subject))
      .map((m) => {
        const grant = agentGrant(m.path);
        const level = candidates
          .filter((x) => x.path === m.path)
          .reduce<FolderLevel>((acc, x) => (RANK_OF[x.level] > RANK_OF[acc] ? x.level : acc), 'read');
        return {
          path: m.path,
          mountPath: m.mountPath,
          readOnly: m.readOnly,
          via: m.path === agentFolder && m.mountPath === AGENT_MOUNT_PATH ? ('own' as const) : ('agent' as const),
          ...(grant?.grantId ? { grantId: grant.grantId } : {}),
          level,
        };
      }),
    skipped: plan.skipped,
    slots,
  };
}

drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/mounts',
    operationId: 'drives.mounts.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'The folders every session mounts',
    description:
      "Always empty: nothing mounts in every session of the project. Each agent's sessions mount its Drive and the folders granted to it (`/agents/{agentName}/mounts`); a person's own folder joins the sessions they start.",
    ...auth,
    request: { params: DriveParams },
    responses: { 200: json(MountPlanSchema, 'Project mounts'), ...errors(401, 404) },
  }),
  async (c) => c.json(await mountPlan(c, null)),
);

drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/agents/{agentName}/mounts',
    operationId: 'drives.agents.mounts.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'The folders an agent mounts',
    description:
      "The Files folders a new session of this agent mounts, where, and read-only or not: the shared Drives added to it (`shared_drives` on) and, with `kortix_bot` on, its own folder `/Agents/{agentName}` at `/drives/agent` (`via: own`, a primary agent whose folder switch is on), planned the way a session boots (a folder inside a mounted one at the same level or less is not mounted twice). A person's own folder joins a session they start and is not listed; a folder shared with a person or a team never joins their sessions. `skipped` names folders past the sandbox's mount slots.",
    ...auth,
    request: { params: DriveParams.extend({ agentName: z.string().min(1).max(128) }) },
    responses: { 200: json(MountPlanSchema, 'Agent mounts'), ...errors(401, 404) },
  }),
  async (c) => c.json(await mountPlan(c, c.req.param('agentName') ?? '')),
);

const RANK_OF: Record<FolderLevel, number> = { read: 1, write: 2, manage: 3 };

// GET /v1/drives/:driveId/principals
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/principals',
    operationId: 'drives.principals.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Who a folder can be shared with',
    description:
      'The account’s people and teams the caller may see, and the project’s agents. With `path_access` on, only the people who reach the workspace: the ones a share takes (`grantee_not_in_workspace` otherwise).',
    ...auth,
    request: { params: DriveParams },
    responses: {
      200: json(
        z.object({
          people: z.array(z.object({ id: z.string(), label: z.string() })),
          teams: z.array(z.object({ id: z.string(), label: z.string() })),
          agents: z.array(z.object({ id: z.string(), label: z.string() })),
        }),
        'Principals',
      ),
      ...errors(401, 404),
    },
  }),
  async (c) => {
    const { drive, subject } = await loadDrive(c);
    const [principals, visible] = await Promise.all([
      shareablePrincipals(drive),
      visibleDirectory(await actorOf(c, drive.accountId)),
    ]);
    const { agentNames } = principals;
    const seen = principals.members.filter((id) => !visible.userIds || visible.userIds.has(id));
    // With `path_access` on a share takes only a person who reaches the workspace (A2.10): list those.
    const reach = subject.pathAccess ? await peopleReachingWorkspace(drive, seen) : null;
    const members = reach ? seen.filter((id) => reach.has(id)) : seen;
    const teams = principals.teams.filter((t) => !visible.groupIds || visible.groupIds.has(t.id));
    const emails = await userEmails(members);
    const agents = [...new Set([...(await projectAgentNames(drive.projectId!)), ...agentNames].filter(Boolean))].sort();
    return c.json({
      people: members.map((id) => ({ id, label: emails.get(id) ?? id })),
      teams: teams.map((t) => ({ id: t.id, label: t.name })),
      agents: agents.map((name) => ({ id: name, label: name })),
    });
  },
);

// ─── Conflicts and versions ───────────────────────────────────────────────

// GET /v1/drives/:driveId/conflicts
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/conflicts',
    operationId: 'drives.conflicts.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'List open conflict copies',
    description:
      'Files Kortix kept beside the original when two writers changed it at once, named `<name> (conflict <date> <time>)<ext>`, in folders the caller can see.',
    ...auth,
    request: { params: DriveParams },
    responses: { 200: json(z.object({ conflicts: z.array(DriveConflictSchema) }), 'Open conflicts'), ...errors(401, 404) },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const rows = (await openConflictRows(caller.drive.driveId)).filter(
      (r) => levelAt(caller, r.path) !== 'none',
    );
    return c.json({
      conflicts: rows.map((r) => ({
        conflictId: r.conflictId,
        path: r.path,
        originalPath: r.originalPath,
        detectedAt: r.detectedAt.toISOString(),
      })),
    });
  },
);

// POST /v1/drives/:driveId/conflicts/:conflictId/dismiss
drivesApp.openapi(
  createRoute({
    method: 'post',
    path: '/{driveId}/conflicts/{conflictId}/dismiss',
    operationId: 'drives.conflicts.dismiss',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_READ,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Dismiss a conflict notice',
    description: 'Hides the notice and keeps the copy.',
    ...auth,
    request: { params: z.object({ driveId: z.string(), conflictId: z.string() }) },
    responses: { 204: { description: 'Dismissed' }, ...errors(401, 403, 404) },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    const conflictId = c.req.param('conflictId');
    if (!isUuid(conflictId)) fail(404, 'Conflict not found');
    const row = await driveConflict(caller.drive.driveId, conflictId);
    if (!row) fail(404, 'Conflict not found');
    need(caller, row.path, 'write');
    await dismissConflict(conflictId, caller.userId);
    return c.body(null, 204);
  },
);

/**
 * The restore floor compares a storage commit's time (Platinum's clock) with a
 * channel's `updated_at` (the API's clock), and a conversion's folder move
 * commits just before `updated_at` is written. A version within this margin
 * after the floor is refused too, so a storage clock up to 10 minutes ahead
 * cannot let the last pre-conversion version through.
 * ponytail: a wall-clock margin; record the conversion's commit id if versions
 * right after a channel change must be restorable.
 */
const RESTORE_CLOCK_MARGIN_MS = 10 * 60_000;

/**
 * A restore is one whole-volume version: it rewrites every private channel's
 * folder and can bring a converted channel's files back into a public channel's folder.
 * While the project has a private channel, only an admin who is a member of
 * every one may restore (403), and only to a version newer than each private
 * channel's last change (its creation, conversion or rename: 409
 * `restore_crosses_private_channel`).
 */
async function refuseRestoreAcrossPrivateChannels(caller: Caller, versionId: string, versionNotFound: () => never): Promise<void> {
  const channels = await privateChannelRows(caller.drive.projectId!);
  if (channels.length === 0) return;
  const folders = new Set(channels.flatMap((ch) => (ch.folder ? [ch.folder] : [])));
  const visible = new Set(caller.grants.map((g) => privateChannelFolderOf(g.path, folders)).filter(Boolean));
  if (channels.some((ch) => ch.folder && !visible.has(ch.folder))) {
    fail(403, 'Restoring Files would rewrite a private channel you are not in. Ask a member of every private channel.', 'restore_crosses_private_channel');
  }
  const commits = await withStorage(() => readDriveVolume(caller.drive, (volume) => listVolumeCommits(volume), () => []));
  const target = commits.find((commit) => commit.id === versionId);
  if (!target) versionNotFound();
  const newest = Math.max(...channels.map((ch) => ch.updatedAt.getTime()));
  if (Date.parse(target!.created_at) < newest + RESTORE_CLOCK_MARGIN_MS) {
    fail(409, 'This version is older than a private channel’s last change: restoring it could bring that channel’s files back where others can read them.', 'restore_crosses_private_channel');
  }
}

/**
 * While the config tree shows, a restore to a version whose top level holds
 * a name it takes (`agents`, any case) answers 409
 * `files_reserved_name_taken`, naming the folders (decision AD30,
 * drives/reserved-names.ts). One listing of `/` at the version, only then.
 */
async function refuseRestoreOfReservedNames(caller: Caller, versionId: string): Promise<void> {
  if (!(await configTreeShown(caller.project.row))) return;
  const top = await withStorage(() => readDriveVolume(caller.drive, (volume) => listVolumeFiles(volume, '/', false, undefined, versionId), () => []));
  // With Bot folders in `/Agents` (AD36), the version's `/Agents` may hold them, and nothing else (one more listing, then).
  const folders = await reservedNamesIn({
    top,
    grants: [],
    botFolders: botFoldersInAgents(caller.project.row.metadata),
    listAgents: () => withStorage(() => readDriveVolume(caller.drive, (volume) => listAgentsDir(volume, versionId), () => [])),
  });
  if (folders.length) fail(409, reservedNamesMessage(folders), FILES_RESERVED_NAME_CODE, { folders });
}

/**
 * A restore rewrites the project folder with the rest of Files: once the
 * import made it (drives/project-folder.ts), only a caller who may write it
 * restores (403 `restore_crosses_project_folder`). With `config_volume` off
 * nobody writes it, so nobody restores until the flag is on again.
 */
function refuseRestoreAcrossProjectFolder(caller: Caller): void {
  if (!caller.subject.projectFolderMade) return;
  if (folderAccessAtLeast(folderAccess(PROJECT_FOLDER_DIR, caller.grants, caller.subject), 'write')) return;
  fail(
    403,
    `Restoring Files would rewrite ${PROJECT_FOLDER_DIR}, which you cannot write: it follows repository access. Ask someone who may push the workspace's repository.`,
    'restore_crosses_project_folder',
  );
}

/**
 * A restore rewrites every person's own folder too (`/Users/<name>`). Those
 * are private from admins unless the account's owner turned on oversight
 * (`subject.adminPeople`), so without it an admin may restore only a Drive
 * that holds no other person's folder (403 `restore_crosses_people_folders`).
 */
function refuseRestoreAcrossPeopleFolders(caller: Caller): void {
  if (caller.subject.adminPeople) return;
  const othersFolder = caller.grants.some(
    (g) => g.source === 'system' && g.principalType === 'user' && personalFolderOf(g.path) === g.path && g.path !== caller.personalFolder,
  );
  if (othersFolder) {
    fail(403, "Restoring Files would rewrite other people's own folders. A workspace owner can let admins open them in Workspace settings → General.", 'restore_crosses_people_folders');
  }
}

// GET /v1/drives/:driveId/versions
drivesApp.openapi(
  createRoute({
    method: 'get',
    path: '/{driveId}/versions',
    operationId: 'drives.versions.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_WRITE,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'List the project’s Files versions, newest first',
    description: 'Project admins only: a version is the whole drive.',
    ...auth,
    request: { params: DriveParams },
    responses: { 200: json(z.object({ versions: z.array(DriveVersionSchema) }), 'Versions'), ...errors(401, 403, 404, 503) },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    if (!caller.subject.admin) fail(403, 'Only a project admin can see versions of Files');
    const commits = await withStorage(() => readDriveVolume(caller.drive, (volume) => listVolumeCommits(volume), () => []));
    return c.json({
      versions: commits.map((commit) => ({
        id: commit.id,
        createdAt: commit.created_at,
        kind: versionKind(commit.kind),
        author: versionAuthor(commit),
        changes: {
          changed: Number(commit.stats?.changed_paths ?? 0),
          deleted: Number(commit.stats?.deleted_paths ?? 0),
        },
      })),
    });
  },
);

// POST /v1/drives/:driveId/restore
drivesApp.openapi(
  createRoute({
    method: 'post',
    path: '/{driveId}/restore',
    operationId: 'drives.restore',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_WRITE,
    'x-kortix-exposure': 'agent',
    tags: ['drives'],
    summary: 'Restore the project’s Files to a version',
    description:
      'Project admins only. Adds a new version whose files equal the chosen one. Later versions stay in the history. ' +
      'With a private channel in the project: an admin outside one gets 403 and a version older than a private channel’s last change gets 409, both `restore_crosses_private_channel`. ' +
      'While the Drive holds another person’s own folder, an admin without the account’s oversight policy gets 403 `restore_crosses_people_folders`. ' +
      'Once the project folder import made `/Project`: an admin who cannot write it gets 403 `restore_crosses_project_folder`. ' +
      'With `path_access` on, a version whose top level holds `Agents`, `Skills` or `Config` (any case) gets 409 `files_reserved_name_taken` naming them: those names show the config.',
    ...auth,
    request: {
      params: DriveParams,
      body: { required: true, content: { 'application/json': { schema: z.object({ versionId: z.string().min(1) }) } } },
    },
    responses: { 204: { description: 'Restored' }, ...errors(400, 401, 403, 404, 409, 503) },
  }),
  async (c) => {
    const caller = await loadDrive(c);
    if (!caller.subject.admin) fail(403, 'Only a project admin can restore Files');
    const { versionId } = c.req.valid('json') as { versionId: string };
    if (versionId === 'head' || !/^[A-Za-z0-9_-]{1,128}$/.test(versionId)) fail(400, 'Invalid version');
    const versionNotFound = (): never => fail(404, 'Version not found');
    refuseRestoreAcrossProjectFolder(caller);
    await refuseRestoreAcrossPrivateChannels(caller, versionId, versionNotFound);
    refuseRestoreAcrossPeopleFolders(caller);
    await refuseRestoreOfReservedNames(caller, versionId);
    try {
      await readDriveVolume(caller.drive, (volume) => restoreVolume(volume, versionId), versionNotFound);
    } catch (err) {
      if (err instanceof DriveStorageError && err.status === 404) versionNotFound();
      if (err instanceof DriveStorageError) fail(err.status, err.message, err.code);
      throw err;
    }
    noteDriveWrite(caller.drive.driveId);
    forgetDriveUsage(caller.drive.platinumVolumeName);
    return c.body(null, 204);
  },
);
