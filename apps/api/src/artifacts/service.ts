// Artifacts: paths in the project's Files volume shared as
// a doc (a Markdown file), a page (an HTML file, or a folder with
// index.html) or a file (a real .pptx, .xlsx, .csv, .pdf or .docx, opened in
// the Files viewer). The bytes are plain files in Files; agents and people write
// them like any file. History is the volume's commit log, restricted to the
// commits that changed the artifact's entry file. The `artifacts` row only says
// that a path is shared, how, and with whom.
//
// Who may do what (the routes enforce the project leaves first):
//   view   the creator, anyone in shared_with_user_ids, every project member
//          when visibility is `project` or `public`, anyone with the link
//          when `public` (the content server)
//   edit   who may write the path in Files (the folder rules of the drive),
//          and a person in edit_user_ids who may view it (never a session),
//          while the person who granted it (`edit_granted_by`) is still in the
//          project and writes the path in Files (`granterStanding`)
//   share  the creator, or project.artifact.manage (public: project.artifact.public)
//
// A private channel's folder (`/Channels/<space_id>`, `<space_id>` a private
// channel of the project) follows the one Drive rule
// (`onlyVisiblePrivateGrants`): only the channel's members, and only its own
// threads' tokens, reach its files. Any other root under `/Channels` is an
// ordinary folder. An artifact rooted there is viewed only
// by them, whatever its sharing, and is never `project` or `public`.
//
// The project folder (`/Project`, drives/project-folder.ts) follows repository
// access here as in the Drive routes. While Kortix owns it, an artifact there
// gives nothing beyond Files: only who may read its path in Files sees it
// (`mayView`), its sharing only narrows, and the content server serves none
// of it (`contentServed`).
//
// With `path_access` on (Drive-style Access Plan A4.4), a share with a person
// or a team counts in Files, so a share narrows what they may publish:
//   share   a private artifact with no recipient needs read on its path;
//           anything wider (project, public, a recipient), at share time or
//           by a later change, needs write (`PUBLISH_NEEDS`); read only
//           answers 403 `artifact_read_only`
//   view    the publisher must still read its path (`publisherReads`): a
//           revoked or narrowed share unpublishes their artifacts at the next
//           request (`artifactSight`). Its content (the content route, the
//           view URL, the public page) answers 404 to everyone; its
//           publisher alone still lists it, reads its metadata, renames,
//           narrows and deletes it. A new share publishes it again. No row
//           is deleted.
// `/Project` keeps its own rule above. Off: today's rules.
import { createHash } from 'node:crypto';
import { assertDriveFilesFit, assertDriveWriteFits, forgetDriveUsage } from '../drives/limits';
import { artifactFolders, artifacts, projectSessions } from '@kortix/db';
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { config } from '../config';
import { signStableChannelState } from '../channels/core/signed-state';
import { db } from '../shared/db';
import { qualifiedColumn } from '../shared/sql-qualified-column';
import { normalizeDrivePath } from '../drives/access';
import { folderAccessAtLeast, grantReachesSessions, pathWithinFolder, PRIVATE_CHANNELS_DIR, privateChannelFolderOf, type FolderAccess, type FolderGrant, type FolderLevel } from '../drives/folders';
import { PROJECT_ACTIONS } from '../iam/actions';
import { actorForUser } from '../iam/actor';
import { authorize } from '../iam/authorize';
import { pathLevel } from '../iam/path-access';
import { editGrantRefusal, editorsWithin, grantedEditors, grantersAfter, lapsedEditors, regrantedEditors, shareEditHolds, type GranterStanding } from './share-edit';
import { PROJECT_FOLDER_DIR } from '@kortix/shared';
import { projectDriveState, projectFolderOwned, projectFolderOwnsPath, type ProjectFolderRight } from '../drives/project-folder';
import {
  driveVolume,
  ensurePersonalFolder,
  ensureProjectDrive,
  getDrive,
  groupIdsOf,
  listFolderGrants,
  onlyVisiblePrivateGrants,
  privateChannelFoldersFor,
  projectFolderGrantFor,
  projectPrivateChannelFolders,
  readDriveVolume,
  readOnlyOutside,
  writeDriveVolume,
  type DriveRow,
  type PrivateChannelFolderAccess,
} from '../drives/service';
import {
  type DriveVolume,
  DriveStorageError,
  isKortixInternalPath,
  listVolumeCommits,
  listVolumeFiles,
  readVolumeFile,
  statVolumeFile,
  writeVolumeFiles,
} from '../drives/volumes';
import { volumeSameBytesStore, writeOnBase } from '../drives/same-bytes-write';
import { rewriteDeckTitle } from './deck-title';
import { logger } from '../lib/logger';
import { canvasTitle, docTitle, fileTitle, htmlTitle, kindFitsType, pickEntry, resolveArtifactKind, typeOfEntry, type ArtifactKind, type ArtifactType } from './formats';
import { entrySaves } from './versions';
import { CanvasError, parseCanvas } from '@kortix/shared/canvas';
export const ARTIFACT_VISIBILITIES = ['private', 'project', 'public'] as const;
export type ArtifactVisibility = (typeof ARTIFACT_VISIBILITIES)[number];
/** How far each visibility reaches: a higher rank is a wider share. */
const VISIBILITY_RANK: Record<ArtifactVisibility, number> = { private: 0, project: 1, public: 2 };
export type ArtifactRow = typeof artifacts.$inferSelect;
export type { ArtifactKind, ArtifactType };

export const MAX_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_PUBLISH_BYTES = 32 * 1024 * 1024;
/** How far back the history reads the Files commit log. */
const HISTORY_COMMITS = 200;
const ENTRIES = ['index.md', 'index.html', 'canvas.json'] as const;

/** What `pickEntry` could not decide, as the publisher reads it. */
const ENTRY_ERRORS = {
  missing_entry: 'An artifact needs an index.md (a doc), an index.html (a page), a canvas.json (a canvas) or a document file (.pptx, .xlsx, .csv, .pdf, .docx)',
  ambiguous_entry: 'The folder holds two documents of one kind: name the one to open with `entry`',
  not_an_entry: 'The entry must be one of the files: a .md, .html, canvas.json, .pptx, .xlsx, .xls, .csv, .tsv, .pdf or .docx',
} as const;

// Content URLs: served by artifacts/content-routes.ts. A view URL is valid for
// 12–18 h and stays the same within each 6 h window, so a refetch never
// reloads an open page.
const VIEW_TTL_MS = 12 * 60 * 60_000;
const VIEW_WINDOW_MS = 6 * 60 * 60_000;

function apiBase(): string {
  // Unset values are '' in config, so `||`: an empty string must fall through.
  return (config.ARTIFACT_CONTENT_URL || config.KORTIX_URL || 'http://localhost:8008').replace(/\/+$/, '');
}

/** A signed URL that shows the artifact: as it was at `commit`, or now when null. */
export function artifactViewUrl(artifactId: string, commit: string | null): string {
  const exp = Math.ceil((Date.now() + VIEW_TTL_MS) / VIEW_WINDOW_MS) * VIEW_WINDOW_MS;
  return `${apiBase()}/v1/artifacts/s/${signStableChannelState('artifact-view', { a: artifactId, c: commit }, exp)}/`;
}

/** The public URL of the raw page (no Kortix chrome). */
export function artifactPublicContentUrl(artifactId: string): string {
  return `${apiBase()}/v1/artifacts/p/${artifactId}/`;
}

export class ArtifactError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 413, message: string, readonly code?: string) {
    super(message);
    this.name = 'ArtifactError';
  }
}

