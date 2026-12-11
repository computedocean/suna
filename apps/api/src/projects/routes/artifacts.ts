// Artifacts: paths in the project's Files volume shared as
// a doc (Markdown) or a page (HTML). Logic lives in `artifacts/service.ts`;
// the bytes are served by `artifacts/content-routes.ts`.
//
// Authorization, per route, for the caller's role AND an agent's
// `kortix_permissions` grant (the project.artifact.* leaves):
//   read    types, list, get, versions, content, pin   project.artifact.read
//   write   publish, share a folder, save, restore,    project.artifact.write
//           rename / share / unshare your own
//   manage  rename / share / unshare anyone's           project.artifact.manage
//   public  any change that makes an artifact public    project.artifact.public
// On top, per artifact: view needs `canView`; saving and restoring need write
// access to its folder in Files. A private artifact the caller may not view
// answers 404, never 403. With `path_access` on, a share as project or public,
// and widening an artifact's sharing, need write on its path, and an artifact
// shows only while its publisher reads its path; until then its publisher
// alone sees its metadata, renames, narrows and deletes it, and its files,
// history and links answer 404 (artifacts/service.ts, Drive-style Access Plan A4.4).
// A Kortix that stores no Drive answers 403 `feature_disabled` on every route.
import { registerArtifactFolderRoutes } from './artifact-folders';
import { applyCanvasOps, outlineOf, readCanvas } from '../../artifacts/canvas';
import { resolveUserIdentities as resolveIdentities } from '../lib/user-identity';
import { captureArtifactPublished, captureArtifactShared, captureArtifactViewed } from '../../artifacts/analytics';
import { createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { auth, errors, json } from '../../openapi';
import { requireFeatureFlag } from '../../feature-flags/http-gate';
import { config } from '../../config';
import { PROJECT_ACTIONS } from '../../iam';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { projectCapabilityAllowed, resolveUserIdentities } from '../lib/access';
import { authorizeArtifactCaller as authorize, loadArtifactForCaller as loadArtifact } from '../lib/artifact-access';
import { projectsApp } from '../lib/app';
import { loadProjectRosterIds } from '../lib/project-access-view';
import { buildSessionParticipants, sessionAudienceIds } from '../lib/session-audience';
import { DriveStorageError, legacyDriveStatus } from '../../drives/volumes';
import { ARTIFACT_KIND_KEYS, ARTIFACT_TYPES, ARTIFACT_TYPE_KEYS, resolveArtifactKind } from '../../artifacts/formats';
import { BINDING_AGENT_RE, SPACE_SLUG_RE } from '@kortix/shared/app-config';
import {
  ARTIFACT_VISIBILITIES,
  ArtifactError,
  artifactPublicContentUrl,
  artifactViewUrl,
  canManage,
  contentTypeFor,
  entryVersion,
  isTextType,
  lapsedEditUserIds,
  listArtifacts,
  listFiles,
  listVersions,
  writeAccess,
  normalizeArtifactPath,
  publishChanges,
  publishNew,
  readArtifactFile,
  restoreVersion,
  setPinned,
  share,
  sharedPath,
  unshare,
  updateArtifactMeta,
  type ArtifactRow,
  type Viewer,
} from '../../artifacts/service';

const ProjectParams = z.object({ workspaceId: z.string().uuid() });
const ArtifactParams = ProjectParams.extend({ artifactId: z.string().uuid() });
const TypeEnum = z.enum(ARTIFACT_TYPE_KEYS);
const VisibilityEnum = z.enum(ARTIFACT_VISIBILITIES);
const KindEnum = z.enum(ARTIFACT_KIND_KEYS);
const KindInput = KindEnum.optional().openapi({
  description: 'What it is: slides, sheet, pdf or page for an html artifact, doc for a doc. A file artifact\'s kind is its extension\'s (.pptx slides, .xlsx/.xls/.csv/.tsv sheet, .pdf pdf, .docx doc). A mismatch answers 400 kind_mismatch. Unset: derived (doc, a file\'s by extension, else page).',
});
const CommitId = z.string().min(1).max(80).regex(/^[A-Za-z0-9_-]+$/);

const FileInputSchema = z.object({
  content: z.string().optional().openapi({ description: 'UTF-8 text.' }),
  content_base64: z.string().optional().openapi({ description: 'Bytes, base64. For images, fonts and other binary files.' }),
});
const Files = z.record(z.string(), FileInputSchema);

// Where an artifact is grouped. Grouping only: a binding grants nothing.
const SpaceSlug = z.string().regex(SPACE_SLUG_RE, 'a space slug: lowercase letters, digits, "-" or "_", at most 63 characters');
const AgentName = z.string().regex(BINDING_AGENT_RE, 'an agent name');
const BindingFields = {
  folder_id: z.string().uuid().nullable().optional(),
  space: SpaceSlug.nullable().optional().openapi({ description: 'The space it is grouped in. Null: project-wide (or the space of `agent`).' }),
  agent: AgentName.nullable().optional().openapi({ description: 'The owning agent. Default on publish and share from a session: that session\'s agent.' }),
};

const PublishBody = z.object({
  title: z.string().min(1).max(200).optional().openapi({ description: "Default: a doc's first `# ` heading, a page's <title>." }),
  description: z.string().max(1000).nullable().optional(),
  visibility: VisibilityEnum.optional().openapi({ description: 'Default private.' }),
  kind: KindInput,
  entry: z.string().min(1).max(512).optional().openapi({ description: 'The file a reader opens. Default: index.md, then index.html, then the document at the top (a .pptx before a .pdf).' }),
  files: Files.openapi({ description: 'path → file. index.md makes a doc, index.html a page, a .pptx/.xlsx/.xls/.csv/.tsv/.pdf/.docx a file artifact (it keeps its name). They land in a new folder in your folder in Files.' }),
  ...BindingFields,
});

const ShareBody = z.object({
  path: z.string().min(1).max(1024).openapi({ description: 'A path in Files: a .md or .html file, a .pptx/.xlsx/.xls/.csv/.tsv/.pdf/.docx file, or a folder with index.md, index.html or a document at its top.' }),
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(1000).nullable().optional(),
  visibility: VisibilityEnum.optional(),
  kind: KindInput,
  ...BindingFields,
});

const SaveBody = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(1000).nullable().optional(),
  kind: KindInput,
  files: Files.openapi({ description: 'path → file, written into the artifact in Files. A single-file artifact takes only its entry (index.md / index.html stand for it).' }),
  base_version: z.string().min(1).max(200).optional().openapi({ description: 'The entry version (`entry_version`) you edited. A newer save answers 409 version_conflict.' }),
});

