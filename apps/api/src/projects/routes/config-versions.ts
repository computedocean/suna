/**
 * The config version routes (Config Volume Plan P4.3): save a config change,
 * list the versions, read one with its files and diff, restore files of an
 * older version, revert one version. The SDK, the CLI and the web Versions
 * panel call them. The service and its rules: `config-versions/service.ts`.
 *
 * - `POST /{workspaceId}/config/changes` (`ConfigChangeRequestSchema`)
 * - `GET /{workspaceId}/config/versions?limit&cursor`
 * - `GET /{workspaceId}/config/versions/{versionId}`
 * - `POST /{workspaceId}/config/restore` (`ConfigRestoreRequestSchema`)
 * - `POST /{workspaceId}/config/versions/{versionId}/revert` (`ConfigRevertRequestSchema`)
 *
 * Reads take the read permission of `GET /files` (`project.file.read`) and
 * hide the paths the caller's agent and skill scope hides at the head and at
 * the versions they read (`resourceDeniersAtVersions`: each version's
 * manifest alone, the head's too), failing closed: when the config at the
 * head or at a version cannot be read, a caller the scope applies to sees
 * none of that version's paths. With `path_access` on, a person without
 * that permission reads where their level reads some config path
 * (`/Agents` by the role rule, or a config grant; Drive-style Access Plan
 * A2.11), and the scope then hides every path their level leaves at none:
 * a plain member reads the agent files of the agents IAM lets them use.
 * Writes load the project for read, take `project.file.read` too (a write
 * reads the files it restores or reverts; with `path_access` on, a level
 * that reads every path it names), keep an agent session inside its
 * workspace, ask the one hold rule of every config writer (`configHoldRule`,
 * Config Volume Plan P4.4) once, then `directApplyRefusal`: a person needs
 * `project.gitops.push`; an agent session's change is saved, or held for a
 * person (202 `ConfigChangeHeldResultSchema`, `status: "held"`, nothing
 * saved). Only the three writes (changes, restore, revert) can answer 202,
 * and only to an agent session; the list and the detail never do. The
 * service refuses a write that touches a hidden path. A workspace whose
 * config is in git answers 409 `config_volume_off` on every route.
 */
import { createRoute, z } from '@hono/zod-openapi';
import {
  CONFIG_CHANGE_MAX_BYTES,
  CONFIG_CHANGE_MAX_MESSAGE_BYTES,
  CONFIG_CHANGE_MAX_PATHS,
  CONFIG_VERSION_DIFF_MAX_BYTES,
  CONFIG_VERSION_DIFF_READ_MAX_BYTES,
  CONFIG_VERSION_DIFF_TEXT_MAX_BYTES,
  CONFIG_VERSION_FILES_MAX,
  CONFIG_VERSION_HASH_MAX_BYTES,
  CONFIG_VERSIONS_PAGE_DEFAULT,
  CONFIG_VERSIONS_PAGE_MAX,
  CONFIG_VERSIONS_SCOPED_PAGE_MAX,
  ConfigChangeHeldResultSchema,
  ConfigChangeRequestSchema,
  ConfigChangeResultSchema,
  ConfigRestoreRequestSchema,
  ConfigRevertRequestSchema,
  ConfigVersionDetailSchema,
  ConfigVersionListSchema,
} from '@kortix/api-contract';
import type { Context } from 'hono';
import { VOLUME_DIFF_MAX_PAGES, VOLUME_DIFF_PAGE_LIMIT } from '../../drives/volumes';
import { resolveFeatureFlag } from '../../feature-flags/registry';
import { PROJECT_ACTIONS } from '../../iam';
import { actorOf } from '../../middleware/actor';
import { claimRequestAnswer, requestDeadlineSignal } from '../../middleware/request-deadline';
import { getAgentGrant, isProjectSessionPrincipal } from '../../middleware/agent-scope';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { auth, errors, json } from '../../openapi';
import { workspaceIdParam } from '../../shared/route-params';
import type { AppEnv } from '../../types';
import { volumeReadUnavailable } from '../config-source';
import { MAX_SAVES } from '../config-source/apply-change';
import { CONFIG_COMPILE_MAX_LIST_PAGES, CONFIG_COMPILE_MAX_READ_BYTES, CONFIG_LIST_MAX_PAGES, FIRST_FILES_MAX_PAGES } from '../config-volume';
import {
  configVolumeOff,
  directApplyRefusal,
  LIST_PATHS_PER_VERSION,
  listConfigVersionPage,
  readConfigVersionDetail,
  restoreConfig,
  revertConfigVersion,
  storageRefusal,
  submitConfigChange,
  versionIdRefusal,
  versionReadRefusal,
  type ConfigRouteAnswer,
  type ConfigRouteRefusal,
  type ConfigWriter,
  type ListScope,
  type ScopeAt,
} from '../config-versions/service';
import { projectsApp } from '../lib/app';
import { configHoldRule } from '../lib/config-save';
import { servedConfigVolume } from '../lib/config-volume-files';
import { assertConfigRead, loadProjectForUser } from '../lib/http-project-access';
import { servedConfigVolumeHead } from '../lib/config-volume-head';
import { resourceDeniersAtVersions, resourceScopeApplies, type ResourceDenier } from '../lib/project-resources';