const TYPES_BY_EXT: Record<string, string> = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', csv: 'text/csv; charset=utf-8', xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', pdf: 'application/pdf', wasm: 'application/wasm',
  // A `file` artifact's documents: a phone's web view opens them inline only under their own type.
  tsv: 'text/tab-separated-values; charset=utf-8',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ppt: 'application/vnd.ms-powerpoint',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

export function contentTypeFor(path: string): string {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return TYPES_BY_EXT[ext] ?? 'application/octet-stream';
}

export function isTextType(contentType: string): boolean {
  return /^(text\/|application\/(json|xml|javascript)\b|image\/svg\+xml)/.test(contentType);
}

/** A file path inside an artifact folder: relative, no `.`/`..`/empty segment. Null when it cannot be one. */
export function normalizeArtifactPath(raw: string): string | null {
  const value = raw.trim().replace(/^\/+/, '');
  if (!value || value.length > 512 || value.includes('\0') || value.includes('\\')) return null;
  const parts = value.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  return parts.join('/');
}

const join = (folder: string, rel: string) => (folder === '/' ? `/${rel}` : `${folder}/${rel}`);

/** The entry file's path in Files. */
export function entryPath(row: Pick<ArtifactRow, 'root' | 'entry'>): string {
  return join(row.root, row.entry);
}

/** The Files path the artifact shares: its folder, or its single file. */
export function sharedPath(row: Pick<ArtifactRow, 'root' | 'entry' | 'folder'>): string {
  return row.folder ? row.root : entryPath(row);
}

export interface FileInput {
  /** UTF-8 text. */
  content?: string;
  /** Bytes, base64. */
  content_base64?: string;
}

export interface Author {
  userId: string;
  sessionId: string | null;
}

/**
 * Where an artifact is grouped: a space slug and/or an owning agent. Grouping
 * only: nothing derives access from it. Null clears a field.
 */
export interface Binding {
  folder_id?: string | null;
  space?: string | null;
  agent?: string | null;
}

/** The agent of the publishing session, when the body names none: grouping happens without manual tagging. */
async function bindingAtCreate(author: Author, input: Binding): Promise<{ space: string | null; agent: string | null }> {
  let agent = input.agent;
  if (agent === undefined && author.sessionId) {
    const [session] = await db.select({ agentName: projectSessions.agentName }).from(projectSessions)
      .where(eq(projectSessions.sessionId, author.sessionId)).limit(1);
    agent = session?.agentName ?? null;
  }
  return { space: input.space ?? null, agent: agent ?? null };
}

/** Who asks, as the Files folder rules see them. */
export interface Viewer {
  userId: string;
  /**
   * `path_access` resolves on for the project (the route's row): a share with
   * the person, or a team of theirs, made on or after 2026-11-03 counts
   * (drives/service.ts `listFolderGrants`), never for a session-bound
   * credential (`grantReachesSessions`). Publishing then needs write
   * (`PUBLISH_NEEDS`), and an artifact shows only while its publisher reads
   * its path (`publisherReads`). Absent: off.
   */
  peopleGrants?: boolean;
  /** project.write: admin of every folder in Files (the Files rule for saving). */
  projectWrite: boolean;
  /** project.artifact.manage: may change how any artifact they can view is shared. */
  manageAny: boolean;
  /** project.artifact.write, for the role and an agent's grant: without it no save passes the route. Absent: yes. */
  artifactWrite?: boolean;
  /** `artifact_feature_flag` resolves on: a share to edit (`edit_user_ids`) counts and may be granted. Absent: off. */
  editShares?: boolean;
  /** The `canvas` flag resolves on: canvas artifacts may be published, shared and saved. Absent: off. */
  canvas?: boolean;
  /**
   * The private channel folders the caller may see (`privateChannelFoldersFor`,
   * with the caller's session binding): a token reaches only its own thread's channel.
   */
  privateFolders: ReadonlySet<string>;
  /** Every private channel folder of the project (`privateChannelFoldersFor`): only these paths are reserved. */
  allPrivateFolders: ReadonlySet<string>;
  /**
   * The caller is a private channel's thread (`sessionPrivateChannelFolder`):
   * it writes only this folder, and publishes there. Null otherwise.
   */
  channelFolder: string | null;
  /** The session-bound credential's session (`callerKortixSessionId`), null for a person: it reaches `/Project` at its session's mount level. */
  boundSessionId: string | null;
  /** The person's project rights that `/Project` follows, asked as the Drive routes ask them. */
  projectRights: (action: ProjectFolderRight) => Promise<boolean>;
}

async function accessAt(drive: DriveRow, path: string, viewer: Viewer, level: FolderLevel): Promise<boolean> {
  return folderAccessAtLeast(await levelAt(drive, path, viewer), level);
}

/** What the viewer may do at `path` in Files: the Files level of `pathLevel`. */
async function levelAt(drive: DriveRow, path: string, viewer: Viewer): Promise<FolderAccess> {
  // `path_access` on: a person's shares count (A2.6), and a team's through the person's teams; a session's never (AD12).
  const people = !!viewer.peopleGrants;
  let grants = onlyVisiblePrivateGrants(await listFolderGrants(drive, { people }), { all: viewer.allPrivateFolders, visible: viewer.privateFolders });
  if (viewer.boundSessionId) grants = grants.filter(grantReachesSessions);
  const groupIds = people && !viewer.boundSessionId ? await groupIdsOf(viewer.userId, drive.accountId) : undefined;
  // `/Project` follows repository access, as in the Drive routes (`driveSubjectFor`):
  // once the import made it, the admin rule stops there and only the grant Kortix
  // computes reaches it. Both cover `/Project` alone, so another path reads nothing more.
  const state = pathWithinFolder(path, PROJECT_FOLDER_DIR) ? await projectDriveState(drive.projectId!) : null;
  const projectFolder = state ? await projectFolderGrantFor(drive, state, viewer.userId, viewer.boundSessionId, viewer.projectRights) : null;
  if (projectFolder) grants = [...grants, projectFolder];
  if (viewer.channelFolder) grants = readOnlyOutside(grants, viewer.channelFolder);
  return pathLevel(
    {
      files: {
        grants,
        subject: {
          userId: viewer.userId,
          ...(groupIds ? { groupIds } : {}),
          admin: viewer.projectWrite && !viewer.channelFolder,
          privateChannelFolders: viewer.allPrivateFolders,
          projectFolderMade: state ? state.projectFolderMade : false,
          pathAccess: state?.pathAccess === true,
        },
      },
    },
    'files',
    path,
  );
}

/**
 * What showing a path to more people than its publisher needs on the path
 * while `path_access` is on (Drive-style Access Plan A4.4): a share as
 * `project` or `public`, and a change to a wider visibility or a new
 * recipient. Write: a share with a person or a team counts then, and one at
 * read lets them open the files in Files, not show them to anyone else. A
 * private share with no recipient needs only read. Off: read, as before (an
 * owner or admin holds manage everywhere it reaches).
 */
const PUBLISH_NEEDS: FolderLevel = 'write';

/** 403 `artifact_read_only` when `path_access` is on and `level` is below {@link PUBLISH_NEEDS}. */
function refuseReadOnlyPublish(viewer: Viewer, level: FolderAccess): void {
  if (viewer.peopleGrants && !folderAccessAtLeast(level, PUBLISH_NEEDS)) {
    throw new ArtifactError(403, 'You can only read this in Files: showing it to more people needs write access to it', 'artifact_read_only');
  }
}