const PatchBody = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(1000).nullable().optional(),
  visibility: VisibilityEnum.optional(),
  kind: KindInput,
  shared_with_user_ids: z.array(z.string().uuid()).max(200).optional().openapi({ description: 'People who may view a private artifact. Replaces the list.' }),
  edit_user_ids: z.array(z.string().uuid()).max(200).optional().openapi({ description: 'The people in shared_with_user_ids who may also edit it (a private artifact). Replaces the list; others are dropped. Adding one needs artifact_feature_flag (403 feature_disabled), your write access to its path in Files (403 edit_grant_needs_files_write), and never names you or its creator (400 self_edit_grant). Each editor you send records you as their granter when you write its path in Files (so sending an editor whose grant lapsed grants it again): their edit holds only while you write its path in Files.' }),
  ...BindingFields,
});

const PersonSchema = z.object({ user_id: z.string(), name: z.string().nullable(), email: z.string().nullable(), avatar_url: z.string().nullable() });

const ArtifactSchema = z.object({
  artifact_id: z.string(),
  project_id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  type: TypeEnum,
  kind: KindEnum.openapi({ description: 'What it is: a file\'s by its extension; else the kind the publisher named, else derived (doc, pdf for a .pdf entry, else page). Never null.' }),
  path: z.string().openapi({ description: 'The shared path in Files: a folder, or a single file.' }),
  entry: z.string(),
  visibility: VisibilityEnum,
  shared_with_user_ids: z.array(z.string()),
  edit_user_ids: z.array(z.string()).openapi({ description: 'The people shared with who may also edit it.' }),
  pinned: z.boolean(),
  created_by: PersonSchema,
  created_by_session_id: z.string().nullable(),
  can_manage: z.boolean().openapi({ description: 'May share, rename or unshare it.' }),
  view_url: z.string().openapi({ description: 'Signed URL of the current state, valid 12 h. Embed it in an iframe. For an artifact in the project folder (`/Project`) while Kortix owns it, the URL answers 404.' }),
  web_url: z.string(),
  public_url: z.string().nullable().openapi({ description: 'Anyone-with-the-link page, when public.' }),
  public_content_url: z.string().nullable().openapi({ description: 'The raw page without Kortix chrome, when public.' }),
  folder_id: z.string().nullable(),
  space: z.string().nullable().openapi({ description: 'The space it is grouped in, or null. Grouping only.' }),
  agent: z.string().nullable().openapi({ description: 'The owning agent, or null. Grouping only.' }),
  created_at: z.string(),
  updated_at: z.string(),
}).openapi('Artifact');

const VersionSchema = z.object({
  id: z.string().openapi({ description: 'The Files commit that made this version.' }),
  number: z.number(),
  created_at: z.string(),
}).openapi('ArtifactVersion');

const ParticipantsSchema = z.object({
  participants: z.array(PersonSchema.extend({ is_viewer: z.boolean() })),
  total: z.number(),
  multi_user: z.boolean(),
}).openapi('ArtifactParticipants', {
  description: 'Who can open it, owner first (at most 20; see total), as a session lists its participants. GET only.',
});