type Loaded = NonNullable<Awaited<ReturnType<typeof loadProjectForUser>>>;

const VersionIdParams = z.object({ workspaceId: z.string(), versionId: z.string() });

const refuse = (c: Context<AppEnv>, refusal: ConfigRouteRefusal): Response => c.json(refusal.body, refusal.status);

/** Send a service answer: its body with 200 (or its `status`: 202 for a held change), or its refusal. */
const send = <T>(c: Context<AppEnv>, answer: ConfigRouteAnswer<T>): Response => (answer.ok ? c.json(answer.body as object, answer.status ?? 200) : refuse(c, answer));

/**
 * Run `work` and answer what it throws as these routes answer it: an unknown
 * version 404, a save that may have landed or a storage service without the
 * save contract its code, a write's diff past the pages one request reads 400
 * (see `storageRefusal`), a volume outage the global handler's 503.
 */
async function answering(c: Context<AppEnv>, projectId: string, work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (err) {
    const known = versionReadRefusal(err) ?? storageRefusal(err);
    if (known) return refuse(c, known);
    throw volumeReadUnavailable(projectId, err) ?? err;
  }
}

/**
 * The project and its served config volume for a read; a response when there is none to read. The read right of
 * `GET /files`, or with `path_access` on a level that reads some config path while the volume serves the workspace
 * (A2.11): `fileRead` says which opened it, and the scope of a read the level opened hides every path at level none.
 */
async function forRead(c: Context<AppEnv>) {
  const projectId = workspaceIdParam(c);
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return { response: c.json({ error: 'Not found' }, 404) as Response };
  const { fileRead } = await assertConfigRead(c, loaded.row.accountId, projectId, {
    row: loaded.row,
    paths: [''],
    under: true,
    readAtHead: async () => (await servedConfigVolumeHead(loaded.row)) !== null,
  });
  const cv = await servedConfigVolume(loaded.row);
  if (!cv) return { response: refuse(c, configVolumeOff()) };
  return { projectId, loaded, cv, fileRead };
}

/**
 * The request context of the caller's agent and skill scope: the request's own actor, so a service account bearer stays
 * a service account. `need: 'write'` for a write's scope: a config grant opens a path the scope hides only at write.
 * `fileRead: false` for a read the level opened (`forRead`).
 */
const scopeContext = (loaded: Loaded, need: 'read' | 'write' = 'read', fileRead = true) => ({
  actor: loaded.actor,
  projectId: loaded.row.projectId,
  row: loaded.row,
  need,
  ...(fileRead ? {} : { fileRead: false }),
});

/**
 * The caller's scope at the head version `head` and at `refs` (a version and
 * its parent), failing closed: when the config at the head or at one of
 * `refs` cannot be read, every path is hidden (as the list hides that
 * version's paths). Reads then show none of the version's files; a write
 * that touches a path answers 404, and a restore of every path restores none.
 */
function hiddenAt(c: Context<AppEnv>, loaded: Loaded, head: string, need: 'read' | 'write' = 'read', fileRead = true): ScopeAt {
  return async (refs) => {
    const deniers = await resourceDeniersAtVersions(scopeContext(loaded, need, fileRead), head, refs, refs.length);
    if (!deniers) return null;
    const atRefs = refs.map((ref) => deniers.at(ref));
    if (deniers.head === undefined || atRefs.some((denier) => denier === undefined)) return () => true;
    const all = [deniers.head, ...atRefs].filter((denier): denier is ResourceDenier => !!denier);
    return all.length ? (path: string) => all.some((denier) => denier.isDenied(path)) : null;
  };
}

