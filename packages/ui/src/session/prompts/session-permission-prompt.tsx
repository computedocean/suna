'use client';

import { useTranslations } from '../../i18n';
/**
 * Inline "agent needs your permission" prompt, pinned above the composer — the
 * runtime tool-permission twin of `SessionApprovalPrompt` (connector
 * approvals). Answering resumes the agent's already-blocked turn in place (the
 * runtime holds the tool call open until `/permission/{id}/reply`), so no
 * follow-up "continue" message is ever needed. A request names a capability
 * (`bash`, `edit`, …), not a harness's tool.
 *
 * Three decision scopes, visually separated by how long they last:
 *  - per request: Deny / Allow once / Allow for session (the `always` reply —
 *    this capability or pattern, rest of this session)
 *  - per session: "Allow everything" writes a blanket allow ruleset onto the
 *    runtime session (survives tab close) + auto-approves anything already
 *    pending; a client-side auto-approver backstops any ask that still arrives.
 *  - persistent (footer, gated on `project.agent.write` and an editable v2
 *    agent): writes `allow` into the session agent's permission rules (its
 *    `.md`, through the agent-config route) — sessions started after the
 *    commit stop asking; this one allows the capability for the rest of its run.
 */

import { Button } from '../../primitives/button';
import Loading from '../../primitives/loading';
import { errorToast, successToast } from '../../primitives/toast';
import { useAgentConfig, useUpdateAgentConfig } from '../../internal/hooks/projects/use-agent-config';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectPageCans } from '../../internal/lib/use-project-can';
import { cn } from '../../lib/utils';
import { PERMISSION_LABELS, type PermissionRequest } from '../../internal/session-types/types';
import type { PermissionConfig, PermissionRule } from '@kortix/sdk';
import {
  allowAllPermissionsForSession,
  resetSessionPermissions,
  useRuntimePendingStore,
} from '@kortix/sdk/react';
import {
  CaretDownIcon,
  ShieldCheckIcon as ShieldCheck,
} from '@phosphor-icons/react';
import { useSessionIds } from '../../providers/session-ids';
import { HighlightedCode } from '../../markdown/code/code-block';
import { NEEDS_INPUT_PRIMARY_BUTTON, NeedsInputStatus } from './needs-input-status';
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';

/**
 * An agent's permission rules with `type` allowed: a bare action becomes the
 * `*` fallback of the object form, and `*` ("always allow everything") also
 * flattens every existing rule, so no leftover `ask`/`deny` outranks it.
 */
export function permissionRulesAllowing(
  current: PermissionConfig | undefined,
  type: string,
): Record<string, PermissionRule> {
  const base: Record<string, PermissionRule> =
    typeof current === 'string' ? { '*': current } : current ? { ...current } : {};
  if (type !== '*') return { ...base, [type]: 'allow' };
  return Object.fromEntries([...Object.keys(base), '*'].map((key) => [key, 'allow']));
}

/** Full-text review is only worth an extra click for a detail that won't fit
 * on one line — short commands stay flat, no chevron. */
const EXPANDABLE_DETAIL_LENGTH = 64;

interface SessionPermissionPromptProps {
  /** The runtime session id (what `PermissionRequest.sessionID` carries). */
  sessionId: string;
  /** The agent the session runs: "Allow in config" writes its rules. Absent, the footer hides. */
  agentName?: string;
  permissions: PermissionRequest[];
  /** Must reject on failure so busy states reset and the card stays actionable. */
  onReply: (requestId: string, reply: 'once' | 'always' | 'reject') => Promise<void>;
  /**
   * The rows that act on the live session ("Allow everything" for this session,
   * the agent-config footer). Off in Review, where the ask may have parked and
   * no live runtime session is in scope. Default on.
   */
  sessionControls?: boolean;
}

function permissionLabel(p: PermissionRequest): string {
  return PERMISSION_LABELS[p.permission] || p.permission;
}

/** The concrete thing being gated — the request's match patterns (e.g. the
 * bash command), falling back to a metadata title if the runtime sent none. */
function permissionDetail(p: PermissionRequest): string | null {
  if (p.patterns?.length) return p.patterns.join('  ');
  const title = (p.metadata as Record<string, unknown> | undefined)?.title;
  return typeof title === 'string' ? title : null;
}

/** The grammar the detail is drawn in: a shell command reads as one; a path
 *  or a URL pattern stays plain. */