const ArtifactDetailSchema = ArtifactSchema.extend({
  can_edit: z.boolean().openapi({ description: 'May write its files: project.artifact.write, and write access to its path in Files or a share to edit (edit_user_ids). A share to edit holds only while the person who granted it is in the project and writes its path in Files.' }),
  can_edit_files: z.boolean().openapi({ description: 'can_edit through write access to its path in Files, not only through the share. A session the person starts writes only what Files lets it.' }),
  entry_version: z.string().nullable().openapi({ description: 'The entry file version now. Pass it as base_version when you save.' }),
  lapsed_edit_user_ids: z.array(z.string()).openapi({ description: 'The people in edit_user_ids who cannot edit now: the person who granted it left the project or lost write access to its path in Files. They keep view. Listed only for a caller who may manage it, with artifact_feature_flag on; empty otherwise. Sending them again in edit_user_ids, as someone who writes the path in Files, grants the edit again.' }),
  version: z.object({
    id: z.string().nullable().openapi({ description: 'The commit shown, null for the current state.' }),
    files: z.array(z.object({ path: z.string(), size: z.number(), content_type: z.string(), revision: z.string().optional() })),
    view_url: z.string(),
  }),
  participants: ParticipantsSchema.optional(),
}).openapi('ArtifactDetail');

function frontendBase(): string {
  return (config.FRONTEND_URL ?? '').replace(/\/+$/, '');
}

async function serialize(rows: ArtifactRow[], viewer: Viewer) {
  const people = await resolveUserIdentities(rows.map((r) => r.createdByUserId));
  const person = (userId: string) => {
    const who = people.get(userId);
    return { user_id: userId, name: who?.displayName ?? null, email: who?.email ?? null, avatar_url: who?.avatarUrl ?? null };
  };
  return rows.map((row) => {
    const isPublic = row.visibility === 'public';
    return {
      artifact_id: row.artifactId,
      project_id: row.projectId,
      title: row.title,
      description: row.description,
      type: row.type as z.infer<typeof TypeEnum>,
      kind: resolveArtifactKind(row),
      path: sharedPath(row),
      entry: row.entry,
      visibility: row.visibility as z.infer<typeof VisibilityEnum>,
      shared_with_user_ids: row.sharedWithUserIds,
      edit_user_ids: row.editUserIds,
      pinned: row.pinnedByUserIds.includes(viewer.userId),
      created_by: person(row.createdByUserId),
      created_by_session_id: row.createdBySessionId,
      can_manage: canManage(row, viewer),
      view_url: artifactViewUrl(row.artifactId, null),
      web_url: `${frontendBase()}/workspaces/${row.projectId}/artifacts/${row.artifactId}`,
      public_url: isPublic ? `${frontendBase()}/share/artifact/${row.artifactId}` : null,
      public_content_url: isPublic ? artifactPublicContentUrl(row.artifactId) : null,
      folder_id: row.galleryFolderId,
      space: row.space,
      agent: row.agent,
      created_at: row.createdAt.toISOString(),
      updated_at: row.updatedAt.toISOString(),
    };
  });
}

/** A public link needs project.artifact.public (the role and an agent's grant): 403 otherwise. */
async function refusePublic(c: Context, access: { can: (leaf: string) => Promise<boolean> | boolean }, visibility: string | undefined) {
  if (visibility !== 'public' || (await access.can(PROJECT_ACTIONS.PROJECT_ARTIFACT_PUBLIC))) return null;
  return c.json({ error: 'You cannot give an artifact a public link (project.artifact.public)', code: 'public_link_forbidden' }, 403);
}

function author(c: Context, userId: string) {
  return { userId, sessionId: callerKortixSessionId(c) };
}

/** A service error as a response; anything else rethrows. */
function failure(c: Context, err: unknown) {
  if (err instanceof ArtifactError) return c.json({ error: err.message, code: err.code }, err.status);
  if (err instanceof DriveStorageError) return c.json({ error: err.message, code: err.code, ...(err.detail ?? {}) }, legacyDriveStatus(err));
  throw err;
}

/**
 * Who can open the artifact, owner first, in the session participants' shape
 * (the header's avatar stack): a private one is its creator and the people it
 * is shared with; a project or public one, everyone with access to the project.
 */
async function participants(c: Context, access: { loaded: { userId: string | null; row: { accountId: string; projectId: string } }; viewer: Viewer; row: ArtifactRow }) {
  const { loaded, viewer, row } = access;
  const ownerId = row.createdByUserId;
  const isPrivate = row.visibility === 'private';
  const [canReadMembers, roster] = await Promise.all([
    projectCapabilityAllowed(c, viewer.userId, loaded.row.accountId, row.projectId, PROJECT_ACTIONS.PROJECT_MEMBERS_READ),
    isPrivate ? Promise.resolve(null) : loadProjectRosterIds(loaded),
  ]);
  const audienceIds = isPrivate
    ? [ownerId, ...row.sharedWithUserIds.filter((id) => id !== ownerId)]
    : sessionAudienceIds({ ownerId, visibility: 'project', grants: [], rosterIds: roster?.ids ?? [], groupMembers: new Map() });
  const identities = await resolveUserIdentities([...audienceIds, viewer.userId]);
  return buildSessionParticipants({ viewerId: viewer.userId, ownerId, audienceIds, identities, canReadMembers });
}