/** The most configs one scoped list page reads: each version and its parent. */
const SCOPED_PAGE_CONFIG_READS = 2 * CONFIG_VERSIONS_SCOPED_PAGE_MAX + 1;

/** The caller's scope for a list page: the head's and each version's config read once (see `resourceDeniersAtVersions`). */
function listScope(c: Context<AppEnv>, loaded: Loaded, head: string, fileRead: boolean): ListScope {
  return async (refs) => {
    const deniers = await resourceDeniersAtVersions(scopeContext(loaded, 'read', fileRead), head, refs, SCOPED_PAGE_CONFIG_READS);
    if (!deniers) return null;
    return {
      at: (ref) => {
        const denier = deniers.at(ref);
        return denier === undefined ? undefined : denier ? (path: string) => denier.isDenied(path) : null;
      },
    };
  };
}

/**
 * The project, its served config volume and the writer for a write; a response when it may not write. `paths`: the
 * config paths the write changes when the request names them all (a change's files and removes, a restore's `paths`);
 * null when only the diff names them (a revert, a restore of everything).
 */
async function forWrite(c: Context<AppEnv>, paths: readonly string[] | null) {
  const projectId = workspaceIdParam(c);
  const loaded = await loadProjectForUser(c, projectId, 'read');
  if (!loaded) return { response: c.json({ error: 'Not found' }, 404) as Response };
  // A write reads the files it restores or reverts: the read right of `GET /files` first, or, with `path_access` on,
  // a level at read or above on every path it changes (S4, A2.11, `ConfigRequestPaths`: the role rule and the config
  // grants; no path named: the read right alone). It first runs `assertAgentSessionWorkspaceAllowsRepository` (an
  // agent session whose workspace has no repository access: 403 `session_repository_access_denied`).
  await assertConfigRead(c, loaded.row.accountId, projectId, { row: loaded.row, paths: paths ?? [] });
  const cv = await servedConfigVolume(loaded.row);
  if (!cv) return { response: refuse(c, configVolumeOff()) };
  const caller = {
    actor: await actorOf(c, loaded.row.accountId),
    authType: (c.get('authType') as string | undefined) ?? '',
    sessionPrincipal: isProjectSessionPrincipal(c),
    agentGrant: getAgentGrant(c),
    sessionId: callerKortixSessionId(c),
    // Unset stays undefined, as the agent checks of the trigger routes read it (`requestOnBehalfOf`).
    onBehalfOfUserId: c.get('onBehalfOfUserId') as string | null | undefined,
    // A hold commits only while the request may still answer it (P4.4).
    claimAnswer: () => claimRequestAnswer(c),
  };
  // The writer's scope gates its writes (a change, a restore, a revert): a read config grant opens no write. With
  // `path_access` on, its read scope too: a path it hides answers as a missing one, and no conflict names it.
  const writer: ConfigWriter = {
    ...caller,
    hold: await configHoldRule(caller, loaded.row),
    hiddenAt: hiddenAt(c, loaded, cv.head!, 'write'),
    ...(resolveFeatureFlag(loaded.row.metadata, 'path_access') ? { readHiddenAt: hiddenAt(c, loaded, cv.head!, 'read') } : {}),
  };
  const denied = await directApplyRefusal(writer, loaded.row);
  if (denied) return { response: refuse(c, denied) };
  return { projectId, loaded, cv, writer };
}

const WRITE_ERRORS = errors(400, 401, 403, 404, 409, 422, 503);

/**
 * `ConfigChangeRequestSchema` without its 3 bounds (the paths, the files'
 * bytes, the message's bytes): as zod refines, `defaultHook` would answer
 * them with its generic 400 `Validation failed` (no `code`). The service
 * answers each with the refusal 400 `config_change_too_large` before any
 * other check (`submitConfigChange`).
 */
const ConfigChangeBodySchema = z.object({ ...ConfigChangeRequestSchema.shape, message: z.string() });

