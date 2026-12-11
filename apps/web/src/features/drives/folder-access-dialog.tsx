'use client';

import { AgentMark } from '@kortix/ui/internal/components/agent-mark';
import { Button } from '@kortix/ui/button';
import { EntityAvatar } from '@kortix/ui/entity-avatar';
import { Field, FieldLabel } from '@kortix/ui/field';
import { Alert as BannerAlert, AlertDescription as BannerAlertDescription, AlertMedia as BannerAlertMedia } from '@kortix/ui/alert';
import Loading from '@kortix/ui/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '@kortix/ui/modal';
import { RadioGroup, RadioGroupItem } from '@kortix/ui/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@kortix/ui/select';
import { Skeleton } from '@kortix/ui/skeleton';
import { errorToast, successToast } from '@kortix/ui/toast';
import { UserAvatar } from '@kortix/ui/user-avatar';
import { useAuth } from '@/features/providers/auth-provider';
import { useProjectAgentIdentities } from '@kortix/ui/access/access/agent-principals';
import {
  EMPTY_PRINCIPAL_SELECTION,
  type PrincipalSelection,
} from '@kortix/ui/access/access/principal-picker';
import { PrincipalPicker } from '@kortix/ui/access';
import { useFolderAccess, useShareFolder, useUnshareFolder } from '@kortix/ui/files';
import { useTranslations } from '@/i18n/use-translations';
import { cn } from '@kortix/ui';
import type { FolderGrant, FolderLevel, FolderPrincipalType } from '@kortix/sdk';
import { LockIcon, UsersIcon, UsersThreeIcon, XIcon } from '@phosphor-icons/react';
import { type ReactNode, useId, useMemo, useState } from 'react';

import {
  type FolderAccessDraft,
  type FolderShareMode,
  type NamedAccess,
  derivedFrom,
  folderAudience,
  grantKey,
  inProjectFolder,
  isDerivedGrant,
  namedKey,
  planFolderAccess,
} from './folder-audience';

const FOLDER_LEVELS: FolderLevel[] = ['read', 'write', 'manage'];

export function folderName(path: string, root: string): string {
  return path === '/' ? root : (path.split('/').filter(Boolean).pop() ?? root);
}

/** A grant's avatar: a person's initials, or the team / agent / project glyph. */
export function GrantAvatar({ type, label }: { type: FolderPrincipalType; label: string }) {
  if (type === 'user') return <UserAvatar email={label} size="sm" />;
  // An agent grant's label is the agent's name: its pixel mark, on the `sm` tile's 22px.
  if (type === 'agent') return <AgentMark slug={label} size={14} tile={22} />;
  return <EntityAvatar icon={type === 'group' ? UsersIcon : UsersThreeIcon} label={label} size="sm" />;
}

/** One row of an access list, the same row the agent and account share dialogs draw. */
export function AccessRow({
  avatar,
  label,
  meta,
  action,
  muted = false,
}: {
  avatar: ReactNode;
  label: string;
  meta?: string;
  action?: ReactNode;
  muted?: boolean;
}) {
  return (
    <li className="bg-popover flex items-center gap-2.5 rounded-lg border px-3 py-2">
      {avatar}
      <span className="min-w-0 flex-1">
        <span className={cn('block truncate text-sm font-medium', muted ? 'text-muted-foreground' : 'text-foreground')}>
          {label}
        </span>
        {meta ? <span className="text-muted-foreground block truncate text-xs">{meta}</span> : null}
      </span>
      {action}
    </li>
  );
}

/**
 * The caller's own access that Kortix derives on each request (`grantId:
 * null`): why it exists and its level, with no control. No row stores it, so
 * nothing here changes or removes it.
 */
export function DerivedAccessRow({ grant }: { grant: FolderGrant }) {
  const t = useTranslations('drives');
  const { user } = useAuth();
  return (
    <AccessRow
      avatar={<GrantAvatar type={grant.principalType} label={grant.label} />}
      label={grant.principalId === user?.id ? t('you') : grant.label}
      meta={t(derivedFrom(grant) === 'repository' ? 'followsRepository' : 'givenByKortix')}
      action={<span className="text-muted-foreground shrink-0 text-xs">{t(`level.${grant.level}`)}</span>}
    />
  );
}