/**
 * The artifact now, or at one commit: its files and a signed URL that shows exactly that.
 * Unpublished (its publisher no longer reads its path, artifacts/service.ts `artifactSight`):
 * its metadata only, no file, no version, not editable; its URLs answer 404.
 */
async function detail(row: ArtifactRow, viewer: Viewer, at?: string, unpublished = false) {
  const [base] = await serialize([row], viewer);
  if (unpublished) return { ...base!, can_edit: false, can_edit_files: false, entry_version: null, lapsed_edit_user_ids: [], version: { id: at ?? null, files: [], view_url: artifactViewUrl(row.artifactId, at ?? null) } };
  // A save needs project.artifact.write on top of the artifact's own write access: without it every save answers 403.
  const [via, version, files, lapsed] = await Promise.all([
    viewer.artifactWrite === false ? Promise.resolve(null) : writeAccess(row, viewer),
    entryVersion(row, at),
    listFiles(row, at),
    lapsedEditUserIds(row, viewer),
  ]);
  return {
    ...base!,
    can_edit: via !== null,
    can_edit_files: via === 'files',
    entry_version: version,
    lapsed_edit_user_ids: lapsed,
    version: { id: at ?? null, files, view_url: artifactViewUrl(row.artifactId, at ?? null) },
  };
}

const PUBLISH_MAX_BYTES = 48 * 1024 * 1024;
const PUBLISH_LIMIT = bodyLimit({ maxSize: PUBLISH_MAX_BYTES, onError: (c) => c.json({ error: `One publish carries at most ${PUBLISH_MAX_BYTES / 1024 / 1024} MB`, code: 'publish_too_large' }, 413) });