/** The bodies of the answers that are not refusals, as they are on the wire (all 5 routes). */
const OTHER_BODIES =
  'These answers keep the API\'s own bodies, with no `http_status`: ' +
  '503 `request_deadline` is `{error: true, message, status: 503, code: "request_deadline"}`; ' +
  '403 without `project.file.read` is `{error: true, message, status: 403, code, action: "project.file.read", workspace_action: "workspace.file.read"}` (`code` is the reason of the verdict); ' +
  '404 for a workspace the caller cannot read, or that does not exist, is `{error: "Not found"}`; ' +
  'a body or query that does not match its schema is 400 `{error: true, message: "Validation failed", status: 400, issues, issue_count}` (no `code`; each issue\'s `path` is an array). ' +
  'The credential checks before the route (401, 403 `credential_fence_refused`, 403 `session_repository_access_denied`) and, for an agent, the rule gate of its operation (403, or 202 `status: "pending_approval"` while a person decides) answer as on every workspace route. ';

/** The 202 of a write: an agent session's change waits for a person (Config Volume Plan P4.4). */
const HELD = json(
  ConfigChangeHeldResultSchema,
  'Held for a person: nothing was saved. A person merges change request `change_request.number` (`url`) to apply it; one open held change per session, a later one joins it.',
);

const WRITE_ANSWERS =
  'Refusals of the one write path are sent unchanged: the body is the refusal (`status: "refused"`, `http_status`, `code`, `error` and its detail). ' +
  '409 `config_volume_off`: the workspace keeps its config in git. ' +
  '202 `status: "held"` (`ConfigChangeHeldResultSchema`: `status`, `held: true`, `change_request` with `cr_id`, `number` and `url`, and `message`): an agent session\'s change waits for a person, nothing saved. ' +
  'Only an agent session gets it (My Kortix included), on the three writes (changes, restore, revert); a person\'s write never does, and the list and the detail never answer 202. ' +
  'It waits when the agent may not automerge (the flag `change_request_automerge` is off, or the agent does not hold `project.config.automerge`; for My Kortix, its grant or the person who starts its session does not), ' +
  'or when a check a person decides refuses it (a path right, a section, a grant escalation, a secret); a person merges the named change request, and one open held change per session takes a later change, restore or revert of that session. ' +
  'A path that is no config path, a change past its bounds and a manifest that does not validate still refuse an agent. ' +
  '403 without `project.file.read` (the body below); 403 for a person without `project.gitops.push` (a refusal with `action`); 403 `config_hold_needs_session` for an agent credential that names no session to hold the change for. ' +
  '404 `config_file_not_found`, naming no path: the write touches a file the caller\'s agent and skill scope hides; nothing was saved. ' +
  `503 \`config_busy\` with \`retryable: true\`, nothing saved: other writes moved the head on each of ${MAX_SAVES} saves, or a merge kept it busy; a retry reads the head again. ` +
  'A request that answered 503 `request_deadline` saves nothing after it: every read before a save stops at the deadline, and each save checks it first. ' +
  `The checks read one stat per changed path, never a listing of its folder, and read the changed files at the base while they hold at most ${CONFIG_CHANGE_MAX_BYTES} bytes together (a file past that is never read). ` +
  `A listing of the checks' compile past ${CONFIG_LIST_MAX_PAGES} pages, the compile's listings past ${CONFIG_COMPILE_MAX_LIST_PAGES} pages in all, or its files past ${CONFIG_COMPILE_MAX_READ_BYTES} bytes: 400 \`config_change_too_large\`, nothing saved. ` +
  'Every refusal (each `code` above but `request_deadline`) has the shape `status: "refused"`, `http_status`, `code`, `error` and its detail. ' +
  OTHER_BODIES;

/** The answer of a write when Platinum's diff between two versions holds more changes than one request reads: the head's changes decide it. */
const HEAD_DIFF_BOUND =
  `Changes between two versions that fill more than ${VOLUME_DIFF_MAX_PAGES} pages of ${VOLUME_DIFF_PAGE_LIMIT} in Platinum's diff (folders and workspace content count): 400 \`config_change_too_large\`, nothing saved; the changes on the head decide it, so a retry gets the same answer until the head changes. `;

