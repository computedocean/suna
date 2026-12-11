/**
 * Suggestions: the held config changes among a workspace's change requests
 * (Drive-style Access Plan A6.4). `kortix cr ls --suggestions`, `cr show` and
 * `cr diff` print a person's suggestion's revision, and `kortix cr merge <n>
 * --revision <r>` accepts it at the revision the reviewer read; a refused
 * accept prints one plain sentence.
 */
import {
  type ChangeRequest as SdkChangeRequest,
  type ConfigSuggestion,
  configSuggestionRefusal,
  heldConfigChangeOf,
  type HeldConfigChange,
  listConfigSuggestions,
} from '@kortix/sdk';
import { withKortixScope } from '../api/sdk.ts';
import type { Auth } from '../api/auth.ts';
import { ApiError } from '../api/client.ts';
import type { ChangeRequest } from '../api/types.ts';
import { emitJson } from '../command-helpers.ts';
import { heldConfigReason } from '../held-change.ts';
import { C, pad, status } from '../style.ts';
import { terminalName, terminalText } from '../terminal-text.ts';
import { machineErrors, writeMachineError } from '../token-denial.ts';

/** `--from` of `cr ls --suggestions`: a person's suggestions, or agent sessions' held changes. */
export const SUGGESTION_SOURCES: readonly HeldConfigChange['from'][] = ['person', 'session'];

/** The suggestions the API lists per request while `cr ls --suggestions` walks every page. */
const WALK_PAGE = 500;

/**
 * The suggestions `cr ls --suggestions` prints: one page when `limit` or
 * `cursor` is given, else every page.
 */