export function registerArtifactRoutes(): void {
  registerArtifactFolderRoutes();
  projectsApp.openapi(createRoute({
    method: 'get', path: '/{workspaceId}/artifacts/types', tags: ['artifacts'],
    operationId: 'artifacts.types.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_ARTIFACT_READ,
    'x-kortix-exposure': 'agent',
    summary: 'The artifact types, their format and a starter',
    ...auth,
    request: { params: ProjectParams },
    responses: {
      200: json(z.object({ types: z.array(z.object({ type: TypeEnum, name: z.string(), description: z.string(), format: z.string(), starter: z.string() })) }), 'The types'),
      ...errors(403, 404),
    },
  }), async (c) => {
    const access = await authorize(c, c.req.valid('param').workspaceId, 'read');
    if (!access.ok) return access.response;
    // A canvas is a type only where the `canvas` flag is on.
    const types = ARTIFACT_TYPES.filter((t) => t.type !== 'canvas' || access.viewer.canvas === true);
    return c.json({ types: types.map(({ type, name, description, format, starter }) => ({ type, name, description, format, starter })) }, 200);
  });

  projectsApp.openapi(createRoute({
    method: 'get', path: '/{workspaceId}/artifacts', tags: ['artifacts'],
    operationId: 'artifacts.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_ARTIFACT_READ,
    'x-kortix-exposure': 'agent',
    summary: "List the project's artifacts you may view",
    description:
      '`scope`: all (default), mine (you shared), shared (others shared), pinned (you pinned). Newest change first. ' +
      '`space`: only artifacts bound to that space; with `agent` (repeatable, the agents of that space) also those with no space owned by one of them. ' +
      '`agent` alone: owned by one of them. `unbound=1`: no space and no agent (project-wide). `session_id`: only what that session published.',
    ...auth,
    request: {
      params: ProjectParams,
      query: z.object({
        folder_id: z.union([z.literal('root'), z.string().uuid()]).optional(),
        scope: z.enum(['all', 'mine', 'shared', 'pinned']).optional(),
        type: TypeEnum.optional(),
        q: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
        space: SpaceSlug.optional(),
        agent: z.union([AgentName, z.array(AgentName).max(100)]).optional(),
        unbound: z.enum(['1', 'true']).optional(),
        session_id: z.string().min(1).max(200).optional(),
      }),
    },
    responses: { 200: json(z.object({ artifacts: z.array(ArtifactSchema) }), 'The artifacts'), ...errors(400, 403, 404) },
  }), async (c) => {
    const { workspaceId: projectId } = c.req.valid('param');
    const q = c.req.valid('query');
    const access = await authorize(c, projectId, 'read');
    if (!access.ok) return access.response;
    // One `agent` validates as a string, a repeated one as an array.
    const agents = q.agent === undefined ? [] : [q.agent].flat();
    const rows = await listArtifacts(projectId, access.viewer, {
      folder_id: q.folder_id, scope: q.scope ?? 'all', type: q.type, q: q.q, limit: q.limit ?? 100,
      space: q.space, agents, unbound: q.unbound !== undefined, session_id: q.session_id,
    });
    return c.json({ artifacts: await serialize(rows, access.viewer) }, 200);
  });

  projectsApp.use('/:workspaceId/artifacts', PUBLISH_LIMIT);
  projectsApp.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/artifacts', tags: ['artifacts'],
    operationId: 'artifacts.create',
    // The floor; a public link adds project.artifact.public (refusePublic).
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_ARTIFACT_WRITE,
    'x-kortix-exposure': 'agent',
    summary: 'Publish new files as an artifact (into your folder in Files)',
    ...auth,
    request: { params: ProjectParams, body: { required: true, content: { 'application/json': { schema: PublishBody } } } },
    responses: { 201: json(ArtifactDetailSchema, 'The artifact'), ...errors(400, 403, 404, 409, 413, 503) },
  }), async (c) => {
    const { workspaceId: projectId } = c.req.valid('param');
    const access = await authorize(c, projectId, 'write');
    if (!access.ok) return access.response;
    const refused = await refusePublic(c, access, c.req.valid('json').visibility);
    if (refused) return refused;
    try {
      const row = await publishNew(
        { accountId: access.loaded.row.accountId, projectId },
        author(c, access.viewer.userId),
        c.req.valid('json'),
        access.viewer.channelFolder,
        { canvas: access.viewer.canvas === true },
      );
      captureArtifactPublished(c, row, access.viewer.userId, 'new_files');
      return c.json(await detail(row, access.viewer), 201);
    } catch (err) {
      return failure(c, err);
    }
  });

  projectsApp.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/artifacts/share', tags: ['artifacts'],
    operationId: 'artifacts.share',
    // The floor; a public link adds project.artifact.public (refusePublic).
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_ARTIFACT_WRITE,
    'x-kortix-exposure': 'agent',
    summary: 'Share a path that is already in Files as an artifact',
    description:
      'A .md file (doc), a .html file (page), a document file (.pptx, .xlsx, .xls, .csv, .tsv, .pdf, .docx: a file artifact of that one file), or a folder with index.md, index.html or a document at its top. You must be able to read it in Files. 409 already_shared when the path already is an artifact. ' +
      '400 project_folder_not_shareable for a path in the project folder (`/Project`) while Kortix owns it: who reaches it follows repository access. ' +
      'With Drive-style access on for the workspace, a project or public share needs write access to the path in Files: read only answers 403 artifact_read_only (a private share needs read).',
    ...auth,
    request: { params: ProjectParams, body: { required: true, content: { 'application/json': { schema: ShareBody } } } },
    responses: { 201: json(ArtifactDetailSchema, 'The artifact'), ...errors(400, 403, 404, 409, 413, 503) },
  }), async (c) => {
    const { workspaceId: projectId } = c.req.valid('param');
    const access = await authorize(c, projectId, 'write');
    if (!access.ok) return access.response;
    const refused = await refusePublic(c, access, c.req.valid('json').visibility);
    if (refused) return refused;
    try {
      const row = await share({ accountId: access.loaded.row.accountId, projectId }, author(c, access.viewer.userId), access.viewer, c.req.valid('json'));
      captureArtifactPublished(c, row, access.viewer.userId, 'existing_path');
      return c.json(await detail(row, access.viewer), 201);
    } catch (err) {
      return failure(c, err);
    }
  });

  projectsApp.openapi(createRoute({
    method: 'get', path: '/{workspaceId}/artifacts/{artifactId}', tags: ['artifacts'],
    operationId: 'artifacts.get',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_ARTIFACT_READ,
    'x-kortix-exposure': 'agent',
    summary: 'Read an artifact: its metadata, its files now or at a version, and a signed URL',
    ...auth,
    request: { params: ArtifactParams, query: z.object({ version: CommitId.optional() }) },
    responses: { 200: json(ArtifactDetailSchema, 'The artifact'), ...errors(400, 403, 404, 409, 413, 503) },
  }), async (c) => {
    const { workspaceId: projectId, artifactId } = c.req.valid('param');
    const loaded = await loadArtifact(c, projectId, artifactId, 'read');
    if (!loaded.ok) return loaded.response;
    try {
      const [body, people] = await Promise.all([detail(loaded.row, loaded.viewer, c.req.valid('query').version, loaded.unpublished), participants(c, loaded)]);
      captureArtifactViewed(c, loaded.row, loaded.viewer.userId);
      return c.json({ ...body, participants: people }, 200);
    } catch (err) {
      return failure(c, err);
    }
  });

  projectsApp.use('/:workspaceId/artifacts/:artifactId', PUBLISH_LIMIT);
  projectsApp.openapi(createRoute({
    method: 'put', path: '/{workspaceId}/artifacts/{artifactId}', tags: ['artifacts'],
    operationId: 'artifacts.save',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_ARTIFACT_WRITE,
    'x-kortix-exposure': 'agent',
    summary: 'Save files into the artifact in Files',
    description: 'Each file is written to its path in Files (a save, a commit of the volume). Pass base_version to refuse a stale save (409 version_conflict).',
    ...auth,
    request: { params: ArtifactParams, body: { required: true, content: { 'application/json': { schema: SaveBody } } } },
    responses: { 200: json(ArtifactDetailSchema, 'The artifact now'), ...errors(400, 403, 404, 409, 413, 503) },
  }), async (c) => {
    const { workspaceId: projectId, artifactId } = c.req.valid('param');
    const loaded = await loadArtifact(c, projectId, artifactId, 'write');
    if (!loaded.ok) return loaded.response;
    try {
      const row = await publishChanges(loaded.row, c.req.valid('json'), { canvas: loaded.viewer.canvas === true });
      return c.json(await detail(row, loaded.viewer), 200);
    } catch (err) {
      return failure(c, err);
    }
  });

  projectsApp.openapi(createRoute({
    method: 'patch', path: '/{workspaceId}/artifacts/{artifactId}', tags: ['artifacts'],
    operationId: 'artifacts.update',
    // The floor; a public link adds project.artifact.public (refusePublic).
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_ARTIFACT_WRITE,
    'x-kortix-exposure': 'agent',
    summary: 'Rename or share an artifact',
    description:
      'visibility: private (you and shared_with_user_ids), project (every project member), public (anyone with the link). ' +
      'The sharing of an artifact in the project folder (`/Project`) while Kortix owns it only narrows: a visibility wider than the current one (private < project < public) or a new recipient answers 400 project_folder_not_shareable. ' +
      'With Drive-style access on for the workspace, a wider visibility or a new recipient needs write access to its path in Files: read only answers 403 artifact_read_only. ' +
      'An artifact shows only while the person who shared it can still read its path in Files. Otherwise it is unpublished: that person alone still lists it, reads its metadata (no files), renames, narrows and deletes it; its files, history and links answer 404, and everyone else gets 404 everywhere.',
    ...auth,
    request: { params: ArtifactParams, body: { required: true, content: { 'application/json': { schema: PatchBody } } } },
    responses: { 200: json(ArtifactSchema, 'The artifact'), ...errors(400, 403, 404) },
  }), async (c) => {
    const { workspaceId: projectId, artifactId } = c.req.valid('param');
    const loaded = await loadArtifact(c, projectId, artifactId, 'manage');
    if (!loaded.ok) return loaded.response;
    const refused = await refusePublic(c, loaded, c.req.valid('json').visibility);
    if (refused) return refused;
    let updated: ArtifactRow;
    try {
      updated = await updateArtifactMeta(loaded.row, c.req.valid('json'), loaded.viewer);
    } catch (err) {
      // 403 `private_channel`: a private channel's artifact stays private.
      if (err instanceof ArtifactError && (err.status === 400 || err.status === 403 || err.status === 404)) return c.json({ error: err.message, code: err.code }, err.status);
      throw err;
    }
    captureArtifactShared(c, loaded.row, updated, loaded.viewer.userId);
    const [out] = await serialize([updated], loaded.viewer);
    return c.json(out!, 200);
  });

  projectsApp.openapi(createRoute({
    method: 'delete', path: '/{workspaceId}/artifacts/{artifactId}', tags: ['artifacts'],
    operationId: 'artifacts.delete',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_ARTIFACT_MANAGE,
    'x-kortix-exposure': 'agent',
    summary: 'Stop sharing: remove it from Artifacts (its files stay in Files)',
    ...auth,
    request: { params: ArtifactParams },
    responses: { 200: json(z.object({ deleted: z.literal(true) }), 'Removed'), ...errors(403, 404) },
  }), async (c) => {
    const { workspaceId: projectId, artifactId } = c.req.valid('param');
    const loaded = await loadArtifact(c, projectId, artifactId, 'manage');
    if (!loaded.ok) return loaded.response;
    await unshare(loaded.row);
    return c.json({ deleted: true as const }, 200);
  });

  for (const method of ['put', 'delete'] as const) {
    projectsApp.openapi(createRoute({
      method, path: '/{workspaceId}/artifacts/{artifactId}/pin', tags: ['artifacts'],
      operationId: method === 'put' ? 'artifacts.pin' : 'artifacts.unpin',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_ARTIFACT_READ,
      'x-kortix-exposure': 'agent',
      summary: method === 'put' ? 'Pin an artifact for yourself' : 'Unpin an artifact',
      ...auth,
      request: { params: ArtifactParams },
      responses: { 200: json(ArtifactSchema, 'The artifact'), ...errors(403, 404) },
    }), async (c) => {
      const { workspaceId: projectId, artifactId } = c.req.valid('param');
      // Pinning is personal: viewing is enough.
      const loaded = await loadArtifact(c, projectId, artifactId, 'pin');
      if (!loaded.ok) return loaded.response;
      const updated = await setPinned(loaded.row, loaded.viewer.userId, method === 'put');
      const [out] = await serialize([updated], loaded.viewer);
      return c.json(out!, 200);
    });
  }

  projectsApp.openapi(createRoute({
    method: 'get', path: '/{workspaceId}/artifacts/{artifactId}/versions', tags: ['artifacts'],
    operationId: 'artifacts.versions.list',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_ARTIFACT_READ,
    'x-kortix-exposure': 'agent',
    summary: "An artifact's history from the Files volume, newest first",
    description: 'Every save of its entry file, read from the Files commit log (the last 200 commits of Files).',
    ...auth,
    request: { params: ArtifactParams },
    responses: { 200: json(z.object({ versions: z.array(VersionSchema) }), 'The versions'), ...errors(400, 403, 404, 409, 413, 503) },
  }), async (c) => {
    const { workspaceId: projectId, artifactId } = c.req.valid('param');
    const loaded = await loadArtifact(c, projectId, artifactId, 'content');
    if (!loaded.ok) return loaded.response;
    try {
      return c.json({ versions: await listVersions(loaded.row) }, 200);
    } catch (err) {
      return failure(c, err);
    }
  });

  projectsApp.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/artifacts/{artifactId}/restore', tags: ['artifacts'],
    operationId: 'artifacts.restore',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_ARTIFACT_WRITE,
    'x-kortix-exposure': 'agent',
    summary: 'Restore an old version: its files are written back to Files, as a new save',
    ...auth,
    request: { params: ArtifactParams, body: { required: true, content: { 'application/json': { schema: z.object({ version: CommitId }) } } } },
    responses: { 200: json(ArtifactDetailSchema, 'The artifact now'), ...errors(400, 403, 404, 409, 413, 503) },
  }), async (c) => {
    const { workspaceId: projectId, artifactId } = c.req.valid('param');
    const loaded = await loadArtifact(c, projectId, artifactId, 'write');
    if (!loaded.ok) return loaded.response;
    try {
      if (loaded.row.type === 'canvas' && loaded.viewer.canvas !== true) return c.json({ error: 'Canvas is off for this workspace. Turn on the `canvas` flag in Settings → Feature flags.', code: 'feature_disabled', feature: 'canvas' }, 403);
      const row = await restoreVersion(loaded.row, c.req.valid('json').version);
      return c.json(await detail(row, loaded.viewer), 200);
    } catch (err) {
      return failure(c, err);
    }
  });

  projectsApp.openapi(createRoute({
    method: 'get', path: '/{workspaceId}/artifacts/{artifactId}/content', tags: ['artifacts'],
    operationId: 'artifacts.content.get',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_ARTIFACT_READ,
    'x-kortix-exposure': 'agent',
    summary: "One file's source, as stored in Files",
    description: 'Text files answer text/plain; binary files answer application/octet-stream. Default the entry file, default version now.',
    ...auth,
    request: {
      params: ArtifactParams,
      query: z.object({ path: z.string().max(512).optional(), version: CommitId.optional() }),
    },
    responses: { 200: { description: 'The file bytes' }, ...errors(400, 403, 404, 409, 413, 503) },
  }), async (c) => {
    const { workspaceId: projectId, artifactId } = c.req.valid('param');
    const q = c.req.valid('query');
    const loaded = await loadArtifact(c, projectId, artifactId, 'content');
    if (!loaded.ok) return loaded.response;
    const path = q.path ? normalizeArtifactPath(q.path) : loaded.row.entry;
    if (!path) return c.json({ error: 'File not found' }, 404);
    try {
      const upstream = await readArtifactFile(loaded.row, path, q.version);
      // Never rendered as a page here: the content server is the only renderer.
      return new Response(upstream.body, {
        status: 200,
        headers: {
          'Content-Type': isTextType(contentTypeFor(path)) ? 'text/plain; charset=utf-8' : 'application/octet-stream',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, no-store',
          'X-Artifact-Content-Type': contentTypeFor(path),
        },
      }) as never;
    } catch (err) {
      if (err instanceof DriveStorageError && err.status === 404) return c.json({ error: 'File not found' }, 404);
      return failure(c, err);
    }
  });
  registerCanvasRoutes();
}