export function registerConfigVersionRoutes(): void {
  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/config/changes',
      operationId: 'config.changes.create',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_FILE_WRITE,
      'x-kortix-exposure': 'agent',
      tags: ['config'],
      summary: 'Save a config change as one version',
      description:
        'Writes the files of the change (whole) and removes its `removes`, on the version the writer read (`base`), as one new version with the caller as author and `message`. ' +
        `More than ${CONFIG_CHANGE_MAX_PATHS} paths (files and removes), files of more than ${CONFIG_CHANGE_MAX_BYTES} bytes in all (UTF-8), or a message of more than ${CONFIG_CHANGE_MAX_MESSAGE_BYTES} bytes: 400 \`config_change_too_large\` as a refusal, before any other check of the change, nothing saved. ` +
        WRITE_ANSWERS,
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { required: true, content: { 'application/json': { schema: ConfigChangeBodySchema } } },
      },
      responses: { 200: json(ConfigChangeResultSchema, 'Saved, or `noop` when the change equals the head'), 202: HELD, ...WRITE_ERRORS },
    }),
    async (c) => {
      const body = c.req.valid('json');
      const ready = await forWrite(c, [...body.files.map((f) => f.path), ...body.removes]);
      if ('response' in ready) return ready.response as never;
      const deadline = requestDeadlineSignal(c);
      return (await answering(c, ready.projectId, async () =>
        send(
          c,
          await submitConfigChange(
            ready.writer,
            ready.loaded.row,
            {
              files: body.files,
              removes: body.removes,
              base: body.base,
              message: body.message,
              ...(body.allow_secrets !== undefined ? { allowSecrets: body.allow_secrets } : {}),
            },
            deadline,
          ),
        ),
      )) as never;
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/config/versions',
      operationId: 'config.versions.list',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_FILE_READ,
      'x-kortix-exposure': 'agent',
      tags: ['config'],
      summary: 'List config versions, newest first',
      description:
        `Each version with its id, parent, author, message, time and the paths it changed, and \`head\`, the current version. \`limit\` from 1 to ${CONFIG_VERSIONS_PAGE_MAX} (default ${CONFIG_VERSIONS_PAGE_DEFAULT}); send \`next_cursor\` as \`cursor\` for the next page. ` +
        `Paths the caller's agent and skill scope hides at the head, at the version or at its parent are left out; when that scope applies, a page holds at most ${CONFIG_VERSIONS_SCOPED_PAGE_MAX} versions, and a version whose config cannot be read lists no paths. ` +
        'With `path_access` on, a person without `project.file.read` reads the versions where their level reads some config path (`/Agents` by the role rule, or a config grant), and every path their level leaves at none is left out. ' +
        `Each version names at most ${LIST_PATHS_PER_VERSION} of its paths, in byte order: from the path index, else from one page of ${LIST_PATHS_PER_VERSION} changes of Platinum's diff against its parent (folders and workspace content count). A version that changed more has \`paths_truncated: true\`; the detail names up to ${CONFIG_VERSION_FILES_MAX}. ` +
        'Every Platinum call stops at the request deadline (503 `request_deadline`). A read never answers 202. ' +
        'A refusal (409 `config_volume_off`, 400 `config_version_invalid` and 404 `config_version_not_found` for a cursor) has the shape `status: "refused"`, `http_status`, `code`, `error` and its detail. ' +
        OTHER_BODIES,
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        query: z.object({
          limit: z.coerce.number().int().min(1).max(CONFIG_VERSIONS_PAGE_MAX).optional(),
          cursor: z.string().optional(),
        }),
      },
      responses: { 200: json(ConfigVersionListSchema, 'One page of versions'), ...errors(400, 401, 403, 404, 409, 503) },
    }),
    async (c) => {
      const ready = await forRead(c);
      if ('response' in ready) return ready.response as never;
      const query = c.req.valid('query');
      const scoped = await resourceScopeApplies(scopeContext(ready.loaded, 'read', ready.fileRead));
      const asked = query.limit ?? CONFIG_VERSIONS_PAGE_DEFAULT;
      const limit = scoped ? Math.min(asked, CONFIG_VERSIONS_SCOPED_PAGE_MAX) : asked;
      const deadline = requestDeadlineSignal(c);
      return (await answering(c, ready.projectId, async () =>
        send(
          c,
          await listConfigVersionPage(
            ready.cv,
            ready.projectId,
            { limit, ...(query.cursor !== undefined ? { cursor: query.cursor } : {}) },
            scoped ? listScope(c, ready.loaded, ready.cv.head!, ready.fileRead) : null,
            deadline,
          ),
        ),
      )) as never;
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/config/versions/{versionId}',
      operationId: 'config.versions.get',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_FILE_READ,
      'x-kortix-exposure': 'agent',
      tags: ['config'],
      summary: 'Read one config version: its files and its diff',
      description:
        `The version, its files (sha256, size, mode), and its diff against its parent: per path \`added\`, \`removed\` or \`changed\`, with a unified text diff for a text file under the bound (\`patch_omitted\` says why there is none). ` +
        `Files: the first ${CONFIG_VERSION_FILES_MAX} in byte order. The listing reads pages of ${CONFIG_VERSION_FILES_MAX + 1} entries and stops at ${CONFIG_VERSION_FILES_MAX + 1} files or after ${FIRST_FILES_MAX_PAGES} pages; \`files_truncated\` is true when it held more files or stopped early. ` +
        `Files are hashed in byte order while their listed sizes fit in ${CONFIG_VERSION_HASH_MAX_BYTES} bytes: a file that does not fit in what is left, or whose size the listing does not name, is not read and has \`sha256: null\` with its listed size and mode; a later file that fits is still hashed. ` +
        `The diff takes each changed file's sizes and modes from Platinum's diff between the parent and the version, and reads both sides of each changed path, in byte order, while those sizes fit in ${CONFIG_VERSION_DIFF_READ_MAX_BYTES} bytes, at most ${CONFIG_VERSION_FILES_MAX} paths: a path whose two sizes together pass ${CONFIG_VERSION_DIFF_TEXT_MAX_BYTES} bytes, that does not fit in what is left, or that comes after that many paths, is not read and has \`patch_omitted: "too_large"\` with its status from that diff; a later path that fits is still read while the count allows. ` +
        `The patches of one version hold at most ${CONFIG_VERSION_DIFF_MAX_BYTES} bytes in all, and its line diffs run within a time budget; a file past either has \`patch_omitted: "too_large"\`. ` +
        "Paths the caller's agent and skill scope hides at the head, at the version or at its parent are left out; when that scope applies and the config at the version or its parent cannot be read, the version lists no files. " +
        `Every Platinum call (the version, the listing, the diffs and the file reads) stops at the request deadline (503 \`request_deadline\`). ` +
        `The version names at most ${CONFIG_VERSION_FILES_MAX} of the paths it changed, in byte order: from the path index, else from one page of ${CONFIG_VERSION_FILES_MAX} changes of Platinum's diff against the parent. The sizes of the changed files come from one page of ${VOLUME_DIFF_PAGE_LIMIT} changes of Platinum's diff between the parent and the version (the first version's from its listing; folders and workspace content count). ` +
        '`paths_truncated: true` when the version changed more paths, or when its changed files fill more than that page: the diff then names the files that page holds. ' +
        '400 `config_version_invalid` for a malformed id; 404 `config_version_not_found` for a version the config does not hold. A read never answers 202. ' +
        'A refusal (those two, and 409 `config_volume_off`) has the shape `status: "refused"`, `http_status`, `code`, `error` and its detail. ' +
        OTHER_BODIES,
      ...auth,
      request: { params: VersionIdParams },
      responses: { 200: json(ConfigVersionDetailSchema, 'The version'), ...errors(400, 401, 403, 404, 409, 503) },
    }),
    async (c) => {
      const { versionId } = c.req.valid('param');
      const ready = await forRead(c);
      if ('response' in ready) return ready.response as never;
      const invalid = versionIdRefusal(versionId);
      if (invalid) return refuse(c, invalid) as never;
      const deadline = requestDeadlineSignal(c);
      return (await answering(c, ready.projectId, async () =>
        send(c, await readConfigVersionDetail(ready.cv, ready.projectId, versionId, hiddenAt(c, ready.loaded, ready.cv.head!, 'read', ready.fileRead), deadline)),
      )) as never;
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/config/restore',
      operationId: 'config.restore',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_FILE_WRITE,
      'x-kortix-exposure': 'agent',
      tags: ['config'],
      summary: 'Restore files, or the whole config, to an older version',
      description:
        'Makes the head equal to `version` for `paths` (every path when omitted) as one new version, with the message `Restore <N paths or all> to <version>` (it names no path) and the caller\'s `message` after it. ' +
        "It decides from Platinum's diff between `version` and the head, so a path the diff does not name is never read: a file one side lacks is written or removed, a file whose sizes differ is written, and only a file of one size at both is read on both sides and compared. " +
        `Every check of a change applies. Paths that already match: 200 with \`noop\`. More than ${CONFIG_CHANGE_MAX_PATHS} changed files, more than ${CONFIG_CHANGE_MAX_BYTES} bytes to compare, or more than ${CONFIG_CHANGE_MAX_BYTES} bytes to write: 400 \`config_change_too_large\`, nothing saved; the diff's sizes count all three before any file is read, and a compare that finds other bytes adds its write then. ` +
        HEAD_DIFF_BOUND +
        'A given path the diff does not name is checked by one stat at the head, never a listing: a file there is already equal; no entry, or a folder, at both sides is 400 `config_path_not_found`. ' +
        `Without \`paths\`, workspace content and the paths the caller's agent and skill scope hides are left out. A file of the restore's scope (\`paths\`, or every config path it may restore) that another write moves before the save: 409 \`config_conflict\`, nothing saved, naming at most ${CONFIG_CHANGE_MAX_PATHS} files (the message says when there are more); that check reads Platinum's diff, stops at the first file past them, and stops at the request deadline. ` +
        `When other writes moved the head by more than that check reads (${VOLUME_DIFF_MAX_PAGES} pages of ${VOLUME_DIFF_PAGE_LIMIT} changes since the head the restore read): 503 \`config_busy\` with \`retryable: true\`, nothing saved; a retry reads the head again. ` +
        "An agent's restore that is held (202) is the change it built; its merge answers 409 when another write moved one of that change's paths. " +
        WRITE_ANSWERS,
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string() }),
        body: { required: true, content: { 'application/json': { schema: ConfigRestoreRequestSchema } } },
      },
      responses: { 200: json(ConfigChangeResultSchema, 'Restored, or `noop`'), 202: HELD, ...WRITE_ERRORS },
    }),
    async (c) => {
      const body = c.req.valid('json');
      const ready = await forWrite(c, body.paths ?? null);
      if ('response' in ready) return ready.response as never;
      const deadline = requestDeadlineSignal(c);
      return (await answering(c, ready.projectId, async () => send(c, await restoreConfig(ready.writer, ready.loaded.row, ready.cv, body, deadline)))) as never;
    },
  );

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/config/versions/{versionId}/revert',
      operationId: 'config.versions.revert',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_FILE_WRITE,
      'x-kortix-exposure': 'agent',
      tags: ['config'],
      summary: 'Undo one config version',
      description:
        'Undoes the version on the current head as one new version (`Revert <version>`): each path it changed goes back to its parent\'s content, or is removed when the version added it. ' +
        "It decides from Platinum's diffs between the parent and the version and between the version and the head, so the head is never read at a path the second diff does not name: the head still holds what the version wrote there. " +
        'A path the head changed since: 409 `config_conflict` naming it, nothing saved (a size that differs tells it; at one size the bytes are compared). The first version: 400 `config_version_no_parent`. ' +
        `More than ${CONFIG_CHANGE_MAX_PATHS} changed files, more than ${CONFIG_CHANGE_MAX_BYTES} bytes to compare, or more than ${CONFIG_CHANGE_MAX_BYTES} bytes to write: 400 \`config_change_too_large\`, nothing saved; the diffs' sizes count all three before any file is read. ` +
        HEAD_DIFF_BOUND +
        `A version that changed more than ${CONFIG_VERSION_FILES_MAX} paths (from the path index, or one page of that many changes of Platinum's diff against its parent): 400 \`config_change_too_large\` before any other diff, nothing saved; a retry gets the same answer, as a version never changes. ` +
        WRITE_ANSWERS,
      ...auth,
      request: {
        params: VersionIdParams,
        body: { required: false, content: { 'application/json': { schema: ConfigRevertRequestSchema } } },
      },
      responses: { 200: json(ConfigChangeResultSchema, 'Reverted, or `noop`'), 202: HELD, ...WRITE_ERRORS },
    }),
    async (c) => {
      const { versionId } = c.req.valid('param');
      const ready = await forWrite(c, null);
      if ('response' in ready) return ready.response as never;
      const invalid = versionIdRefusal(versionId);
      if (invalid) return refuse(c, invalid) as never;
      const body = (c.req.valid('json') as { message?: string } | undefined) ?? {};
      const deadline = requestDeadlineSignal(c);
      return (await answering(c, ready.projectId, async () =>
        send(c, await revertConfigVersion(ready.writer, ready.loaded.row, ready.cv, versionId, body.message, deadline)),
      )) as never;
    },
  );
}
