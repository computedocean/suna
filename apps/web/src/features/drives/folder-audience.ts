/**
 * Who can open one folder of Files, as the three choices the access dialog
 * offers, and what Save writes to get there. Pure, so the mapping from the
 * choice to folder grants is tested without a server.
 *
 * The choices map onto the drives API's folder grants (people, teams, agents
 * and the project as principals; `read` < `write` < `manage`):
 *
 * - **Everyone in the project**: a grant to the project on this folder.
 * - **Admins only** (in a person's own folder: **only them**): no grant of this
 *   folder's own. Project admins manage every folder but people's own by
 *   their role; nobody else, and no session, gets it.
 * - **Specific people, teams or agents**: one grant each. A grant to an agent
 *   mounts the folder in every session of that agent.
 *
 * Grants inherit down the tree and only add: a folder cannot take away what a
 * folder above it gives. Those grants are shown, never edited here. A grant
 * Kortix derives on each request (`grantId: null`) is shown and never edited
 * either: the caller's level on `/Project`, which follows repository access,
 * or on a Space's, a Bot's or an agent's own folder. No row stores it, so
 * nothing removes it.
 */
import { PROJECT_FOLDER_DIR } from '@kortix/shared';
import type { FolderGrant, FolderLevel } from '@kortix/sdk';

/**
 * Who opens the folder. `derived`: nothing is shared on it, and a grant Kortix
 * derives covers it (`derivedReason` says which): `/Project` follows repository
 * access, so it is never "admins only".
 */
export type FolderAudienceMode = 'everyone' | 'restricted' | 'specific' | 'derived';

/** The three choices the access dialog offers: a derived audience is a fact, not a choice. */
export type FolderShareMode = Exclude<FolderAudienceMode, 'derived'>;

/** Why Kortix gives a derived grant: `repository` in `/Project`; `kortix` for a Space's, a Bot's or an agent's own folder. */
export type DerivedReason = 'repository' | 'kortix';

/** One named principal on the folder: a person, a team, or an agent (by name). */
export interface NamedAccess {
  type: 'user' | 'group' | 'agent';
  /** A user or team id; for an agent, its name (what the share API takes). */
  id: string;
  label: string;
  level: FolderLevel;
  /** Set when the grant already exists on this folder. */
  grantId?: string;
}

interface FolderAudience {
  mode: FolderAudienceMode;
  everyoneLevel: FolderLevel;
  /** This folder's own grant to everyone in the project. */
  everyoneGrant: FolderGrant | null;
  /** This folder's own grants to people, teams and agents. */
  named: NamedAccess[];
  /** This folder's own grants Kortix derives (`grantId: null`): shown, never edited. */
  derived: FolderGrant[];
  /** Grants made on folders above, nearest first. */
  inherited: FolderGrant[];
  /** A grant to everyone made above: the folder cannot be narrowed here. */
  inheritedEveryone: FolderGrant | null;
  /** The person whose own folder this is (or lies in), when it is one. */
  owner: FolderGrant | null;
  /** Why the nearest grant Kortix derives on or above this folder exists; null when none covers it. */
  derivedReason: DerivedReason | null;
}

export interface FolderAccessDraft {
  mode: FolderShareMode;
  everyoneLevel: FolderLevel;
  named: NamedAccess[];
}

interface FolderAccessPlan {
  put: Array<{ principalType: 'project' | 'user' | 'group' | 'agent'; principalId?: string; level: FolderLevel }>;
  remove: string[];
}

const ownerGrant = (g: FolderGrant) => g.system && g.principalType === 'user' && g.level === 'manage';

/** Kortix derives the grant on each request: no stored row (an API before 2026-12-11 omitted the key). */
export const isDerivedGrant = (g: FolderGrant) => !g.grantId;

/** `path` is the project folder (`/Project`) or lies in it: it follows repository access once the import made it. */
export function inProjectFolder(path: string): boolean {
  return path === PROJECT_FOLDER_DIR || path.startsWith(`${PROJECT_FOLDER_DIR}/`);
}

/** Why Kortix gives a derived grant: `/Project` follows repository access; any other is Kortix's own (a Space's, a Bot's, an agent's folder). */
export function derivedFrom(g: Pick<FolderGrant, 'path'>): DerivedReason {
  return inProjectFolder(g.path) ? 'repository' : 'kortix';
}

/** A row's React key: the grant's id, or for one Kortix derives (one per principal and path) those two. */
export function grantKey(g: FolderGrant): string {
  return g.grantId || `derived:${g.principalType}:${g.principalId}:${g.path}`;
}

export function namedKey(n: Pick<NamedAccess, 'type' | 'id'>): string {
  return `${n.type}:${n.id}`;
}

export function folderAudience(grants: readonly FolderGrant[]): FolderAudience {
  const own = grants.filter((g) => !g.inherited);
  const inherited = grants.filter((g) => g.inherited);
  const everyone = own.find((g) => g.principalType === 'project') ?? null;
  const named: NamedAccess[] = own
    .filter((g) => g.principalType !== 'project' && !ownerGrant(g) && !isDerivedGrant(g))
    .map((g) => ({
      type: g.principalType as NamedAccess['type'],
      // The share API names an agent by its name, which is the grant's label.
      id: g.principalType === 'agent' ? g.label : g.principalId,
      label: g.label,
      level: g.level,
      grantId: g.grantId ?? undefined,
    }));
  // The API lists grants nearest first: the first derived one is the folder's own or the closest above.
  const derived = grants.find(isDerivedGrant);
  const derivedReason = derived ? derivedFrom(derived) : null;
  return {
    mode: everyone ? 'everyone' : named.length > 0 ? 'specific' : derivedReason ? 'derived' : 'restricted',
    everyoneLevel: everyone?.level ?? 'write',
    everyoneGrant: everyone,
    named,
    derived: own.filter(isDerivedGrant),
    inherited,
    inheritedEveryone: inherited.find((g) => g.principalType === 'project') ?? null,
    owner: grants.find(ownerGrant) ?? null,
    derivedReason,
  };
}

/**
 * What Save writes to take the folder from `current` to `draft`. Grants are
 * written before any is removed; every write is checked by the server.
 */
export function planFolderAccess(current: FolderAudience, draft: FolderAccessDraft): FolderAccessPlan {
  const put: FolderAccessPlan['put'] = [];
  const remove: string[] = [];
  const everyone = current.everyoneGrant;

  if (draft.mode === 'everyone') {
    if (!everyone || everyone.level !== draft.everyoneLevel) put.push({ principalType: 'project', level: draft.everyoneLevel });
  } else if (everyone?.grantId) {
    remove.push(everyone.grantId);
  }

  // Admins only: nobody named keeps a grant of this folder's own.
  const wanted = draft.mode === 'restricted' ? [] : draft.named;
  const before = new Map(current.named.map((n) => [namedKey(n), n]));
  const after = new Map(wanted.map((n) => [namedKey(n), n]));
  for (const [key, n] of after) {
    const was = before.get(key);
    if (!was || was.level !== n.level) put.push({ principalType: n.type, principalId: n.id, level: n.level });
  }
  for (const [key, n] of before) if (!after.has(key) && n.grantId) remove.push(n.grantId);
  return { put, remove };
}