// A canvas (type `canvas`): its outline for agents, and ops that change it on
// top of the newest version (artifacts/canvas.ts).
const CanvasOpSchema = z.object({ op: z.string().min(1).max(40) }).passthrough().openapi('CanvasOp', {
  description: 'One op: add, update, move, remove, arrange, align, order, connect, title, page.add, page.rename, page.remove, task.claim, task.renew, task.release, task.status. Fields per op: `kortix canvas ops --help`.',
});

const CanvasOpsBody = z.object({
  ops: z.array(CanvasOpSchema).min(1).max(500),
  by: z.string().min(1).max(120).optional().openapi({ description: 'Who makes the change, shown on items and task claims: `agent:<name>` for an agent. Default: the caller (a person by name, a session as agent:session-<id>).' }),
  base_version: z.string().min(1).max(200).optional().openapi({ description: 'Refuse (409) if the canvas changed after this entry version. Left out, the ops re-apply on top of any newer save.' }),
});

const CanvasReadQuery = z.object({
  format: z.enum(['outline', 'json', 'both']).optional().openapi({ description: 'outline (default): one line per item with its id, place and words. json: canvas.json itself.' }),
  page: z.string().max(64).optional(),
  version: CommitId.optional(),
});

const CanvasReadSchema = z.object({
  title: z.string(),
  entry_version: z.string().nullable(),
  outline: z.string().optional(),
  canvas: z.record(z.string(), z.unknown()).optional(),
});

