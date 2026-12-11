// Who may edit an artifact through its share (`edit_user_ids`), apart from Files.
// Pure: service.ts adds the view check, refuses session-bound credentials and
// answers the granter's standing (`GranterStanding`).
//
// Each editor depends on the person who granted them (`edit_granted_by`): the
// share holds only while that granter is still in the project and writes the
// artifact's path in Files. A granter who drops to read, or leaves, takes the
// edit away; the editor keeps view. Restoring the granter's write restores it.
// An editor with no recorded granter edits nothing.

/** The editors a share keeps: only people it is still shared with, once each. */
export function editorsWithin(editors: readonly string[], shared: readonly string[]): string[] {
  const keep = new Set(shared.map((id) => id.toLowerCase()));
  return [...new Set(editors.filter((id) => keep.has(id.toLowerCase())))];
}

/**
 * A private artifact names the person as an editor it is shared with. Never its creator: the
 * creator writes only as Files lets them. Postgres answers uuids in lower case; a caller may not.
 */
export function namedEditor(
  row: { visibility: string; sharedWithUserIds: readonly string[]; editUserIds: readonly string[]; createdByUserId?: string | null },
  userId: string,
): boolean {
  if (row.visibility !== 'private') return false;
  const id = userId.toLowerCase();
  if (row.createdByUserId && row.createdByUserId.toLowerCase() === id) return false;
  const named = (ids: readonly string[]) => ids.some((x) => x.toLowerCase() === id);
  return named(row.editUserIds) && named(row.sharedWithUserIds);
}

export type EditGrantRefusal = { status: 400 | 403; code: 'feature_disabled' | 'self_edit_grant' | 'edit_grant_needs_files_write'; message: string };

/**
 * May the caller name these editors? Only new editors need a right: removing one always passes.
 * - The share-to-edit is part of `artifact_feature_flag`: off, no editor is added.
 * - Nobody names themselves or the creator: an edit share never widens its granter's own rights.
 * - The granter must hold write access to the artifact's path in Files: a share passes on only
 *   what its granter has.
 */
export function editGrantRefusal(input: {
  added: readonly string[];
  callerId: string;
  creatorId: string;
  flagOn: boolean;
  callerFilesWrite: boolean;
}): EditGrantRefusal | null {
  if (input.added.length === 0) return null;
  if (!input.flagOn) {
    return { status: 403, code: 'feature_disabled', message: 'Sharing an artifact to edit needs the Artifact editors feature' };
  }
  const self = new Set([input.callerId.toLowerCase(), input.creatorId.toLowerCase()]);
  if (input.added.some((id) => self.has(id.toLowerCase()))) {
    return { status: 400, code: 'self_edit_grant', message: 'You cannot share an artifact to edit with yourself or its creator' };
  }
  if (!input.callerFilesWrite) {
    return { status: 403, code: 'edit_grant_needs_files_write', message: 'To let someone edit, you need write access to its folder in Files' };
  }
  return null;
}

type EditShareRow = {
  visibility: string;
  sharedWithUserIds: readonly string[];
  editUserIds: readonly string[];
  editGrantedBy: Readonly<Record<string, string>>;
  createdByUserId?: string | null;
};

/** Who granted `userId` their edit share, or null: none recorded. */
export function editGranter(row: Pick<EditShareRow, 'editGrantedBy'>, userId: string): string | null {
  return row.editGrantedBy[userId.toLowerCase()] ?? null;
}

/** The granter as Files sees them now: still in the project, and writes the artifact's path. */
export interface GranterStanding {
  member: boolean;
  filesWrite: boolean;
}

/**
 * Does the share let `userId` edit? A named editor (`namedEditor`) whose granter is recorded,
 * still in the project and still writes the path in Files. `standing` is asked at most once.
 */
export async function shareEditHolds(
  row: EditShareRow,
  userId: string,
  standing: (granterId: string) => Promise<GranterStanding>,
): Promise<boolean> {
  if (!namedEditor(row, userId)) return false;
  const granter = editGranter(row, userId);
  if (!granter) return false;
  const now = await standing(granter);
  return now.member && now.filesWrite;
}

/** The editors already granted, in lower case: named in `edit_user_ids` with a recorded granter. */
export function grantedEditors(row: Pick<EditShareRow, 'editUserIds' | 'editGrantedBy'>): Set<string> {
  return new Set(row.editUserIds.map((id) => id.toLowerCase()).filter((id) => !!row.editGrantedBy[id]));
}

/**
 * The granter map after a change: an editor kept keeps their granter, an editor `added` by this
 * change gets `granterId`, and nobody outside `editors` stays. Keys and values in lower case.
 */
export function grantersAfter(
  prev: Readonly<Record<string, string>>,
  editors: readonly string[],
  added: readonly string[],
  granterId: string,
): Record<string, string> {
  const fresh = new Set(added.map((id) => id.toLowerCase()));
  const out: Record<string, string> = {};
  for (const editor of editors.map((id) => id.toLowerCase())) {
    const granter = fresh.has(editor) ? granterId.toLowerCase() : prev[editor];
    if (granter) out[editor] = granter;
  }
  return out;
}

/**
 * The editors whose granter this save re-records as the caller. A caller who may grant edit (the
 * flag on and write access to the path in Files) becomes the granter of every editor they send,
 * never of themselves or the creator. So a writer who keeps an editor whose granter lapsed
 * grants that edit again in one save. This grants nothing the caller could not grant anew.
 */
export function regrantedEditors(input: {
  editors: readonly string[];
  callerId: string;
  creatorId: string;
  callerMayGrant: boolean;
}): string[] {
  if (!input.callerMayGrant) return [];
  const self = new Set([input.callerId.toLowerCase(), input.creatorId.toLowerCase()]);
  return input.editors.filter((id) => !self.has(id.toLowerCase()));
}

/**
 * The people named in `edit_user_ids` whose share does not let them edit now (`shareEditHolds`):
 * no granter recorded, or the granter left the project or lost write in Files. `standing` is
 * asked once per granter.
 */
export async function lapsedEditors(
  row: EditShareRow,
  standing: (granterId: string) => Promise<GranterStanding>,
): Promise<string[]> {
  const asked = new Map<string, Promise<GranterStanding>>();
  const once = (granterId: string) => {
    let answer = asked.get(granterId);
    if (!answer) asked.set(granterId, (answer = standing(granterId)));
    return answer;
  };
  const holds = await Promise.all(row.editUserIds.map((id) => shareEditHolds(row, id, once)));
  return row.editUserIds.filter((_, i) => !holds[i]);
}
