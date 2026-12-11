'use client';

/**
 * The agent editor as a dialog: the chat's gear (and every other place that
 * opened the old Bot settings modal) opens the same editor the workspace
 * settings page shows (`agent-editor.tsx`, host `dialog`).
 *
 * About 980 × 700 on a desktop, a full-screen sheet below `md`. The open row
 * is local state held by the opener (`row`), so a host can open it on any row.
 * Escape closes it, except while a menu, a select or a field has focus: then
 * the first Escape leaves that. Every way out (Escape, the ×, a click outside,
 * a link to the full page) asks before unsaved edits are lost.
 */

import { type Bot, getProjectDetail } from '@kortix/sdk';
import { contract, qk, useProjectAccountId } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';

import { useTranslations } from '../../i18n';
import { useAgentConfig } from '../../internal/hooks/projects/use-agent-config';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { cn } from '../../internal/lib/utils';
import { hasOpenFloatingLayer } from '../../lib/z-stack';
import { Button } from '../../primitives/button';
import { ConfirmDialog } from '../../primitives/confirm-dialog';
import { ErrorState } from '../../primitives/error-state';
import Loading from '../../primitives/loading';
import { Modal, ModalContent, ModalTitle } from '../../primitives/modal';
import { toArray } from '../shared/utils';
import { AgentEditor, agentEditorMode } from './agent-editor';
import { agentBlockFromScope } from './agent-editor-parts';
import type { AgentEditorFocus, AgentEditorLocation, AgentEditorRow } from './agent-tabs';

export type { AgentEditorRow } from './agent-tabs';

/** Whether a viewer gets the dialog at all: the people who could open the old Bot modal. Pure. */
export function canOpenAgentEditorDialog(bot: Pick<Bot, 'access'>): boolean {
  return bot.access.configure;
}

/** An editable element: its Escape belongs to it, not to the dialog. */
function isEditable(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  return element.isContentEditable || element.tagName === 'INPUT' || element.tagName === 'TEXTAREA';
}

export function AgentEditorDialog({
  projectId,
  bot,
  row,
  onRowChange,
  onOpenChange,
}: {
  projectId: string;
  bot: Bot;
  /** The open row; null: the dialog is closed. */
  row: AgentEditorRow | null;
  onRowChange: (row: AgentEditorRow) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('agentSettings.dialog');
  const open = row !== null;
  const [focus, setFocus] = useState<AgentEditorFocus | undefined>(undefined);
  const dirty = useRef(false);
  // The exit a person must confirm while edits are unsaved: a close, or a link away.
  const [pendingExit, setPendingExit] = useState<(() => void) | null>(null);

  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const requestClose = () => {
    if (dirty.current) setPendingExit(() => close);
    else close();
  };
  const confirmLeave = useCallback(
    (leave: () => void) => {
      if (!dirty.current) return leave();
      setPendingExit(() => () => {
        close();
        leave();
      });
    },
    [close],
  );

  return (
    <>
      <Modal open={open} onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}>
        <ModalContent
          variant="base"
          closeLabel={t('close')}
          aria-describedby={undefined}
          onEscapeKeyDown={(event: { preventDefault: () => void }) => {
            if (hasOpenFloatingLayer()) return event.preventDefault();
            const active = document.activeElement;
            if (isEditable(active)) {
              event.preventDefault();
              (active as HTMLElement).blur();
            }
          }}
          className={cn(
            'flex flex-col space-y-0 overflow-hidden p-0',
            'max-md:inset-0 max-md:h-dvh max-md:max-h-dvh max-md:rounded-none max-md:border-0',
            'md:max-lg:h-[92dvh] lg:h-[min(860px,92vh)] lg:max-w-[1180px]',
          )}
        >
          <ModalTitle className="sr-only">{t('title', { name: bot.name })}</ModalTitle>
          {open ? (
            <DialogBody
              projectId={projectId}
              bot={bot}
              location={{ row, focus }}
              onLocationChange={(next) => {
                setFocus(next.focus);
                onRowChange(next.row);
              }}
              onDirtyChange={(next) => {
                dirty.current = next;
              }}
              confirmLeave={confirmLeave}
            />
          ) : null}
        </ModalContent>
      </Modal>
      <ConfirmDialog
        open={pendingExit !== null}
        onOpenChange={(next) => (next ? undefined : setPendingExit(null))}
        title={t('discardTitle')}
        description={t('discardDescription', { name: bot.name })}
        confirmLabel={t('discard')}
        confirmVariant="destructive"
        onConfirm={() => {
          const exit = pendingExit;
          setPendingExit(null);
          dirty.current = false;
          exit?.();
        }}
      />
    </>
  );
}

/** The dialog's reads, then the editor. The agent is the Bot's slug. */
function DialogBody({
  projectId,
  bot,
  location,
  onLocationChange,
  onDirtyChange,
  confirmLeave,
}: {
  projectId: string;
  bot: Bot;
  location: AgentEditorLocation;
  onLocationChange: (next: AgentEditorLocation) => void;
  onDirtyChange: (dirty: boolean) => void;
  confirmLeave: (leave: () => void) => void;
}) {
  const t = useTranslations('agentSettings.dialog');
  const accountId = useProjectAccountId(projectId);
  const canWrite = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_AGENT_WRITE, { accountId }).allowed === true;
  const detail = useQuery({
    queryKey: qk.project.detail(projectId),
    queryFn: () => getProjectDetail(projectId),
    ...contract('config'),
  });
  const config = detail.data?.config ?? null;
  const agent = toArray(config?.agents).find((entry) => entry.name === bot.bot_id) ?? null;
  const configQuery = useAgentConfig(projectId, bot.bot_id);

  if (detail.isPending || configQuery.isPending) {
    return (
      <div aria-busy className="flex flex-1 items-center justify-center">
        <Loading className="size-5" />
      </div>
    );
  }
  // A failed agent-config read still opens the editor from the Bot read: only
  // the project read is needed for the agent itself.
  if (detail.isError || !config || !agent) {
    return (
      <div className="flex flex-1 items-center justify-center px-6">
        <ErrorState
          size="sm"
          title={t('loadError', { name: bot.name })}
          action={
            <Button variant="outline" onClick={() => void detail.refetch()}>
              {t('retry')}
            </Button>
          }
        />
      </div>
    );
  }
  return (
    <AgentEditor
      key={bot.bot_id}
      host="dialog"
      projectId={projectId}
      agent={agent}
      config={config}
      initial={configQuery.data?.block ?? agentBlockFromScope(agent)}
      mode={agentEditorMode({ canWriteConfig: canWrite && configQuery.data?.editable === true, bot })}
      bot={bot}
      configError={configQuery.isError ? { retry: () => void configQuery.refetch() } : null}
      location={location}
      onLocationChange={onLocationChange}
      onDirtyChange={onDirtyChange}
      confirmLeave={confirmLeave}
    />
  );
}