/** The publisher's Files facts that do not depend on the drive: one read each per request. */
interface PublisherFacts {
  admin: boolean;
  groupIds: ReadonlySet<string>;
  folders: PrivateChannelFolderAccess;
}

/** Reads the drive's grants and each publisher's facts once, for every artifact of one request. */
export type PublisherCheck = (row: ArtifactRow) => Promise<boolean>;

/**
 * Does the artifact's publisher still read its path in Files (Drive-style
 * Access Plan A4.4)? Asked only while `path_access` is on, outside the
 * project folder Kortix owns (that one keeps its own rule). The publisher is
 * the person who shared it, also through a session of theirs, as Files sees
 * a person: their shares and their teams' (`listFolderGrants` with people),
 * their own folder and private channels, and the admin reach of
 * `project.write`. Their role is asked as it stands, not at a request's MFA
 * level (they are not the caller: `launcherMayReadRepository`). Read or more
 * keeps the artifact; less hides it from everyone (404), until a share gives
 * it back.
 */
export function publisherReads(): PublisherCheck {
  // Per request: dropped with the closure.
  const drives = new Map<string, Promise<FolderGrant[] | null>>();
  const people = new Map<string, Promise<PublisherFacts>>();
  return async (row) => {
    let loading = drives.get(row.driveId);
    if (!loading) {
      loading = getDrive(row.driveId).then((d) => (d ? listFolderGrants(d, { people: true }) : null));
      drives.set(row.driveId, loading);
    }
    const grants = await loading;
    if (!grants) return false;
    const key = `${row.createdByUserId}|${row.projectId}`;
    let facts = people.get(key);
    if (!facts) {
      facts = publisherFacts(row.createdByUserId, row.accountId, row.projectId);
      people.set(key, facts);
    }
    const { admin, groupIds, folders } = await facts;
    const level = pathLevel(
      {
        files: {
          grants: onlyVisiblePrivateGrants(grants, folders),
          // Never in a `/Project` Kortix owns (the caller asks it apart), so its admin stop does not apply.
          subject: { userId: row.createdByUserId, groupIds, admin, privateChannelFolders: folders.all, projectFolderMade: false },
        },
      },
      'files',
      sharedPath(row),
    );
    return folderAccessAtLeast(level, 'read');
  };
}

async function publisherFacts(userId: string, accountId: string, projectId: string): Promise<PublisherFacts> {
  const [verdict, groupIds, folders] = await Promise.all([
    authorize(actorForUser(userId, accountId, { mfaAal: 'aal2' }), PROJECT_ACTIONS.PROJECT_WRITE, { type: 'project', id: projectId }),
    groupIdsOf(userId, accountId),
    privateChannelFoldersFor(projectId, userId, null),
  ]);
  return { admin: verdict.allowed, groupIds, folders };
}

/** The private channel folder `root` is in, or null. Reads the project's private channels only for a root under `/Channels`. */
async function privateFolderOfRoot(projectId: string, root: string): Promise<string | null> {
  if (root === PRIVATE_CHANNELS_DIR || !pathWithinFolder(root, PRIVATE_CHANNELS_DIR)) return null;
  return privateChannelFolderOf(root, await projectPrivateChannelFolders(projectId));
}

/** The private channel folder an artifact lives in, or null. */
export function artifactPrivateFolder(row: Pick<ArtifactRow, 'root' | 'projectId'>): Promise<string | null> {
  return privateFolderOfRoot(row.projectId, row.root);
}

/** A private channel's file never leaves the channel as an artifact: 403 for `project` or `public` there. `folder`: the private channel folder of the artifact, or null. */
function refuseWiderThanChannel(folder: string | null, visibility: ArtifactVisibility | undefined): void {
  if (visibility && visibility !== 'private' && folder) {
    throw new ArtifactError(403, 'An artifact in a private channel stays private to the channel’s members', 'private_channel');
  }
}

/**
 * 400 `project_folder_not_shareable` for a path in the project folder while Kortix owns it:
 * who reaches it follows repository access, as `PUT /v1/drives/:id/access` refuses.
 */
async function refuseProjectFolderShare(projectId: string, path: string): Promise<void> {
  if (await projectFolderOwnsPath(projectId, path)) {
    throw new ArtifactError(400, `${PROJECT_FOLDER_DIR} follows repository access, so nothing in it is shared as an artifact. Share a copy from your own folder.`, 'project_folder_not_shareable');
  }
}

/** 400 kind_mismatch when `kind` does not go with the artifact: doc with a doc, a file's own kind with a file, the others with html. */
function refuseKindMismatch(kind: ArtifactKind | undefined | null, type: string, entry: string): void {
  if (kind && !kindFitsType(kind, type, entry)) {
    throw new ArtifactError(400, type === 'file'
      ? `${entry} is not ${kind}: a file's kind is its extension's`
      : kind === 'doc'
        ? 'kind doc is only for a doc (index.md)'
        : kind === 'canvas' || type === 'canvas'
          ? 'kind canvas is only for a canvas (canvas.json), and a canvas has no other kind'
          : `kind ${kind} is only for an html artifact (index.html)`, 'kind_mismatch');
  }
}

function decodeFile(path: string, file: FileInput): Uint8Array<ArrayBuffer> {
  if (typeof file.content === 'string') return new Uint8Array(Buffer.from(file.content, 'utf8'));
  if (typeof file.content_base64 === 'string') return new Uint8Array(Buffer.from(file.content_base64, 'base64'));
  throw new ArtifactError(400, `File ${path} needs content or content_base64`, 'invalid_file');
}

function encodeFiles(files: Record<string, FileInput>) {
  const out: Array<{ rel: string; bytes: Uint8Array<ArrayBuffer> }> = [];
  let total = 0;
  for (const [raw, file] of Object.entries(files)) {
    const rel = normalizeArtifactPath(raw);
    if (!rel) throw new ArtifactError(400, `Invalid file path: ${raw}`, 'invalid_path');
    const bytes = decodeFile(rel, file);
    if (bytes.byteLength > MAX_FILE_BYTES) throw new ArtifactError(413, `${rel} is larger than 16 MB`, 'file_too_large');
    total += bytes.byteLength;
    out.push({ rel, bytes });
  }
  if (total > MAX_PUBLISH_BYTES) throw new ArtifactError(413, 'One publish carries at most 32 MB', 'publish_too_large');
  return out;
}

/** The names a new artifact gets before anyone names it (the starters, an empty page). */
const UNNAMED = new Set(['Untitled', 'Untitled doc', 'Untitled page', 'Untitled deck', 'Untitled canvas']);

function titleOf(type: ArtifactType, text: string): string | null {
  if (type === 'file') return null;
  if (type === 'canvas') return canvasTitle(text);
  return type === 'doc' ? docTitle(text) : htmlTitle(text);
}

/** 403 feature_disabled: canvas artifacts exist only where the `canvas` flag is on. */
function refuseCanvasOff(on: boolean | undefined): void {
  if (!on) throw new ArtifactError(403, 'Canvas is off for this workspace. Turn on the `canvas` flag in Settings → Feature flags.', 'feature_disabled');
}

/** 400 invalid_canvas when a canvas.json cannot be drawn: the message says what to fix. */
function refuseBadCanvas(text: string): void {
  try {
    parseCanvas(text);
  } catch (err) {
    if (err instanceof CanvasError) throw new ArtifactError(400, `canvas.json: ${err.message}`, 'invalid_canvas');
    throw err;
  }
}

function slugify(value: string): string {
  return value.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'untitled';
}