function permissionLanguage(p: PermissionRequest): string {
  return p.permission === 'bash' ? 'bash' : 'text';
}

/** Wraps a permission detail: a real toggle when there is more to reveal,
 *  inert markup when the detail already fits on one line. */
function DetailShell({
  expandable,
  expanded,
  onToggle,
  children,
}: {
  expandable: boolean;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  if (!expandable) {
    return <div className="flex w-full items-start gap-1 text-left">{children}</div>;
  }
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className="flex w-full cursor-pointer items-start gap-1 text-left"
    >
      {children}
    </button>
  );
}

/**
 * A button label that swaps to a spinner IN PLACE.
 *
 * Inserting a spinner alongside the label widens the button mid-press. On this
 * card the three decision buttons sit shoulder to shoulder, so a widening
 * "Deny" slides "Allow once" under a cursor that is still on its way down — a
 * mis-click here grants access. Keeping the label in flow (`invisible`, not
 * unmounted) holds the button at exactly its resting width while the reply is
 * in flight.
 */
function PendingLabel({ pending, children }: { pending: boolean; children: ReactNode }) {
  return (
    <span className="relative inline-flex items-center justify-center">
      <span className={cn('inline-flex items-center', pending && 'invisible')}>{children}</span>
      {pending ? (
        <span className="absolute inset-0 inline-flex items-center justify-center">
          <Loading className="size-3 shrink-0" />
        </span>
      ) : null}
    </span>
  );
}

function DecisionButton({
  pending,
  children,
  ...props
}: ComponentProps<typeof Button> & { pending: boolean }) {
  return (
    <Button {...props}>
      <PendingLabel pending={pending}>{children}</PendingLabel>
    </Button>
  );
}

