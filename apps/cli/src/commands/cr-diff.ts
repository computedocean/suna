import { changeRequestReviewPath } from '@kortix/shared/change-request-links';
import { listHosts } from '../api/config.ts';
import { sameApiBase } from '../api/auth.ts';
import type { ApiClient } from '../api/client.ts';
import type {
  ChangeRequest,
  ChangeRequestDetailResponse,
  ChangeRequestDiffResponse,
  ChangeRequestMergePreview,
  ChangeRequestsListResponse,
} from '../api/types.ts';
import {
  
  emitJson,
  fail,
  missing,
  resolveProjectContext,
  surfaceApiError,
  takeFlagBool,
  takeFlagValue,

  type CtxOpts,
} from '../command-helpers.ts';
import { UUID_RE } from '../iam.ts';
import { C, pad, status } from '../style.ts';
import { terminalName, terminalText } from '../terminal-text.ts';
import { webDashboardUrl } from '../web-url.ts';
import { printSuggestionRevision, printUnshownRevision, suggestionRevision } from './cr-suggestions.ts';

// `kortix cr` — the diff surfaces, plus the plumbing every CR verb shares.
//
// `cr diff` and `cr version-diff` render what merging would change, with a
// CR or without one. They live next to `resolveCr` (a `<cr>` number/uuid →
// the live row) and `displayBranch` (a branch ref → display form) because
// those two are shared by the verbs that stay in cr.ts; one home here keeps
// cr.ts to the verbs themselves.

/** GET /projects/:id/version-diff — a summary, no patch body. */
interface VersionDiffPreview {
  from: string;
  into: string;
  from_sha: string | null;
  into_sha: string | null;
  merge_base: string | null;
  files_changed: number;
  additions: number;
  deletions: number;
  is_up_to_date: boolean;
  is_same_ref: boolean;
}

/**
 * The three merge verdicts, rendered identically by `show` and
 * `merge-preview`. Each verdict ends with a blank line.
 */
export function printMergeVerdict(preview: ChangeRequestMergePreview): void {
  if (preview.is_up_to_date) {
    process.stdout.write(`  ${C.dim}Already at base — nothing to merge.${C.reset}\n\n`);
  } else if (preview.can_merge) {
    process.stdout.write(
      `  ${C.green}✓${C.reset} Mergeable cleanly${preview.can_fast_forward ? ' (fast-forward)' : ''}.\n\n`,
    );
  } else {
    process.stdout.write(
      `  ${C.yellow}⚠${C.reset} Conflicts in ${preview.conflicts.length} file${preview.conflicts.length === 1 ? '' : 's'}:\n`,
    );
    for (const path of preview.conflicts) {
      process.stdout.write(`    ${C.faded}${terminalName(path)}${C.reset}\n`);
    }
    process.stdout.write('\n');
  }
}

export function displayBranch(name: string): string {
  // A branch name is anyone's words: terminal-safe.
  return UUID_RE.test(name) ? `${name.slice(0, 8)}…` : terminalName(name);
}

/**
 * Every change request of the project with `status`, newest number first.
 * The API returns one page and a `next_cursor` (KRTX-2316): follow it, 500 a
 * page after the first. The first request sends no `limit`, so an older API,
 * which returned the whole list and capped `limit` at 500, still answers in
 * full. `done` ends the walk early once a page holds what the caller needs.
 */
export async function listAllChangeRequests(
  ctx: { client: ApiClient; projectId: string },
  status: string,
  done?: (page: ChangeRequest[]) => boolean,
): Promise<ChangeRequest[]> {
  const all: ChangeRequest[] = [];
  let cursor: string | null | undefined;
  do {
    const query = new URLSearchParams({ status });
    if (cursor) {
      query.set('limit', '500');
      query.set('cursor', cursor);
    }
    const page = await ctx.client.get<ChangeRequestsListResponse>(
      `/workspaces/${ctx.projectId}/change-requests?${query}`,
    );
    all.push(...page.change_requests);
    if (done?.(page.change_requests)) break;
    cursor = page.next_cursor;
  } while (cursor);
  return all;
}

/**
 * One page of at most `limit` change requests, newest first, from `cursor`
 * (a previous page's `next_cursor`). A limit above `maxPerRequest` (the API's
 * cap) walks several requests, each sized to the rows still wanted, so the
 * last request's `next_cursor` is exactly where this page ends. An older API
 * that ignores `limit` and `cursor` sends its full list; the page is cut
 * here, after the cursor, to `limit` rows.
 */