async function exists(volume: DriveVolume, path: string): Promise<boolean> {
  try {
    await statVolumeFile(volume, path);
    return true;
  } catch (err) {
    if (err instanceof DriveStorageError && err.status === 404) return false;
    throw err;
  }
}

/**
 * Publish new files as an artifact in the author's own folder in Files: a
 * folder `/Users/<them>/Artifacts/<slug>/` with `index.md` or `index.html`
 * and everything beside it (a doc's images and videos land there too). From a
 * private channel's thread (`channelFolder`) it lands in that channel's
 * `Artifacts/` folder instead, and stays private to the channel.
 */
export async function publishNew(
  scope: { accountId: string; projectId: string },
  author: Author,
  input: { title?: string; description?: string | null; visibility?: ArtifactVisibility; kind?: ArtifactKind; entry?: string; files: Record<string, FileInput> } & Binding,
  channelFolder: string | null = null,
  /** Feature gates of the caller's project. Internal callers that are not a person's request leave the default. */
  gates: { canvas: boolean } = { canvas: true },
): Promise<ArtifactRow> {
  if (input.folder_id) await requireArtifactFolder(scope.projectId, input.folder_id);
  if (channelFolder) refuseWiderThanChannel(channelFolder, input.visibility);
  const files = encodeFiles(input.files);
  const picked = pickEntry(files.map((f) => f.rel), input.entry === undefined ? undefined : normalizeArtifactPath(input.entry) ?? '');
  if ('error' in picked) throw new ArtifactError(400, ENTRY_ERRORS[picked.error], picked.error);
  const entry = picked.entry;
  const type = typeOfEntry(entry)!;
  refuseKindMismatch(input.kind, type, entry);
  const entryText = type === 'file' ? '' : new TextDecoder().decode(files.find((f) => f.rel === entry)!.bytes);
  if (type === 'canvas') refuseCanvasOff(gates.canvas);
  if (type === 'canvas') refuseBadCanvas(entryText);
  const title = input.title?.trim() || (type === 'file' ? fileTitle(entry) : titleOf(type, entryText)) || 'Untitled';
  const drive = await ensureProjectDrive(scope.accountId, scope.projectId);
  // The project's Files limits hold for an Artifact as for any upload (drives/limits.ts).
  await assertDriveWriteFits(drive, { sizes: files.map((f) => f.bytes.byteLength) });
  const home = channelFolder ?? (await ensurePersonalFolder(drive, author.userId));
  const written = await writeDriveVolume(drive, async (volume) => {
    const base = join(join(home, 'Artifacts'), slugify(title));
    let candidate = base;
    for (let n = 2; await exists(volume, candidate); n++) candidate = `${base}-${n}`;
    // One commit: the whole folder lands at once, as one version in the history.
    await writeVolumeFiles(volume, files.map((f) => ({ path: join(candidate, f.rel), bytes: f.bytes })), { overwrite: false });
    return { root: candidate };
  });
  forgetDriveUsage(drive.platinumVolumeName);
  const binding = await bindingAtCreate(author, input);
  const row = await insertGalleryArtifact({
    projectId: scope.projectId, accountId: scope.accountId, driveId: drive.driveId,
    root: written.root, entry, folder: true, title, type, kind: type === 'file' ? null : input.kind ?? null,
    description: input.description ?? null, visibility: input.visibility ?? 'private',
    createdByUserId: author.userId, createdBySessionId: author.sessionId, galleryFolderId: input.folder_id ?? null,
    ...binding,
  }, true);
  return row;
}

/**
 * Share a path that is already in Files: a `.md` or `.html` file, a document
 * file (.pptx, .xlsx, .csv, .pdf, .docx), or a folder with an index.md,
 * an index.html or a document at its top. The caller must be able to read it
 * (404 otherwise); with `path_access` on, to write it for a `project` or
 * `public` share (403 `artifact_read_only`, {@link PUBLISH_NEEDS}).
 */
export async function share(
  scope: { accountId: string; projectId: string },
  author: Author,
  viewer: Viewer,
  input: { path: string; title?: string; description?: string | null; visibility?: ArtifactVisibility; kind?: ArtifactKind } & Binding,
): Promise<ArtifactRow> {
  if (input.folder_id) await requireArtifactFolder(scope.projectId, input.folder_id);
  const path = normalizeDrivePath(input.path);
  if (!path || path === '/') throw new ArtifactError(400, 'Name a file or a folder in Files', 'invalid_path');
  const drive = await ensureProjectDrive(scope.accountId, scope.projectId);
  const level = await levelAt(drive, path, viewer);
  if (!folderAccessAtLeast(level, 'read')) throw new ArtifactError(404, 'File or folder not found', 'not_found');
  // An artifact would show the project folder's content to people its repository access leaves out.
  await refuseProjectFolderShare(scope.projectId, path);
  if (input.visibility && input.visibility !== 'private') refuseReadOnlyPublish(viewer, level);
  const target = await readDriveVolume(drive, async (volume) => {
    const stat = await statVolumeFile(volume, path).catch((err) => {
      if (err instanceof DriveStorageError && err.status === 404) return null;
      throw err;
    });
    if (!stat) return null;
    if (stat.type === 'dir') {
      for (const e of ENTRIES) if (await exists(volume, join(path, e))) return { root: path, entry: e, folder: true };
      // No index: a document at the top of the folder (deck.pptx before its deck.pdf).
      const prefix = `${path}/`;
      const top = (await listVolumeFiles(volume, path, false))
        .filter((e) => e.type === 'file' && !isKortixInternalPath(e.path))
        .map((e) => e.path.startsWith(prefix) ? e.path.slice(prefix.length) : e.path.slice(e.path.lastIndexOf('/') + 1));
      const picked = pickEntry(top);
      if ('error' in picked) {
        throw new ArtifactError(400, picked.error === 'ambiguous_entry'
          ? ENTRY_ERRORS.ambiguous_entry
          : 'A folder needs an index.md, an index.html, a canvas.json or a document file (.pptx, .xlsx, .csv, .pdf, .docx) to be an artifact', picked.error === 'ambiguous_entry' ? 'ambiguous_entry' : 'missing_entry');
      }
      return { root: path, entry: picked.entry, folder: true };
    }
    const name = path.split('/').pop()!;
    const parent = path.slice(0, path.lastIndexOf('/')) || '/';
    // A document file is an artifact on its own: only that file is served.
    if (typeOfEntry(name) === 'file') return { root: parent, entry: name, folder: false };
    // A page is always a folder: its images, scripts and media sit next to it.
    // An index file stands for its folder; any other file is refused.
    if ((ENTRIES as readonly string[]).includes(name) && parent !== '/') return { root: parent, entry: name, folder: true };
    throw new ArtifactError(400, `An artifact is a folder. Share the folder that holds ${name} (with an index.md or index.html), or publish the file to make one`, 'share_folder');
  }, () => null);
  if (!target) throw new ArtifactError(404, 'File or folder not found', 'not_found');
  if (input.visibility && input.visibility !== 'private') {
    refuseWiderThanChannel(await privateFolderOfRoot(scope.projectId, target.root), input.visibility);
  }
  const type = typeOfEntry(target.entry)!;
  if (type === 'canvas') refuseCanvasOff(viewer.canvas);
  refuseKindMismatch(input.kind, type, target.entry);
  // A document's bytes say nothing of its title: its name does.
  const text = type === 'file' ? '' : await (await readVolumeFile(driveVolume(drive), join(target.root, target.entry))).text();
  const binding = await bindingAtCreate(author, input);
  const row = await insertGalleryArtifact({
    projectId: scope.projectId, accountId: scope.accountId, driveId: drive.driveId,
    root: target.root, entry: target.entry, folder: target.folder, type, kind: type === 'file' ? null : input.kind ?? null,
    title: input.title?.trim() || (type === 'file' ? fileTitle(target.entry) : titleOf(type, text)) || target.entry,
    description: input.description ?? null, visibility: input.visibility ?? 'private',
    createdByUserId: author.userId, createdBySessionId: author.sessionId, galleryFolderId: input.folder_id ?? null,
    ...binding,
  });
  return row;
}