const CanvasOpsResult = z.object({
  entry_version: z.string().nullable(),
  results: z.array(z.object({ op: z.string(), ids: z.array(z.string()) })),
  files: z.array(z.string()).openapi({ description: 'Artboard files the ops wrote.' }),
  outline: z.string(),
});

async function canvasActor(c: Context, userId: string): Promise<string> {
  const session = callerKortixSessionId(c);
  if (session) return `agent:session-${session.slice(0, 8)}`;
  const who = (await resolveIdentities([userId])).get(userId);
  return who?.displayName || who?.email || 'someone';
}

function registerCanvasRoutes(): void {
  projectsApp.openapi(createRoute({
    method: 'get', path: '/{workspaceId}/artifacts/{artifactId}/canvas', tags: ['artifacts'],
    operationId: 'artifacts.canvas.get',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_ARTIFACT_READ,
    'x-kortix-exposure': 'agent',
    summary: 'Read a canvas',
    description: 'The canvas as an outline (one line per board, note, task and arrow, with ids and places) or as canvas.json.',
    ...auth,
    request: { params: ArtifactParams, query: CanvasReadQuery },
    responses: { 200: json(CanvasReadSchema, 'The canvas'), ...errors(400, 403, 404, 409, 413, 503) },
  }), async (c) => {
    const { workspaceId: projectId, artifactId } = c.req.valid('param');
    const q = c.req.valid('query');
    const loaded = await loadArtifact(c, projectId, artifactId, 'read');
    if (!loaded.ok) return loaded.response;
    const off = requireFeatureFlag(c, loaded.loaded.row.metadata, 'canvas');
    if (off) return off;
    try {
      const read = await readCanvas(loaded.row, q.version);
      const format = q.format ?? 'outline';
      return c.json({
        title: read.doc.title,
        entry_version: read.version,
        ...(format !== 'json' ? { outline: outlineOf(read, q.page ?? null) } : {}),
        ...(format !== 'outline' ? { canvas: read.doc as Record<string, unknown> } : {}),
      }, 200);
    } catch (err) {
      return failure(c, err);
    }
  });

  projectsApp.use('/:workspaceId/artifacts/:artifactId/canvas', PUBLISH_LIMIT);
  projectsApp.openapi(createRoute({
    method: 'post', path: '/{workspaceId}/artifacts/{artifactId}/canvas', tags: ['artifacts'],
    operationId: 'artifacts.canvas.ops',
    'x-kortix-action': PROJECT_ACTIONS.PROJECT_ARTIFACT_WRITE,
    'x-kortix-exposure': 'agent',
    summary: 'Change a canvas with ops',
    description: 'Applies the ops in order, all or none, to the newest canvas.json and saves it as one version. A save by someone else in between is read and the ops re-apply on top (up to 5 tries). A task claim held by someone else answers 409 task_claimed.',
    ...auth,
    request: { params: ArtifactParams, body: { required: true, content: { 'application/json': { schema: CanvasOpsBody } } } },
    responses: { 200: json(CanvasOpsResult, 'The canvas after the ops'), ...errors(400, 403, 404, 409, 413, 503) },
  }), async (c) => {
    const { workspaceId: projectId, artifactId } = c.req.valid('param');
    const body = c.req.valid('json');
    const loaded = await loadArtifact(c, projectId, artifactId, 'write');
    if (!loaded.ok) return loaded.response;
    const off = requireFeatureFlag(c, loaded.loaded.row.metadata, 'canvas');
    if (off) return off;
    try {
      const by = body.by ?? (await canvasActor(c, loaded.viewer.userId));
      const applied = await applyCanvasOps(loaded.row, { ops: body.ops as never, by, base_version: body.base_version });
      const version = await entryVersion(applied.row);
      return c.json({ entry_version: version, results: applied.results, files: applied.files, outline: outlineOf({ doc: applied.doc, version }) }, 200);
    } catch (err) {
      return failure(c, err);
    }
  });
}