export async function listChangeRequestPage(
  ctx: { client: ApiClient; projectId: string },
  status: string,
  limit: number,
  cursor: string | undefined,
  maxPerRequest: number,
): Promise<{ change_requests: ChangeRequest[]; next_cursor: string | null }> {
  const rows: ChangeRequest[] = [];
  let next: string | null | undefined = cursor;
  let first = true;
  while (rows.length < limit && (first || next)) {
    first = false;
    const want = Math.min(limit - rows.length, maxPerRequest);
    const query = new URLSearchParams({ status, limit: String(want) });
    if (next) query.set('cursor', next);
    const page = await ctx.client.get<ChangeRequestsListResponse>(
      `/workspaces/${ctx.projectId}/change-requests?${query}`,
    );
    if (page.change_requests.length > want) {
      const after = next ? page.change_requests.filter((cr) => cr.number < Number(next)) : page.change_requests;
      const kept = after.slice(0, want);
      if (kept.length === 0) {
        next = null;
        break;
      }
      rows.push(...kept);
      next = after.length > want ? String(kept[kept.length - 1]!.number) : null;
      break;
    }
    rows.push(...page.change_requests);
    next = page.next_cursor ?? null;
  }
  return { change_requests: rows, next_cursor: next ?? null };
}

/**
 * Resolve a user-supplied CR reference (`3` or a uuid) to the live CR row.
 * A number walks the list, newest first, until the page that holds it.
 */