async function driveOf(row: ArtifactRow): Promise<DriveRow> {
  const drive = await getDrive(row.driveId);
  if (!drive) throw new ArtifactError(404, 'Files not found', 'not_found');
  return drive;
}

/**
 * May the viewer change the artifact's files, and through what: `files` when Files lets them write
 * its path, `share` when its creator shared it with them to edit (`edit_user_ids`, only through the
 * artifact, never a session-bound credential), null otherwise.
 */
export async function writeAccess(row: ArtifactRow, viewer: Viewer): Promise<'files' | 'share' | null> {
  if (await accessAt(await driveOf(row), sharedPath(row), viewer, 'write')) return 'files';
  return (await sharedToEdit(row, viewer)) ? 'share' : null;
}

/** May the viewer change the artifact's files? See `writeAccess`. */
export async function mayWrite(row: ArtifactRow, viewer: Viewer): Promise<boolean> {
  return (await writeAccess(row, viewer)) !== null;
}

/** May the viewer write the artifact's path in Files itself (not through a share)? */
export async function filesWrite(row: ArtifactRow, viewer: Viewer): Promise<boolean> {
  return accessAt(await driveOf(row), sharedPath(row), viewer, 'write');
}

/**
 * A person named in `edit_user_ids` of a private artifact they may view, with the feature on; never
 * a session, never its creator. Their granter must still be in the project and write its path in
 * Files (`granterStanding`): asked last, only for a named editor, once per request.
 */
async function sharedToEdit(row: ArtifactRow, viewer: Viewer): Promise<boolean> {
  if (!viewer.editShares || viewer.boundSessionId || !canView(row, viewer)) return false;
  return shareEditHolds(row, viewer.userId, (granterId) => granterStanding(row, granterId, viewer));
}

/**
 * The people named as editors whose share does not let them edit now (`lapsedEditors`): for the
 * share dialog of a person who may manage it, with the feature on. Empty for anyone else.
 */
export async function lapsedEditUserIds(row: ArtifactRow, viewer: Viewer): Promise<string[]> {
  if (!viewer.editShares || row.visibility !== 'private' || row.editUserIds.length === 0 || !canManage(row, viewer)) return [];
  return lapsedEditors(row, (granterId) => granterStanding(row, granterId, viewer));
}

/**
 * The granter of an edit share as Files sees them now, by the check `editGrantRefusal` used when
 * they granted it (`filesWrite`): the person (never a session), their role as it stands (not at a
 * request's MFA level: they are not the caller), their teams' and their own shares under the
 * project's `path_access`. Out of the project (no project.read): no standing at all.
 */
async function granterStanding(row: ArtifactRow, granterId: string, viewer: Pick<Viewer, 'peopleGrants'>): Promise<GranterStanding> {
  const actor = actorForUser(granterId, row.accountId, { mfaAal: 'aal2' });
  const project = { type: 'project' as const, id: row.projectId };
  const [member, admin, folders] = await Promise.all([
    authorize(actor, PROJECT_ACTIONS.PROJECT_READ, project),
    authorize(actor, PROJECT_ACTIONS.PROJECT_WRITE, project),
    privateChannelFoldersFor(row.projectId, granterId, null),
  ]);
  if (!member.allowed) return { member: false, filesWrite: false };
  const granter: Viewer = {
    userId: granterId,
    peopleGrants: viewer.peopleGrants,
    projectWrite: admin.allowed,
    manageAny: false,
    privateFolders: folders.visible,
    allPrivateFolders: folders.all,
    channelFolder: null,
    boundSessionId: null,
    projectRights: async (action) => (await authorize(actor, action, project)).allowed,
  };
  return { member: true, filesWrite: await filesWrite(row, granter) };
}

/** One async answer, asked at most once. */
function memo<T>(ask: () => Promise<T>): () => Promise<T> {
  let answer: Promise<T> | null = null;
  return () => (answer ??= ask());
}

/** Storage ETags are content identities. Old storage without them hashes bytes, never timestamps. */
async function fileRevision(volume: DriveVolume, path: string, version: string | null, at?: string): Promise<string> {
  if (version) return version;
  const bytes = await (await readVolumeFile(volume, path, undefined, at)).arrayBuffer();
  return createHash('sha256').update(new Uint8Array(bytes)).digest('hex');
}

/** The entry file's current version (its ETag): what `base_version` names. Null when the file is gone. */
export async function entryVersion(row: ArtifactRow, at?: string): Promise<string | null> {
  const drive = await driveOf(row);
  return readDriveVolume(drive, async (volume) => (await statVolumeFile(volume, entryPath(row), at)).version, () => null)
    .catch((err) => {
      if (err instanceof DriveStorageError && err.status === 404) return null;
      throw err;
    });
}

/**
 * Write new content to the artifact's path in Files. A single-file artifact
 * takes only its entry; a folder takes any file inside it. `base_version`
 * (the entry's version the caller read) makes the entry write conditional:
 * someone else's save in between answers 409.
 */