/**
 * Why a folder cannot be shared here: `/Project` follows repository access;
 * any other such folder holds the tree together. Under it, the caller's own
 * access Kortix derives there or above it (`grantId: null`).
 */
export function NotGrantableNote({ path, grants, textClassName }: { path: string; grants: readonly FolderGrant[]; textClassName: string }) {
  const t = useTranslations('drives');
  const derived = grants.filter(isDerivedGrant);
  return (
    <div className="space-y-2">
      <p className={textClassName}>{t(inProjectFolder(path) ? 'projectFolderNotGrantable' : 'notGrantable')}</p>
      {derived.length > 0 ? (
        <ul className="space-y-2">
          {derived.map((g) => (
            <DerivedAccessRow key={grantKey(g)} grant={g} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function LevelSelect({
  value,
  onChange,
  disabled,
  label,
}: {
  value: FolderLevel;
  onChange: (level: FolderLevel) => void;
  disabled?: boolean;
  label: string;
}) {
  const t = useTranslations('drives');
  return (
    <Select value={value} onValueChange={(v) => onChange(v as FolderLevel)} disabled={disabled}>
      <SelectTrigger size="md" className="w-28 shrink-0" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {FOLDER_LEVELS.map((l) => (
          <SelectItem key={l} value={l}>
            {t(`level.${l}`)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * Which agents get one folder of Files: none (admins only; in a person's own
 * folder, only them) or specific agents, each at view, edit or share. Every
 * session of a picked agent mounts the folder, and everyone who may use that
 * agent can open it. Nothing is shared with a person, a team or the whole
 * project. Nothing is written until Save, and the server checks every write.
 */
export function FolderAccessDialog({
  driveId,
  projectId,
  path,
  open,
  onOpenChange,
}: {
  driveId: string;
  projectId: string;
  path: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('drives');
  const access = useFolderAccess(driveId, path, open);
  const ready = open && !!access.data && access.data.path === path;
  return (
    <Modal open={open} onOpenChange={onOpenChange}>
      <ModalContent className="sm:max-w-lg">
        <ModalHeader>
          <ModalTitle>{t('shareTitle', { name: folderName(path, t('files')) })}</ModalTitle>
          <ModalDescription>{t('folderAccessDescription')}</ModalDescription>
        </ModalHeader>
        {ready ? (
          <FolderAccessForm
            // A fresh draft for every folder and every opening (closing unmounts the form). Never key on
            // the fetch time: every drive mutation on the page refetches the grants mid-edit.
            key={path}
            driveId={driveId}
            projectId={projectId}
            path={path}
            grants={access.data!.grants}
            canManage={access.data!.access === 'manage' && access.data!.grantable}
            grantable={access.data!.grantable}
            onDone={() => onOpenChange(false)}
          />
        ) : (
          <ModalBody>
            <Skeleton className="h-40 w-full" />
          </ModalBody>
        )}
      </ModalContent>
    </Modal>
  );
}

function FolderAccessForm({
  driveId,
  projectId,
  path,
  grants,
  canManage,
  grantable,
  onDone,
}: {
  driveId: string;
  projectId: string;
  path: string;
  grants: FolderGrant[];
  canManage: boolean;
  grantable: boolean;
  onDone: () => void;
}) {
  const t = useTranslations('drives');
  const id = useId();
  const { user } = useAuth();
  const current = useMemo(() => folderAudience(grants), [grants]);
  // Until the person edits, the draft follows the server, so a refetch that lands after opening
  // (a cached copy refreshed) shows. Once edited, a refetch keeps the edit.
  const [edited, setEdited] = useState<FolderAccessDraft | null>(null);
  const draft: FolderAccessDraft = edited ?? {
    // A grant to everyone is not served any more; a stale one reads as none.
    // Nothing shared: a derived audience (/Project follows repository access) is the same choice.
    mode: current.mode === 'everyone' || current.mode === 'derived' ? 'restricted' : current.mode,
    everyoneLevel: current.everyoneLevel,
    named: current.named,
  };
  const setDraft = (update: (d: FolderAccessDraft) => FolderAccessDraft) => setEdited((e) => update(e ?? draft));
  const identities = useProjectAgentIdentities(projectId, canManage);
  const share = useShareFolder();
  const unshare = useUnshareFolder();
  const [saving, setSaving] = useState(false);

  const plan = planFolderAccess(current, draft);
  const dirty = plan.put.length + plan.remove.length > 0;
  const locked = !canManage || saving;

  // A folder a derived grant covers is never "admins only": /Project follows repository access.
  const repository = current.derivedReason === 'repository';
  const restrictedLabel = current.owner
    ? current.owner.principalId === user?.id
      ? t('audienceOnlyYou')
      : t('audienceOnlyOwner', { name: current.owner.label })
    : current.derivedReason
      ? t(repository ? 'followsRepository' : 'givenByKortix')
      : t('audienceAdmins');
  const restrictedDescription = current.owner
    ? t('audienceOwnerDescription')
    : current.derivedReason
      ? t(repository ? 'audienceRepositoryDescription' : 'audienceDerivedDescription')
      : t('audienceAdminsDescription');
  const restrictedResult = current.derivedReason ? t(repository ? 'resultRepository' : 'resultDerived') : t('resultAdmins');

  // New picks join the list at "Can edit"; the picker itself stays empty.
  const onPick = (next: PrincipalSelection) => {
    const have = new Set(draft.named.map(namedKey));
    const added: NamedAccess[] = [];
    const agentNames = new Map(identities.data?.map((a) => [a.service_account_id, a.agent_name]));
    for (const saId of next.agentIds ?? []) {
      // The picker names an agent by its service account; a folder share names it by the agent's name.
      const name = agentNames.get(saId);
      if (name) added.push({ type: 'agent', id: name, label: name, level: 'write' });
    }
    const fresh = added.filter((n) => !have.has(namedKey(n)));
    if (fresh.length) setDraft((d) => ({ ...d, mode: d.mode === 'restricted' ? 'specific' : d.mode, named: [...d.named, ...fresh] }));
  };

  const save = async () => {
    setSaving(true);
    try {
      for (const p of plan.put) await share.mutateAsync({ driveId, path, ...p });
      for (const grantId of plan.remove) await unshare.mutateAsync({ driveId, grantId });
      successToast(t('shared'));
      onDone();
    } catch (err) {
      errorToast(err instanceof Error && err.message ? err.message : t('shareFailed'));
    } finally {
      setSaving(false);
    }
  };

  const showNamed = draft.mode !== 'restricted';
  const result =
    draft.mode === 'restricted' || draft.named.length === 0
        ? current.owner
          ? restrictedLabel
          : restrictedResult
        : t('resultSpecific', { count: draft.named.length });

  return (
    <>
      <ModalBody className="max-h-[60vh] space-y-4 overflow-y-auto">
        {!grantable ? (
          <NotGrantableNote path={path} grants={grants} textClassName="text-muted-foreground text-sm" />
        ) : (
          <>
            <Field className="gap-1.5">
              <FieldLabel>{t('whoCanAccess')}</FieldLabel>
              <RadioGroup
                value={draft.mode}
                onValueChange={(mode) => setDraft((d) => ({ ...d, mode: mode as FolderShareMode }))}
                className="space-y-2"
              >
                <RadioGroupItem
                  value="restricted"
                  id={`${id}-restricted`}
                  label={restrictedLabel}
                  description={restrictedDescription}
                  size="lg"
                  variant="outline"
                  disabled={locked}
                />
                <RadioGroupItem
                  value="specific"
                  id={`${id}-specific`}
                  label={t('audienceSpecific')}
                  description={t('audienceSpecificDescription')}
                  size="lg"
                  variant="outline"
                  disabled={locked}
                />
              </RadioGroup>
            </Field>

            {current.derived.length > 0 ? (
              <ul className="space-y-2">
                {current.derived.map((g) => (
                  <DerivedAccessRow key={grantKey(g)} grant={g} />
                ))}
              </ul>
            ) : null}

            {showNamed ? (
              <Field className="gap-1.5">
                <FieldLabel>{t('peopleWithAccess')}</FieldLabel>
                {draft.named.length > 0 ? (
                  <ul className="space-y-2">
                    {draft.named.map((n) => (
                      <AccessRow
                        key={namedKey(n)}
                        avatar={<GrantAvatar type={n.type} label={n.label} />}
                        label={n.type === 'agent' ? t('agentLabel', { name: n.label }) : n.label}
                        meta={n.type === 'agent' ? t('agentMountsMeta') : n.type === 'group' ? t('teamMeta') : undefined}
                        action={
                          canManage ? (
                            <div className="flex items-center gap-1">
                              <LevelSelect
                                value={n.level}
                                disabled={locked}
                                label={t('levelFor', { name: n.label })}
                                onChange={(level) =>
                                  setDraft((d) => ({
                                    ...d,
                                    named: d.named.map((x) => (namedKey(x) === namedKey(n) ? { ...x, level } : x)),
                                  }))
                                }
                              />
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="shrink-0"
                                aria-label={t('removeAccess', { name: n.label })}
                                disabled={locked}
                                onClick={() =>
                                  setDraft((d) => ({ ...d, named: d.named.filter((x) => namedKey(x) !== namedKey(n)) }))
                                }
                              >
                                <XIcon className="size-3.5" />
                              </Button>
                            </div>
                          ) : (
                            <span className="text-muted-foreground shrink-0 text-xs">{t(`level.${n.level}`)}</span>
                          )
                        }
                      />
                    ))}
                  </ul>
                ) : null}
                {canManage ? (
                  <PrincipalPicker
                    scope={{ kind: 'project', projectId }}
                    selection="multi"
                    kinds={['agent']}
                    value={EMPTY_PRINCIPAL_SELECTION}
                    onChange={onPick}
                    disabled={locked}
                    autoFocus={false}
                    searchPlaceholder={t('addAccess')}
                  />
                ) : null}
              </Field>
            ) : null}

            {current.inherited.length > 0 ? (
              <Field className="gap-1.5">
                <FieldLabel>{t('inheritedTitle')}</FieldLabel>
                <ul className="space-y-2">
                  {current.inherited.map((g) => (
                    <AccessRow
                      key={grantKey(g)}
                      muted
                      avatar={<GrantAvatar type={g.principalType} label={g.label} />}
                      label={g.principalType === 'agent' ? t('agentLabel', { name: g.label }) : g.label}
                      meta={t('inheritedFrom', { path: g.path })}
                      action={<span className="text-muted-foreground shrink-0 text-xs">{t(`level.${g.level}`)}</span>}
                    />
                  ))}
                </ul>
              </Field>
            ) : null}

            <BannerAlert variant="default" ><BannerAlertMedia><LockIcon /></BannerAlertMedia><BannerAlertDescription>
              <span data-testid="folder-access-result">{result}</span>
            </BannerAlertDescription></BannerAlert>
            {!canManage ? <p className="text-muted-foreground text-xs">{t('viewOnlyAccess')}</p> : null}
          </>
        )}
      </ModalBody>
      <ModalFooter className="sm:justify-between">
        <Button type="button" variant="outline" disabled={saving} onClick={onDone}>
          {t('cancel')}
        </Button>
        {canManage ? (
          <Button type="button" className="gap-1.5" disabled={!dirty || saving} onClick={() => void save()}>
            {saving ? <Loading className="size-3.5 shrink-0" /> : null}
            {t('save')}
          </Button>
        ) : null}
      </ModalFooter>
    </>
  );
}