export async function resolveCr(
  ctx: { client: ApiClient; projectId: string },
  ref: string | undefined,
): Promise<ChangeRequest | null> {
  if (!ref) {
    process.stderr.write(`${status.err('Pass a CR number or uuid.')}\n`);
    return null;
  }
  if (UUID_RE.test(ref)) {
    try {
      const resp = await ctx.client.get<ChangeRequestDetailResponse>(
        `/workspaces/${ctx.projectId}/change-requests/${ref}`,
      );
      return resp.change_request;
    } catch (err) {
      surfaceApiError(err);
      return null;
    }
  }
  const n = Number(ref.replace(/^#/, ''));
  if (!Number.isInteger(n) || n <= 0) {
    process.stderr.write(`${status.err(`"${ref}" is not a valid CR number or uuid.`)}\n`);
    return null;
  }
  try {
    const list = await listAllChangeRequests(ctx, 'all', (page) =>
      page.some((c) => c.number <= n),
    );
    const match = list.find((c) => c.number === n);
    if (!match) {
      process.stderr.write(`${status.err(`No CR #${n} on this workspace.`)}\n`);
      return null;
    }
    // The list serves each row as stored. The detail read refreshes an open
    // CR's head and base against the branches, so `head_commit_sha` names
    // the latest push. When it fails, the list row still answers.
    return await ctx.client
      .get<ChangeRequestDetailResponse>(`/workspaces/${ctx.projectId}/change-requests/${match.cr_id}`)
      .then((resp) => resp.change_request ?? match)
      .catch(() => match);
  } catch (err) {
    surfaceApiError(err);
    return null;
  }
}

export async function crDiff(argv: string[], opts: CtxOpts, json = false): Promise<number> {
  const noColor = takeFlagBool(argv, ['--no-color']);
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;
  const cr = await resolveCr(ctx, argv[0]);
  if (!cr) return 1;

  let diff: ChangeRequestDiffResponse;
  try {
    diff = await ctx.client.get<ChangeRequestDiffResponse>(
      `/workspaces/${ctx.projectId}/change-requests/${cr.cr_id}/diff`,
    );
  } catch (err) {
    return surfaceApiError(err);
  }

  if (json) {
    emitJson({ cr, patch: diff.patch });
    return 0;
  }

  if (diff.files_changed === 0) {
    process.stdout.write(`${C.dim}No changes to show.${C.reset}\n`);
    return 0;
  }
  // File names and the patch are anyone's words: terminal-safe once, for every branch below.
  const files = diff.files.map((file) => ({ ...file, path: terminalName(file.path) }));
  const patch = terminalText(diff.patch);

  // Files-changed header
  process.stdout.write('\n');
  for (const f of files) {
    const tag =
      f.status === 'added'
        ? `${C.green}+${C.reset}`
        : f.status === 'deleted'
          ? `${C.red}-${C.reset}`
          : `${C.cyan}~${C.reset}`;
    process.stdout.write(
      `  ${tag}  ${pad(f.path, 50)}  ${C.green}+${f.additions}${C.reset} ${C.red}-${f.deletions}${C.reset}\n`,
    );
  }
  process.stdout.write(
    `\n  ${C.dim}${diff.files_changed} file${diff.files_changed === 1 ? '' : 's'},${C.reset} ${C.green}+${diff.additions}${C.reset} ${C.red}-${diff.deletions}${C.reset}\n`,
  );
  // `cr` was read before the diff: the revision printed is never newer than the diff. Only a diff it
  // printed names the merge: a dropped patch (`patch_truncated`) shows no body, so it names none.
  if (patch.length > 0 && diff.patch_truncated !== true) printSuggestionRevision(cr, 'content');
  else if (suggestionRevision(cr) !== undefined) printUnshownRevision(cr, diff.patch_truncated === true, await changeRequestWebUrl(ctx, cr.cr_id));
  process.stdout.write('\n');

  if (noColor) {
    process.stdout.write(patch);
    return 0;
  }

  // Lightweight terminal coloring for the unified patch
  const useColor = process.stdout.isTTY ?? false;
  if (!useColor) {
    process.stdout.write(patch);
    return 0;
  }
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) {
      process.stdout.write(`${C.bold}${line}${C.reset}\n`);
    } else if (line.startsWith('@@')) {
      process.stdout.write(`${C.cyan}${line}${C.reset}\n`);
    } else if (line.startsWith('+')) {
      process.stdout.write(`${C.green}${line}${C.reset}\n`);
    } else if (line.startsWith('-')) {
      process.stdout.write(`${C.red}${line}${C.reset}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }
  return 0;
}

/**
 * Diff two versions WITHOUT a CR — the same summary the dashboard's "Open
 * change request" dialog shows live, so a caller can tell whether there is
 * anything to propose before it opens one.
 */
export async function crVersionDiff(argv: string[], opts: CtxOpts, json = false): Promise<number> {
  let fromRef: string | undefined;
  let intoRef: string | undefined;
  try {
    fromRef = takeFlagValue(argv, ['--from', '--head']);
    intoRef = takeFlagValue(argv, ['--into', '--base']);
  } catch (err) {
    return fail((err as Error).message);
  }
  if (!fromRef) fromRef = process.env.KORTIX_BRANCH_NAME || process.env.KORTIX_HEAD_REF;
  if (!fromRef || !intoRef) return missing('--from <version> and --into <version>');

  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;

  const params = new URLSearchParams({ from: fromRef, into: intoRef });
  let diff: VersionDiffPreview;
  try {
    diff = await ctx.client.get<VersionDiffPreview>(
      `/workspaces/${ctx.projectId}/version-diff?${params.toString()}`,
    );
  } catch (err) {
    return surfaceApiError(err);
  }

  if (json) {
    emitJson(diff);
    return 0;
  }
  process.stdout.write('\n');
  process.stdout.write(`  ${displayBranch(diff.from)} → ${displayBranch(diff.into)}\n`);
  if (diff.is_same_ref) {
    process.stdout.write(`  ${C.dim}Same version — nothing to compare.${C.reset}\n\n`);
    return 0;
  }
  if (diff.is_up_to_date || diff.files_changed === 0) {
    process.stdout.write(`  ${C.dim}No changes — nothing to propose.${C.reset}\n\n`);
    return 0;
  }
  process.stdout.write(
    `  ${diff.files_changed} file${diff.files_changed === 1 ? '' : 's'},` +
      ` ${C.green}+${diff.additions}${C.reset} ${C.red}-${diff.deletions}${C.reset}\n\n`,
  );
  return 0;
}

/** The server's workspace URL is authoritative; old servers fall back to the selected host. */
export async function changeRequestWebUrl(
  ctx: { client: ApiClient; projectId: string },
  crId: string,
): Promise<string> {
  const project = await ctx.client.get<{ dashboard_url?: string }>(`/workspaces/${ctx.projectId}`).catch(() => null);
  const host = listHosts().find(({ host }) => sameApiBase(host.url, ctx.client.apiBase))?.host;
  const workspaceUrl = project?.dashboard_url || `${webDashboardUrl(ctx.client.apiBase, host?.dashboard_url)}/workspaces/${encodeURIComponent(ctx.projectId)}`;
  const path = changeRequestReviewPath(ctx.projectId, crId);
  return `${workspaceUrl.replace(/\/+$/, '')}/review${path.slice(path.indexOf('?'))}`;
}