export async function publishChanges(
  row: ArtifactRow,
  input: { title?: string; description?: string | null; kind?: ArtifactKind; files: Record<string, FileInput>; base_version?: string },
  /** Feature gates of the caller's project. Internal callers that are not a person's request leave the default. */
  gates: { canvas: boolean } = { canvas: true },
): Promise<ArtifactRow> {
  if (row.type === 'canvas') refuseCanvasOff(gates.canvas);
  refuseKindMismatch(input.kind, row.type, row.entry);
  const drive = await driveOf(row);
  const encoded = encodeFiles(input.files);
  // A single-file artifact takes its entry under any name of the same kind
  // (`index.md` for a doc, a renamed `deck-v2.pptx` for a deck).
  // A file artifact never takes `index.md`/`index.html`: that would write text over a deck.
  const standsForEntry = (rel: string) => row.type === 'file'
    ? encoded.length === 1 && typeOfEntry(rel) === 'file' && rel.split('.').pop()!.toLowerCase() === row.entry.split('.').pop()!.toLowerCase()
    : row.type === 'canvas' ? rel === 'canvas.json' : rel === 'index.md' || rel === 'index.html';
  const files = encoded.map((f) => ({ ...f, rel: row.folder || !standsForEntry(f.rel) ? f.rel : row.entry }));
  if (!row.folder && files.some((f) => f.rel !== row.entry)) throw new ArtifactError(400, `This artifact is one file: publish only ${row.entry}`, 'single_file');
  const canvasEntry = row.type === 'canvas' ? files.find((f) => f.rel === row.entry) : undefined;
  if (canvasEntry) refuseBadCanvas(new TextDecoder().decode(canvasEntry.bytes));
  // A save overwrites: it gets credit for the files it replaces.
  await assertDriveFilesFit(drive, files.map((f) => ({ path: join(row.root, f.rel), bytes: f.bytes.byteLength })), { overwrite: true });
  try {
    await writeDriveVolume(drive, async (volume) => {
      // A conditional save writes its entry alone (If-Match), after the assets
      // it may point at; anything else lands in one commit.
      const conditional = input.base_version ? files.find((f) => f.rel === row.entry) : undefined;
      await writeVolumeFiles(volume, files.filter((f) => f !== conditional).map((f) => ({ path: join(row.root, f.rel), bytes: f.bytes })), { overwrite: true });
      if (conditional) await writeOnBase(volumeSameBytesStore(volume), join(row.root, conditional.rel), conditional.bytes, input.base_version!);
    });
  } catch (err) {
    if (err instanceof DriveStorageError && err.code === 'file_changed') {
      throw new ArtifactError(409, 'Someone saved a newer version after the one you edited. Read it again and merge your change.', 'version_conflict');
    }
    throw err;
  }
  forgetDriveUsage(drive.platinumVolumeName);
  // The title is the artifact's name: a save keeps it unless it sets one. Only
  // an artifact still named like a starter follows its first heading.
  // ponytail: a fixed list of starter names; a `named` flag if more creation paths appear.
  const entry = files.find((f) => f.rel === row.entry);
  const derived = entry && row.type !== 'file' ? titleOf(row.type as ArtifactType, new TextDecoder().decode(entry.bytes)) : null;
  const saved = await db.transaction(async (tx) => {
    const [current] = await tx.select().from(artifacts).where(eq(artifacts.artifactId, row.artifactId)).for('update');
    if (!current) throw new ArtifactError(404, 'Artifact not found', 'not_found');
    const title = input.title?.trim() || (UNNAMED.has(current.title) ? derived : null);
    const [updated] = await tx.update(artifacts).set({
      updatedAt: new Date(),
      ...(title ? { title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.kind && row.type !== 'file' ? { kind: input.kind } : {}),
    }).where(eq(artifacts.artifactId, row.artifactId)).returning();
    return updated!;
  });
  return saved;
}

export interface ArtifactVersion {
  /** The Files commit that made this version: what `at` reads and `restore` brings back. */
  id: string;
  /** 1 for the oldest version in the history window. */
  number: number;
  created_at: string;
}

/**
 * The artifact's history from the Files commit log, newest first: every commit
 * that saved the entry file (see {@link entrySaves}). Reads the last
 * HISTORY_COMMITS commits of Files.
 * ponytail: one stat per commit (16 at a time); a per-path log from Platinum would make this one call.
 */
export async function listVersions(row: ArtifactRow): Promise<ArtifactVersion[]> {
  const drive = await driveOf(row);
  return readDriveVolume(drive, async (volume) => {
    const commits = (await listVolumeCommits(volume, HISTORY_COMMITS)).filter((c) => c.kind !== 'init').reverse();
    const stats: Array<{ size: number; mtime: number } | null> = new Array(commits.length).fill(null);
    for (let i = 0; i < commits.length; i += 16) {
      await Promise.all(commits.slice(i, i + 16).map(async (c, j) => {
        try {
          stats[i + j] = await statVolumeFile(volume, entryPath(row), c.id);
        } catch (err) {
          if (!(err instanceof DriveStorageError && err.status === 404)) throw err;
        }
      }));
    }
    const saves = entrySaves(commits.map((commit, i) => ({ commit, stat: stats[i] ?? null })));
    return saves.map((c, i) => ({ id: c.id, number: i + 1, created_at: c.created_at })).reverse();
  }, () => []);
}

/** Bring an old version back: its entry file (and, for a folder, every file it had) written again, as a new save. */
export async function restoreVersion(row: ArtifactRow, commit: string): Promise<ArtifactRow> {
  const files: Record<string, FileInput> = {};
  for (const f of await listFiles(row, commit)) {
    const bytes = new Uint8Array(await (await readArtifactFile(row, f.path, commit)).arrayBuffer());
    files[f.path] = { content_base64: Buffer.from(bytes).toString('base64') };
  }
  if (!Object.keys(files).length) throw new ArtifactError(404, 'Version not found', 'version_not_found');
  return publishChanges(row, { files });
}

/** The artifact's files, now or at a commit: a folder's tree, or the single file. */
export async function listFiles(row: ArtifactRow, at?: string): Promise<Array<{ path: string; size: number; content_type: string; revision?: string }>> {
  const drive = await driveOf(row);
  return readDriveVolume(drive, async (volume) => {
    if (!row.folder) {
      const stat = await statVolumeFile(volume, entryPath(row), at);
      return [{ path: row.entry, size: stat.size, content_type: contentTypeFor(row.entry), revision: await fileRevision(volume, entryPath(row), stat.version, at) }];
    }
    const prefix = row.root === '/' ? '/' : `${row.root}/`;
    const entries = (await listVolumeFiles(volume, row.root, true, undefined, at))
      .filter((e) => e.type === 'file' && !isKortixInternalPath(e.path));
    const files: Array<{ path: string; size: number; content_type: string; revision: string }> = [];
    // Listing mtimes miss timestamp-preserving edits. Stat returns the storage ETag without reading bytes.
    // ponytail: one stat per file, 16 at a time; use listing ETags if storage adds them.
    for (let i = 0; i < entries.length; i += 16) {
      files.push(...await Promise.all(entries.slice(i, i + 16).map(async (e) => {
        try {
          const stat = await statVolumeFile(volume, e.path, at);
          return { path: e.path.slice(prefix.length), size: stat.size, content_type: contentTypeFor(e.path), revision: await fileRevision(volume, e.path, stat.version, at) };
        } catch (err) {
          // Files can disappear after listing, including during a versionless content read.
          if (err instanceof DriveStorageError && err.status === 404
            && err.code !== 'volume_not_found' && err.code !== 'read_point_gone') return null;
          throw err;
        }
      })).then(files => files.filter(file => file !== null)));
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }, () => []);
}

/**
 * The names at the top of the artifact's folder, without a stat per file: the
 * public page lists its downloads from them (a deck and its PDF copy). A
 * folder ends in `/`, so a page with an `assets/` folder reads as a bundle. A
 * single-file artifact has only its entry.
 */
export async function topLevelFiles(row: ArtifactRow): Promise<string[]> {
  if (!row.folder) return [row.entry];
  const drive = await driveOf(row);
  const prefix = row.root === '/' ? '/' : `${row.root}/`;
  return readDriveVolume(drive, async (volume) => (await listVolumeFiles(volume, row.root, false))
    .filter((e) => e.type !== 'symlink' && !isKortixInternalPath(e.path))
    .map((e) => `${e.path.slice(prefix.length)}${e.type === 'dir' ? '/' : ''}`)
    .filter((path) => path !== '' && path !== '/' && !path.slice(0, -1).includes('/'))
    .sort(), () => [row.entry]);
}

/** One file of the artifact, now or at a commit; `range` reads part of it (video seeking). A single-file artifact serves only its entry. */
export async function readArtifactFile(row: ArtifactRow, rel: string, at?: string | null, range?: string): Promise<Response> {
  if (!row.folder && rel !== row.entry) throw new DriveStorageError(404, 'File not found');
  const drive = await driveOf(row);
  return readVolumeFile(driveVolume(drive), join(row.root, rel), range, at ?? undefined);
}

export async function getArtifact(projectId: string, artifactId: string): Promise<ArtifactRow | null> {
  const [row] = await db.select().from(artifacts)
    .where(and(eq(artifacts.projectId, projectId), eq(artifacts.artifactId, artifactId))).limit(1);
  return row ?? null;
}

/** For the content server: the artifact by id alone. */
export async function getArtifactById(artifactId: string): Promise<ArtifactRow | null> {
  const [row] = await db.select().from(artifacts).where(eq(artifacts.artifactId, artifactId)).limit(1);
  return row ?? null;
}

export type ListScope = 'all' | 'mine' | 'shared' | 'pinned';

/** The artifacts of a project the viewer may view (`mayView`), newest change first. */
export async function listArtifacts(
  projectId: string,
  viewer: Viewer,
  opts: { scope: ListScope; type?: string; q?: string; limit: number; space?: string; agents?: string[]; unbound?: boolean; folder_id?: string; session_id?: string },
) {
  const userId = viewer.userId;
  const visible = sql`(${artifacts.visibility} <> 'private' or ${artifacts.createdByUserId} = ${userId} or ${userId}::uuid = any(${artifacts.sharedWithUserIds}))`;
  // A private channel's artifacts only for its members (the twin of canView):
  // none rooted in a private channel folder the viewer may not see.
  const hidden = [...viewer.allPrivateFolders].filter((folder) => !viewer.privateFolders.has(folder));
  // Qualified: inside the subquery a bare `root` must bind to the outer artifacts row.
  const root = qualifiedColumn(artifacts.root);
  const inChannel = sql`not exists (select 1 from unnest(${`{${hidden.join(',')}}`}::text[]) f where ${root} = f or ${root} like f || '/%')`;
  const filters = [eq(artifacts.projectId, projectId), visible, inChannel];
  // A space: rows bound to it, plus rows with no space owned by one of its
  // agents (the caller passes them, so the server needs no manifest).
  if (opts.space) {
    filters.push(opts.agents?.length
      ? or(eq(artifacts.space, opts.space), and(isNull(artifacts.space), inArray(artifacts.agent, opts.agents)))!
      : eq(artifacts.space, opts.space));
  } else if (opts.agents?.length) {
    filters.push(inArray(artifacts.agent, opts.agents));
  }
  if (opts.folder_id) filters.push(opts.folder_id === 'root' ? isNull(artifacts.galleryFolderId) : eq(artifacts.galleryFolderId, opts.folder_id));
  if (opts.unbound) filters.push(isNull(artifacts.space), isNull(artifacts.agent));
  if (opts.session_id) filters.push(eq(artifacts.createdBySessionId, opts.session_id));
  if (opts.scope === 'mine') filters.push(eq(artifacts.createdByUserId, userId));
  if (opts.scope === 'shared') filters.push(sql`${artifacts.createdByUserId} <> ${userId}`);
  if (opts.scope === 'pinned') filters.push(sql`${userId}::uuid = any(${artifacts.pinnedByUserIds})`);
  if (opts.type) filters.push(eq(artifacts.type, opts.type));
  if (opts.q?.trim()) filters.push(sql`(${artifacts.title} ilike ${`%${opts.q.trim()}%`} or ${artifacts.description} ilike ${`%${opts.q.trim()}%`})`);
  const rows = await db.select().from(artifacts).where(and(...filters)).orderBy(desc(artifacts.updatedAt)).limit(opts.limit);
  // The filters above are `canView`; `mayView` adds the project folder's rule, and reads nothing for a row outside it
  // (with `path_access` on, the publisher's level: the grants and each publisher read once for the list).
  const publishers = publisherReads();
  const shown = await Promise.all(rows.map((row) => mayView(row, viewer, publishers)));
  return rows.filter((_, i) => shown[i]);
}

/** Who sees an artifact: its sharing, and for one in a private channel, only that channel's members. */
export function canView(row: ArtifactRow, viewer: Pick<Viewer, 'userId' | 'privateFolders' | 'allPrivateFolders'>): boolean {
  const folder = privateChannelFolderOf(row.root, viewer.allPrivateFolders);
  if (folder && !viewer.privateFolders.has(folder)) return false;
  return row.visibility !== 'private' || row.createdByUserId === viewer.userId || row.sharedWithUserIds.includes(viewer.userId);
}

/**
 * How the viewer sees an artifact:
 * - `shown`: its sharing (`canView`) lets them. One in the project folder
 *   while Kortix owns it also needs read access to its path in Files: it
 *   never shows the folder to someone its repository access leaves out.
 * - `unpublished` (`path_access` on, any other path): its publisher no longer
 *   reads its path (`publisherReads`). Its publisher alone sees its metadata
 *   and may rename, narrow or delete it; its content answers 404.
 * - `hidden`: 404.
 */
export type ArtifactSight = 'shown' | 'unpublished' | 'hidden';

export async function artifactSight(row: ArtifactRow, viewer: Viewer, publishers: PublisherCheck = publisherReads()): Promise<ArtifactSight> {
  if (!canView(row, viewer)) return 'hidden';
  const path = sharedPath(row);
  if (!(await projectFolderOwnsPath(row.projectId, path))) {
    if (!viewer.peopleGrants || (await publishers(row))) return 'shown';
    return row.createdByUserId === viewer.userId ? 'unpublished' : 'hidden';
  }
  const drive = await getDrive(row.driveId);
  return !!drive && (await accessAt(drive, path, viewer, 'read')) ? 'shown' : 'hidden';
}

/** May the viewer find the artifact at all (`artifactSight` not `hidden`): in the list, and by id. */
export async function mayView(row: ArtifactRow, viewer: Viewer, publishers: PublisherCheck = publisherReads()): Promise<boolean> {
  return (await artifactSight(row, viewer, publishers)) !== 'hidden';
}

/**
 * May the content server (artifacts/content-routes.ts) serve the artifact? Not
 * one in the project folder while Kortix owns it: a view URL or a public link
 * names no caller whose repository access it could check. With `path_access`
 * on, any other only while its publisher reads its path (`publisherReads`).
 * One read of the project row (`projectDriveState`) answers both. The content
 * server loads no project row, and no process cache holds the project's
 * flags (`resolveFeatureFlag` and the project row loaders read the row each
 * time), so outside `/Project` this read is new: with the flag off it is the
 * only SQL this check adds (one primary-key read per content request).
 */
export async function contentServed(row: ArtifactRow): Promise<boolean> {
  const path = sharedPath(row);
  const state = await projectDriveState(row.projectId);
  if (pathWithinFolder(path, PROJECT_FOLDER_DIR) && projectFolderOwned(state)) return false;
  return !state.pathAccess || (await publisherReads()(row));
}

/** May change how the artifact is shared, rename it or remove it from Artifacts. */
export function canManage(row: ArtifactRow, viewer: Viewer): boolean {
  return canView(row, viewer) && (row.createdByUserId === viewer.userId || viewer.manageAny);
}

/**
 * Rename, regroup or reshare an artifact, or name its editors. `viewer` is who asks.
 * A wider visibility than the row has, a new recipient or a new editor is a share:
 * refused in the project folder (400), and with `path_access` on it needs
 * `viewer` to write the path (403 `artifact_read_only`, {@link PUBLISH_NEEDS}).
 * A new editor also needs the flag and `viewer`'s write access in Files
 * (`editGrantRefusal`), and a deck's `<title>` is rewritten only for a `viewer`
 * who writes its path in Files.
 */
export async function updateArtifactMeta(
  row: ArtifactRow,
  patch: { title?: string; description?: string | null; visibility?: ArtifactVisibility; kind?: ArtifactKind; shared_with_user_ids?: string[]; edit_user_ids?: string[] } & Binding,
  viewer: Viewer,
): Promise<ArtifactRow> {
  refuseKindMismatch(patch.kind, row.type, row.entry);
  if (patch.visibility && patch.visibility !== 'private') refuseWiderThanChannel(await artifactPrivateFolder(row), patch.visibility);
  // In the project folder its sharing only narrows: a wider visibility than the
  // row has, or a new recipient, is a share, refused as `share` refuses it.
  // Postgres answers uuids in lower case; a caller may send upper case.
  const known = new Set(row.sharedWithUserIds.map((id) => id.toLowerCase()));
  const shared = patch.shared_with_user_ids ?? row.sharedWithUserIds;
  const editors = patch.edit_user_ids || patch.shared_with_user_ids ? editorsWithin(patch.edit_user_ids ?? row.editUserIds, shared) : null;
  // An editor with no recorded granter edits nothing: naming them again grants anew.
  const knownEditors = grantedEditors(row);
  const added = (patch.edit_user_ids ?? []).filter((id) => !knownEditors.has(id.toLowerCase()));
  const callerWrites = memo(() => filesWrite(row, viewer));
  const refused = editGrantRefusal({
    added,
    callerId: viewer.userId,
    creatorId: row.createdByUserId,
    flagOn: !!viewer.editShares,
    callerFilesWrite: added.length > 0 && (await callerWrites()),
  });
  if (refused) throw new ArtifactError(refused.status, refused.message, refused.code);
  // A caller who may grant edit becomes the granter of every editor they send: keeping an editor
  // whose granter lapsed grants the edit again in one save.
  const regranted = editors && patch.edit_user_ids?.length && viewer.editShares
    ? regrantedEditors({ editors, callerId: viewer.userId, creatorId: row.createdByUserId, callerMayGrant: await callerWrites() })
    : [];
  const widens =
    (!!patch.visibility && VISIBILITY_RANK[patch.visibility] > VISIBILITY_RANK[row.visibility as ArtifactVisibility]) ||
    !!patch.shared_with_user_ids?.some((id) => !known.has(id.toLowerCase())) ||
    !!editors?.some((id) => !knownEditors.has(id.toLowerCase()));
  if (widens) await refuseProjectFolderShare(row.projectId, sharedPath(row));
  if (widens && viewer.peopleGrants) refuseReadOnlyPublish(viewer, await levelAt(await driveOf(row), sharedPath(row), viewer));
  const meta = {
    ...(patch.title?.trim() ? { title: patch.title.trim() } : {}),
    ...(patch.description !== undefined ? { description: patch.description } : {}),
    ...(patch.visibility ? { visibility: patch.visibility } : {}),
    ...(patch.kind && row.type !== 'file' ? { kind: patch.kind } : {}),
    ...(patch.shared_with_user_ids ? { sharedWithUserIds: [...new Set(patch.shared_with_user_ids)] } : {}),
    // Editors count only on a private artifact: a wider visibility drops them, so a later return to private does not restore them.
    // Each editor records who granted them: the share holds only while that granter writes its path in Files.
    ...(patch.visibility && patch.visibility !== 'private'
      ? { editUserIds: [], editGrantedBy: {} }
      : editors ? { editUserIds: editors, editGrantedBy: grantersAfter(row.editGrantedBy, editors, [...added, ...regranted], viewer.userId) } : {}),
  };
  const binding = {
    ...(patch.folder_id !== undefined ? { galleryFolderId: patch.folder_id } : {}),
    ...(patch.space !== undefined ? { space: patch.space } : {}),
    ...(patch.agent !== undefined ? { agent: patch.agent } : {}),
  };
  // A binding is grouping only: moving an artifact to a space does not make
  // it "updated" (the gallery sorts by updated_at). An empty patch still
  // writes updatedAt, so the statement always sets a column.
  const touched = Object.keys(meta).length > 0 || Object.keys(binding).length === 0;
  return db.transaction(async tx => {
    if (patch.folder_id) {
      const [folder] = await tx.select().from(artifactFolders).where(and(eq(artifactFolders.projectId, row.projectId), eq(artifactFolders.folderId, patch.folder_id))).for('key share');
      if (!folder) throw new ArtifactError(404, 'Folder not found', 'folder_not_found');
    }
    const [updated] = await tx.update(artifacts).set({
      ...binding,
      ...meta,
      ...(touched ? { updatedAt: new Date() } : {}),
    }).where(eq(artifacts.artifactId, row.artifactId)).returning();
    if (!updated) throw new ArtifactError(404, 'Artifact not found', 'not_found');
    return updated;
  }).then(async (updated) => {
    // Only a caller who writes its path in Files: anyone else's rename leaves the file to the next editor save.
    if (meta.title && meta.title !== row.title && updated.type === 'html' && resolveArtifactKind(updated) === 'slides' && (await callerWrites())) {
      await writeDeckTitle(updated, meta.title);
    }
    return updated;
  });
}

/**
 * A deck's name is also its page's `<title>` (the editor, the downloads and the agent read it), so
 * a rename writes it: on the entry's current version only, every other byte kept. A failed write
 * leaves the file as it was; the rename stands, and the next save from the editor writes it.
 */
async function writeDeckTitle(row: ArtifactRow, title: string): Promise<void> {
  try {
    const drive = await driveOf(row);
    const path = entryPath(row);
    const wrote = await writeDriveVolume(drive, (volume) =>
      rewriteDeckTitle(volumeSameBytesStore(volume), async () => {
        // The version first: bytes read after it are that version or newer, and newer refuses.
        const { version } = await statVolumeFile(volume, path);
        return { version, text: await (await readVolumeFile(volume, path)).text() };
      }, path, title));
    if (wrote) forgetDriveUsage(drive.platinumVolumeName);
  } catch (err) {
    logger.warn(`[artifacts] a rename left the deck's <title> unchanged on artifact ${row.artifactId}:`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function setPinned(row: ArtifactRow, userId: string, pinned: boolean): Promise<ArtifactRow> {
  const [updated] = await db.update(artifacts).set({
    pinnedByUserIds: pinned
      ? sql`array_append(array_remove(${artifacts.pinnedByUserIds}, ${userId}::uuid), ${userId}::uuid)`
      : sql`array_remove(${artifacts.pinnedByUserIds}, ${userId}::uuid)`,
  }).where(eq(artifacts.artifactId, row.artifactId)).returning();
  return updated!;
}

/** Stop sharing: the artifact leaves Artifacts and every link stops working. Its files stay in Files. */
export async function unshare(row: ArtifactRow): Promise<void> {
  await db.delete(artifacts).where(and(eq(artifacts.artifactId, row.artifactId), eq(artifacts.accountId, row.accountId)));
}

/** The destination must belong to the artifact's workspace. */
export async function requireArtifactFolder(projectId: string, folderId: string) {
  const [folder] = await db.select().from(artifactFolders).where(and(eq(artifactFolders.projectId, projectId), eq(artifactFolders.folderId, folderId))).limit(1);
  if (!folder) throw new ArtifactError(404, 'Folder not found', 'folder_not_found');
  return folder;
}

/** Hold the destination through the membership write. A publish already wrote Files,
 * so a concurrently deleted destination sends that completed artifact to the root. */
async function insertGalleryArtifact(values: typeof artifacts.$inferInsert, publishAtRoot = false): Promise<ArtifactRow> {
  return db.transaction(async tx => {
    if (values.galleryFolderId) {
      const [folder] = await tx.select().from(artifactFolders).where(and(eq(artifactFolders.projectId, values.projectId), eq(artifactFolders.folderId, values.galleryFolderId))).for('key share');
      if (!folder) {
        if (!publishAtRoot) throw new ArtifactError(404, 'Folder not found', 'folder_not_found');
        values = { ...values, galleryFolderId: null };
      }
    }
    const [row] = await tx.insert(artifacts).values(values).onConflictDoNothing().returning();
    if (!row) throw new ArtifactError(409, 'This path is already an artifact', 'already_shared');
    return row;
  });
}