export function SessionPermissionPrompt({
  sessionId,
  agentName,
  permissions,
  onReply,
  sessionControls = true,
}: SessionPermissionPromptProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  // Only the /workspaces/[id]/sessions/[sessionId] route has a project in scope —
  // on plain /sessions/[id], `id` IS the session, so no config surface.
  const ids = useSessionIds();
  const projectId = ids.sessionId ? ids.projectId : undefined;
  const canWriteConfig = useProjectPageCans(projectId)[PROJECT_ACTIONS.PROJECT_AGENT_WRITE];

  const autoApprove = useRuntimePendingStore((s) => !!s.autoApproveAllSessions[sessionId]);
  const setAutoApproveAll = useRuntimePendingStore((s) => s.setAutoApproveAll);

  const { data: agentConfig } = useAgentConfig(canWriteConfig.allowed ? projectId : undefined, agentName);
  const updateAgentConfig = useUpdateAgentConfig(projectId ?? '', agentName ?? '');
  const agentBlock = agentConfig?.editable ? agentConfig.block : null;

  // Which button is loading: `${requestId}:once|always|reject`, 'session-all',
  // or `config:${type}` / 'config:*'.
  const [busy, setBusy] = useState<string | null>(null);
  // Request ids currently showing their full (untruncated) detail text.
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
  const toggleExpanded = useCallback((requestId: string) => {
    setExpandedRows((current) => {
      const next = new Set(current);
      if (next.has(requestId)) next.delete(requestId);
      else next.add(requestId);
      return next;
    });
  }, []);

  const reply = useCallback(
    async (requestId: string, kind: 'once' | 'always' | 'reject') => {
      setBusy(`${requestId}:${kind}`);
      try {
        await onReply(requestId, kind);
      } catch (e) {
        errorToast(e instanceof Error ? e.message : tI18nComplete.raw('text088abd95f7eb'));
      } finally {
        setBusy(null);
      }
    },
    [onReply, tI18nComplete],
  );

  const allowAllForSession = useCallback(async () => {
    setBusy('session-all');
    try {
      // Server-side grant first (survives the tab closing). Best-effort: if the
      // runtime rejects the session ruleset, the client-side auto-approver
      // below still delivers the behavior while this tab is open.
      try {
        await allowAllPermissionsForSession(sessionId);
      } catch {
        // fall through to the client-side backstop
      }
      setAutoApproveAll(sessionId, true);
      // The ruleset only stops FUTURE asks — approve what's already pending.
      await Promise.all(permissions.map((p) => onReply(p.id, 'once')));
      successToast(tI18nComplete.raw('text672a76cd238a'));
    } catch (e) {
      errorToast(e instanceof Error ? e.message : tI18nComplete.raw('text292fd30cb1b5'));
    } finally {
      setBusy(null);
    }
  }, [setAutoApproveAll, sessionId, permissions, tI18nComplete, onReply]);

  const turnOffAutoApprove = useCallback(async () => {
    setAutoApproveAll(sessionId, false);
    try {
      await resetSessionPermissions(sessionId);
    } catch {
      // The flag is already off; a stale session ruleset just means fewer asks.
    }
  }, [sessionId, setAutoApproveAll]);

  /** Persist an allow into the session agent's permission rules (the agent
   * editor's surface), then release the pending asks it covers with `always`:
   * the running session keeps the config it started with. `type === '*'` =
   * always allow everything. */
  const allowInConfig = useCallback(
    async (type: string) => {
      if (!agentBlock) return;
      setBusy(`config:${type}`);
      try {
        const { opencode: _legacyBehavior, ...block } = agentBlock;
        const behavior = block.behavior ?? {};
        const next = permissionRulesAllowing(behavior.permission, type);
        await updateAgentConfig.mutateAsync({
          ...block,
          behavior: { ...behavior, permission: next },
        });
        const covered = permissions.filter((p) => type === '*' || p.permission === type);
        await Promise.all(covered.map((p) => onReply(p.id, 'always')));
        successToast(
          type === '*'
            ? tI18nComplete.raw('texte5776302ca62')
            : tI18nComplete('text51a4eefaba47', { value0: PERMISSION_LABELS[type] || type }),
        );
      } catch (e) {
        errorToast(e instanceof Error ? e.message : tI18nComplete.raw('text14085878939d'));
      } finally {
        setBusy(null);
      }
    },
    [agentBlock, updateAgentConfig, permissions, tI18nComplete, onReply],
  );

  // Client-side backstop for "allow everything this session": auto-approve any
  // ask that still arrives (e.g. the runtime ignored the session ruleset).
  const autoRepliedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!autoApprove) return;
    for (const p of permissions) {
      if (autoRepliedRef.current.has(p.id)) continue;
      autoRepliedRef.current.add(p.id);
      void onReply(p.id, 'once').catch(() => {
        // Let a later effect run retry it (e.g. a transient network blip).
        autoRepliedRef.current.delete(p.id);
      });
    }
  }, [autoApprove, permissions, onReply]);

  // A manifest `skills:` grant outranks the `skill` rule, so writing one would change nothing.
  const uniqueTypes = useMemo(
    () =>
      [...new Set(permissions.map((p) => p.permission))].filter(
        (type) => !(type === 'skill' && agentBlock?.skills !== undefined),
      ),
    [permissions, agentBlock],
  );

  if (autoApprove) {
    return (
      <div className="bg-background flex w-full items-center gap-2 rounded-xl border px-3 py-2">
        <ShieldCheck className="text-kortix-green size-4" />
        <span className="text-muted-foreground flex-1 text-xs">
          {tI18nComplete.raw('text60d3eb13fad7')}
        </span>
        <Button variant="ghost" onClick={() => void turnOffAutoApprove()}>
          {tI18nComplete.raw('text06f0e210b27d')}
        </Button>
      </div>
    );
  }

  if (permissions.length === 0) return null;

  // One request: its decision buttons sit in the footer, under the thing they
  // decide. Several: each row carries its own.
  const single = permissions.length === 1;
  const decisions = (p: PermissionRequest) => (
    <div className="flex shrink-0 items-center gap-1.5">
      <DecisionButton
        variant="outline"
        disabled={!!busy}
        onClick={() => void reply(p.id, 'reject')}
        pending={busy === `${p.id}:reject`}
      >
        {tI18nComplete.raw('text05a2d7332eb9')}
      </DecisionButton>
      <DecisionButton
        variant="secondary"
        title={tI18nComplete.raw('text403595dd63ea')}
        disabled={!!busy}
        onClick={() => void reply(p.id, 'always')}
        pending={busy === `${p.id}:always`}
      >
        {tI18nComplete.raw('textec9f8a9109ec')}
      </DecisionButton>
      <DecisionButton
        variant="default"
        className={NEEDS_INPUT_PRIMARY_BUTTON}
        disabled={!!busy}
        onClick={() => void reply(p.id, 'once')}
        pending={busy === `${p.id}:once`}
      >
        {tI18nComplete.raw('text168511d24d9e')}
      </DecisionButton>
    </div>
  );

  return (
    <>
    {sessionControls ? <NeedsInputStatus ask="permission" /> : null}
    <div className="bg-background w-full overflow-hidden rounded-xl border">
      <ul className="divide-border divide-y">
        {permissions.map((p) => {
          const detail = permissionDetail(p);
          const expandable = !!detail && detail.length > EXPANDABLE_DETAIL_LENGTH;
          const expanded = expandedRows.has(p.id);
          return (
            <li key={p.id}>
              {/* The header band names the capability; the request itself sits under it. */}
              <div className="bg-muted/50 border-border flex min-h-11 items-center gap-3 border-b py-1.5 pr-2 pl-4">
                <p className="text-foreground min-w-0 flex-1 text-sm font-medium">{permissionLabel(p)}</p>
                {single ? null : decisions(p)}
              </div>
              {detail ? (
                <div className="px-4 py-3">
                  {/* Only a detail that actually expands is a control: a flat
                      one as a `<button>` put a dead stop in the tab order. */}
                  <DetailShell
                    expandable={expandable}
                    expanded={expanded}
                    onToggle={() => toggleExpanded(p.id)}
                  >
                    <span
                      className={cn(
                        'text-foreground min-w-0 flex-1 font-mono text-xs leading-5',
                        // Shiki's root `<code>` sets text-sm and whitespace-pre; the card keeps xs.
                        '[&>code]:text-xs [&>code]:leading-5 [&>code]:tracking-normal',
                        // A detail too short to expand wraps: a phone fits fewer
                        // characters than the threshold, and a cut line could not be read.
                        // Highlighted code nests a `<pre>`, whose own `white-space: pre` wins over the `<code>`'s.
                        expanded || !expandable
                          ? 'wrap-break-word [&>code]:whitespace-pre-wrap [&_pre]:whitespace-pre-wrap'
                          : 'truncate [&>code]:whitespace-pre',
                      )}
                    >
                      <HighlightedCode code={detail} language={permissionLanguage(p)} />
                    </span>
                    {expandable ? (
                      <CaretDownIcon
                        className={cn(
                          'text-muted-foreground duration-fast mt-1 size-3 shrink-0 transition-transform',
                          expanded && 'rotate-180',
                        )}
                      />
                    ) : null}
                  </DetailShell>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      {single || sessionControls ? (
        <div className="border-border flex flex-wrap items-center gap-2 border-t px-2 py-2">
          {sessionControls ? (
            <DecisionButton
              variant="ghost"
              className="text-muted-foreground hover:text-foreground"
              title={tI18nComplete.raw('text2c1a881dfca8')}
              disabled={!!busy}
              onClick={() => void allowAllForSession()}
              pending={busy === 'session-all'}
            >
              {tI18nComplete.raw('text1f05c7f5b64d')}
            </DecisionButton>
          ) : null}
          {single ? <div className="ml-auto">{decisions(permissions[0])}</div> : null}
        </div>
      ) : null}
      {sessionControls && canWriteConfig.allowed && agentBlock ? (
        // Deliberately set apart from the one-off buttons above: these WRITE the
        // project's permission config — every future session stops asking.
        <div className="border-border flex flex-wrap items-center gap-2 border-t px-3 py-2">
          <span className="text-muted-foreground text-xs">
            {tI18nComplete.raw('text689997c79ba6')}{' '}
            <span className="opacity-70">{tI18nComplete.raw('textea73705db65f')}</span>:
          </span>
          {uniqueTypes.map((type) => (
            <DecisionButton
              key={type}
              variant="ghost"
              className="text-muted-foreground hover:text-foreground"
              disabled={!!busy}
              onClick={() => void allowInConfig(type)}
              pending={busy === `config:${type}`}
            >
                {tI18nComplete.raw('text78facd7b499c')}
                {PERMISSION_LABELS[type] || type}"
            </DecisionButton>
          ))}
          <DecisionButton
            variant="ghost"
            className="text-muted-foreground hover:text-foreground"
            disabled={!!busy}
            onClick={() => void allowInConfig('*')}
            pending={busy === 'config:*'}
          >
              {tI18nComplete.raw('text84f8c40b31a7')}
          </DecisionButton>
        </div>
      ) : null}
    </div>
    </>
  );
}