export async function listSuggestions(
  ctx: { auth: Auth; projectId: string },
  query: { status: string; from?: HeldConfigChange['from']; path?: string; limit?: number; cursor?: string },
): Promise<{ suggestions: ConfigSuggestion[]; next_cursor: string | null }> {
  const options = {
    status: query.status as SdkChangeRequest['status'] | 'all',
    ...(query.from ? { from: query.from } : {}),
    ...(query.path ? { path: query.path } : {}),
  };
  return withKortixScope(ctx.auth, async () => {
    if (query.limit !== undefined || query.cursor !== undefined) {
      return listConfigSuggestions(ctx.projectId, { ...options, limit: query.limit ?? 50, ...(query.cursor ? { cursor: query.cursor } : {}) });
    }
    const suggestions: ConfigSuggestion[] = [];
    let cursor: string | undefined;
    do {
      const page = await listConfigSuggestions(ctx.projectId, { ...options, ...(cursor ? { limit: WALK_PAGE, cursor } : {}) });
      suggestions.push(...page.suggestions);
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    return { suggestions, next_cursor: null };
  });
}

/** A Files tree path as `--path` takes it: `Agents/x.yaml` and `/Agents/x.yaml` are one path. */
export function suggestionPath(path: string): string {
  const trimmed = path.trim().replace(/\/+$/, '');
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

/** Prints the suggestions: who suggested, why it waits, and the level each path needs. */
export function printSuggestions(
  page: { suggestions: ConfigSuggestion[]; next_cursor: string | null },
  json: boolean,
  query: { status: string; more?: string },
): void {
  if (json) {
    emitJson(page);
    return;
  }
  const { suggestions } = page;
  if (suggestions.length === 0) {
    process.stdout.write(`  ${C.dim}No ${query.status === 'all' ? '' : `${query.status} `}suggestions${C.reset}\n`);
    return;
  }
  const numW = Math.max(...suggestions.map((s) => `#${s.change_request.number}`.length), 3);
  const indent = ' '.repeat(2 + numW + 2);
  process.stdout.write('\n');
  for (const { change_request: cr, held } of suggestions) {
    process.stdout.write(`  ${pad(`#${cr.number}`, numW)}  ${terminalText(cr.title)}\n`);
    const who = held.author.label ? terminalName(held.author.label) : held.from === 'person' ? 'a person' : 'an agent session';
    process.stdout.write(`${indent}${C.dim}From ${who} (${held.from === 'person' ? 'person' : 'agent session'})${C.reset}\n`);
    const why = heldConfigReason(cr.metadata);
    if (why) process.stdout.write(`${indent}${C.dim}Why: ${terminalText(why)}${C.reset}\n`);
    const needs = held.requires?.paths ?? [];
    if (needs.length > 0) {
      process.stdout.write(`${indent}${C.dim}Needs: ${needs.map((p) => `${p.need} on ${terminalName(p.tree)}`).join(', ')}${C.reset}\n`);
    }
    if (typeof held.revision === 'number') {
      // Information only: this list shows no held file, so it never names the merge (cr diff does).
      process.stdout.write(`${indent}${C.dim}Revision ${held.revision}: review it with kortix cr diff ${cr.number}, which prints the revision to merge${C.reset}\n`);
    }
    process.stdout.write('\n');
  }
  const count = `${suggestions.length} suggestion${suggestions.length === 1 ? '' : 's'}`;
  process.stdout.write(
    `  ${C.dim}${count}. Review one with kortix cr diff <n> and accept it with kortix cr merge <n> (one with a revision: add the --revision cr diff prints); reject it with kortix cr close <n>.${C.reset}\n`,
  );
  if (page.next_cursor && query.more) process.stdout.write(`  ${C.dim}More: ${query.more} --cursor ${page.next_cursor}${C.reset}\n`);
  process.stdout.write('\n');
}

/**
 * The revision of a held change, as this read of `cr` found it: a person's
 * suggestion, or a session's held change with `path_access` on. None for any
 * other change request. A later write that joins it makes a new one.
 */
export function suggestionRevision(cr: ChangeRequest): number | undefined {
  const held = heldConfigChangeOf(cr);
  return typeof held?.revision === 'number' ? held.revision : undefined;
}

/**
 * A person's suggestion's revision. `cr diff` (`shows: 'content'`) prints the
 * merge that accepts exactly it: it reads the change request before the diff,
 * so the revision is never newer than the content shown, and a merge with it is
 * accepted or refused when its author wrote since (`suggestion_changed`).
 * `cr show` shows no held file: it prints the revision as information and
 * points to `cr diff`, so no one merges a revision they have not seen.
 */
export function printSuggestionRevision(cr: ChangeRequest, shows: 'content' | 'metadata'): void {
  if (shows === 'content') return printRevisionLine(cr, (n, r) => `accept what you read with kortix cr merge ${n} --revision ${r}`);
  printRevisionLine(cr, (n) => `review it with kortix cr diff ${n}, which prints the revision to merge`);
}

/**
 * `cr diff` that printed no patch (`truncated`: over the server's diff size
 * limit): the revision, never the merge, and where to review the change.
 */
export function printUnshownRevision(cr: ChangeRequest, truncated: boolean, reviewUrl: string): void {
  const why = truncated ? "the file bodies are over the server's diff size limit, so cr diff shows none" : 'cr diff shows no file body for it';
  printRevisionLine(cr, () => `${why} and names no merge. Review it in the web app: ${terminalText(reviewUrl)}`);
}

/** `Revision <r>`, and for an open request `: <next>`. */
function printRevisionLine(cr: ChangeRequest, next: (n: number, revision: number) => string): void {
  const revision = suggestionRevision(cr);
  if (revision === undefined) return;
  const tail = cr.status === 'open' ? `: ${next(cr.number, revision)}` : '';
  process.stdout.write(`  ${C.dim}Revision ${C.reset}${revision}${C.dim}${tail}${C.reset}\n`);
}

/**
 * A merge of a person's suggestion that names no revision, where the
 * workspace requires one (`path_access`, or the API's 400
 * `expected_revision_required`): one sentence, exit 2. The CLI never sends a
 * revision it read itself just before the merge.
 */
export function refuseMergeWithoutRevision(n: number): number {
  const line = `Merge #${n} with the revision you reviewed: review it with kortix cr diff ${n}, which prints the revision, then run kortix cr merge ${n} --revision <revision>.`;
  if (machineErrors()) {
    writeMachineError({ kind: 'failed', status: 400, code: 'expected_revision_required', message: line });
  } else {
    process.stderr.write(`${status.err(line)}\n`);
  }
  return 2;
}

/**
 * A refused accept of a suggestion, printed as one plain sentence (exit 1).
 * Null when the error is not one, or the change request holds no
 * suggestion: `surfaceApiError` prints it as before. `MERGE_CONFLICT` is
 * left to `surfaceApiError`, which lists the conflicting files for every
 * change request.
 */
export function surfaceSuggestionRefusal(err: unknown, cr: ChangeRequest): number | null {
  if (!(err instanceof ApiError) || !heldConfigChangeOf(cr)) return null;
  const body = err.body && typeof err.body === 'object' ? (err.body as Record<string, unknown>) : {};
  const refusal = configSuggestionRefusal({ status: err.status, code: body.code, message: err.message, details: body });
  if (!refusal || refusal.code === 'MERGE_CONFLICT') return null;
  const n = cr.number;
  if (refusal.code === 'expected_revision_required') return refuseMergeWithoutRevision(n);
  const server = terminalText(refusal.message).trim();
  let line: string;
  switch (refusal.code) {
    case 'config_level_insufficient':
      line = `You may not accept #${n}: it needs write on every path it changes. ${server}`;
      break;
    case 'skill_not_readable':
      line = `You may not accept #${n}: it adds a skill you do not read to an agent. ${server}`;
      break;
    case 'removal_needs_manage':
      line = `You may not accept #${n}: it removes what others are shared, which needs manage there. ${server}`;
      break;
    case 'CR_HELD_NEEDS_PERSON':
      line = `Only a person accepts #${n}: a session, a service account or a key never does.`;
      break;
    case 'suggestion_changed':
      line = `#${n} changed since you read it${typeof refusal.revision === 'number' ? ` (now revision ${refusal.revision})` : ''}: review it again with kortix cr diff ${n}, then merge it with the revision it prints.`;
      break;
    case 'CR_HELD_MERGE_BUSY':
      line = `Another person is accepting #${n} right now, or it is no longer open: see kortix cr show ${n}.`;
      break;
    case 'CR_HELD_FILES_GONE':
      line = `#${n} is closed and its files are gone: nothing is left to accept.`;
      break;
    case 'CR_HELD_BASE_UNAVAILABLE':
      line = `The config version #${n} is based on is not served now: close it (kortix cr close ${n}) and make the change again.`;
      break;
  }
  if (machineErrors()) {
    writeMachineError({ kind: err.status === 403 ? 'denied' : 'failed', status: err.status, code: refusal.code, message: line });
  } else {
    process.stderr.write(`${status.err(line)}\n`);
  }
  return 1;
}
