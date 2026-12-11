'use client';

import { listProjectAccess, type Artifact, type ArtifactVisibility } from '@kortix/sdk';
import { contract, qk, useArtifact, useArtifactMutations, useFeatureFlag } from '@kortix/sdk/react';
import { ShareOption } from '@kortix/ui/access/sharing-picker';
import { Button } from '@kortix/ui/button';
import Hint from '@kortix/ui/hint';
import { Input } from '@kortix/ui/input';
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from '@kortix/ui/input-group';
import { Label } from '@kortix/ui/label';
import Loading from '@kortix/ui/loading';
import { menuRow } from '@kortix/ui/menu-recipe';
import { Modal, ModalBody, ModalContent, ModalDescription, ModalFooter, ModalHeader, ModalTitle } from '@kortix/ui/modal';
import { Popover, PopoverAnchor, PopoverContent } from '@kortix/ui/popover';
import { RadioGroup } from '@kortix/ui/radio-group';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@kortix/ui/select';
import { errorToast, successToast } from '@kortix/ui/toast';
import { PROJECT_ACTIONS, useProjectCan } from '@kortix/ui/workspace';
import { Copy } from '@kortix/ui/icons';
import { UserAvatar } from '@kortix/ui/user-avatar';
import { ArrowSquareOutIcon, CheckIcon, MagnifyingGlassIcon, XIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';

import { useTranslations } from '@/i18n/use-translations';

const MODES: ArtifactVisibility[] = ['private', 'project', 'public'];
type Access = 'view' | 'edit';
const ACCESS: Access[] = ['view', 'edit'];

/** Who may open an artifact: only the people added, the whole project, or anyone with the link. */
export function ShareArtifactDialog({
  projectId,
  artifact,
  open,
  onOpenChange,
}: {
  projectId: string;
  artifact: Artifact;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('artifacts');
  const { update } = useArtifactMutations(projectId);
  // Focus goes back to the Share button only when the keyboard closed the dialog (Esc, Enter): there
  // it shows its focus ring. After a click (Cancel, ✕, Done, outside) focus stays off the button: the
  // returned focus kept a ring on it and opened its tooltip, as no click had asked for either.
  const byPointer = useRef(false);
  const searchRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const pointer = () => {
      byPointer.current = true;
    };
    const key = () => {
      byPointer.current = false;
    };
    document.addEventListener('pointerdown', pointer, true);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', pointer, true);
      document.removeEventListener('keydown', key, true);
    };
  }, []);
  // A public link needs project.artifact.public; one already public stays listed so it can be turned off.
  const canPublic = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_ARTIFACT_PUBLIC).allowed === true;
  // The state last saved: the dialog stays open after Save, so it compares and links against this,
  // not the `artifact` it opened with.
  const [saved, setSaved] = useState<Artifact>(artifact);
  const modes = MODES.filter((value) => value !== 'public' || canPublic || saved.visibility === 'public');
  const [mode, setMode] = useState<ArtifactVisibility>(artifact.visibility);
  const [people, setPeople] = useState<string[]>(artifact.shared_with_user_ids);
  // Can view / Can edit per person is part of `artifact_feature_flag`. The API also refuses a new
  // editor from anyone without write access to the path in Files: the choice shows only for them
  // (a list item has no `can_edit_files`: read the detail while the dialog is open).
  const editorsOn = useFeatureFlag(projectId, 'artifact_feature_flag').enabled === true;
  const own = (artifact as Artifact & { can_edit_files?: boolean }).can_edit_files;
  const detail = useArtifact(projectId, editorsOn && open && own === undefined ? artifact.artifact_id : null);
  const canGrantEdit = editorsOn && (own ?? detail.data?.can_edit_files) === true;
  // Of the people added, who may also edit (an older API sends no list: none).
  const savedEditors = saved.edit_user_ids ?? [];
  const [editors, setEditors] = useState<string[]>(savedEditors);
  // An editor whose granter lost write in Files cannot edit: they show as Can view. Choosing Can
  // edit again sends them, and the API records the person who saves as their granter.
  const [savedLapsed, setSavedLapsed] = useState<string[] | null>(null);
  const lapsed =
    savedLapsed ?? (artifact as Artifact & { lapsed_edit_user_ids?: string[] }).lapsed_edit_user_ids ?? detail.data?.lapsed_edit_user_ids ?? [];
  const [regranted, setRegranted] = useState<string[]>([]);
  const activeEditors = editors.filter((id) => !lapsed.includes(id) || regranted.includes(id));
  const keptEditors = activeEditors.filter((id) => people.includes(id));
  const sameIds = (a: readonly string[], b: readonly string[]) => [...a].sort().join() === [...b].sort().join();
  const changed =
    mode !== saved.visibility ||
    !sameIds(people, saved.shared_with_user_ids) ||
    (canGrantEdit && !sameIds(keptEditors, savedEditors.filter((id) => !lapsed.includes(id))));
  // The project roster: the names of the people added, and who can be added.
  const roster = useQuery({
    queryKey: qk.project.access(projectId),
    queryFn: () => listProjectAccess(projectId),
    enabled: open && mode === 'private',
    ...contract('inventory'),
  });
  const personOf = (id: string) => roster.data?.members.find((m) => m.user_id === id);
  const setAccess = (id: string, access: Access) => {
    const without = (now: string[]) => now.filter((x) => x !== id);
    setEditors((now) => (access === 'edit' ? [...without(now), id] : without(now)));
    setRegranted((now) => (access === 'edit' ? [...without(now), id] : without(now)));
  };
  // The add field lists matches only while it has focus: the roster is never laid out in the dialog.
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const needle = query.trim().toLowerCase();
  const matches = (roster.data?.members ?? []).filter(
    (m) =>
      m.user_id !== saved.created_by.user_id &&
      !people.includes(m.user_id) &&
      (!needle || m.name?.toLowerCase().includes(needle) || m.email?.toLowerCase().includes(needle)),
  );
  const add = (id: string) => {
    setPeople((now) => (now.includes(id) ? now : [...now, id]));
    setQuery('');
    // The new row shows at once; typing opens the list again.
    setSearching(false);
  };
  const remove = (id: string) => setPeople((now) => now.filter((x) => x !== id));

  // The link a person copies is the one that works now: the public page once Public is saved.
  const isPublic = saved.visibility === 'public' && mode === 'public' && Boolean(saved.public_url);
  const link = isPublic ? saved.public_url : saved.web_url;
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);
  const copy = async () => {
    if (!link) return;
    // The browser can refuse the clipboard (no permission, an insecure origin): say so.
    try {
      await navigator.clipboard.writeText(link);
      successToast(t('linkCopied'));
      setCopied(true);
      clearTimeout(copiedTimer.current);
      copiedTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      errorToast(t('linkCopyFailed'));
    }
  };

  const save = async () => {
    let result: Artifact;
    try {
      result = await update.mutateAsync({
        artifactId: artifact.artifact_id,
        visibility: mode,
        shared_with_user_ids: mode === 'private' ? people : [],
        // Without the choice the field is not sent: the API keeps the editors still shared with.
        ...(canGrantEdit ? { edit_user_ids: mode === 'private' ? keptEditors : [] } : {}),
      });
    } catch {
      // The API client toasts the error; the dialog stays open with the choice.
      return;
    }
    // The dialog stays open on the saved state: a public link is there to copy at once.
    const next = { ...saved, ...result };
    setSaved(next);
    setMode(next.visibility);
    setPeople(next.shared_with_user_ids);
    setEditors(next.edit_user_ids ?? []);
    setSavedLapsed(
      (result as Artifact & { lapsed_edit_user_ids?: string[] }).lapsed_edit_user_ids ?? lapsed.filter((id) => !keptEditors.includes(id)),
    );
    setRegranted([]);
    successToast(t('shareSaved'));
  };
  // Only Private keeps a list of people: another mode saved drops the ones added.
  const dropsPeople = mode !== 'private' && people.length > 0;

  return (
    <Modal open={open} onOpenChange={(value) => !update.isPending && onOpenChange(value)}>
      <ModalContent
        className="lg:max-w-md"
        onCloseAutoFocus={(e) => {
          if (byPointer.current) e.preventDefault();
        }}
      >
        <ModalHeader>
          <ModalTitle>{t('shareTitle', { title: artifact.title })}</ModalTitle>
          <ModalDescription>{t('shareHint')}</ModalDescription>
        </ModalHeader>
        <ModalBody className="max-h-[65vh] space-y-4 overflow-y-auto">
          <div className="space-y-2">
            <Label>{t('generalAccess')}</Label>
            <RadioGroup value={mode} onValueChange={(v) => setMode(v as ArtifactVisibility)} className="space-y-2">
              {modes.map((value) => (
                <ShareOption key={value} value={value} label={t(`visibility.${value}`)} desc={t(`visibilityHint.${value}`)} />
              ))}
            </RadioGroup>
            {dropsPeople ? (
              <p className="text-muted-foreground text-xs">
                {t('shareDropsPeople', { count: people.length })}
              </p>
            ) : null}
          </div>
          {mode === 'private' ? (
            <div className="space-y-2">
              <Label htmlFor="artifact-share-add">{t('people')}</Label>
              <Popover open={searching && (matches.length > 0 || needle.length > 0)} onOpenChange={(next) => !next && setSearching(false)}>
                <PopoverAnchor asChild>
                  <InputGroupSearch ref={searchRef}>
                    <InputGroupSearchIcon>
                      <MagnifyingGlassIcon />
                    </InputGroupSearchIcon>
                    <InputGroupSearchInput
                      id="artifact-share-add"
                      autoComplete="off"
                      role="combobox"
                      aria-expanded={searching}
                      aria-controls="artifact-share-matches"
                      placeholder={t('addPeople')}
                      value={query}
                      disabled={update.isPending}
                      onFocus={() => setSearching(true)}
                      onBlur={() => setSearching(false)}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        setSearching(true);
                      }}
                      onKeyDown={(e) => {
                        // Esc closes the list first; a second Esc closes the dialog.
                        if (e.key === 'Escape' && searching) {
                          e.preventDefault();
                          e.stopPropagation();
                          setSearching(false);
                          return;
                        }
                        if (e.key === 'Enter' && needle && matches[0]) {
                          e.preventDefault();
                          add(matches[0].user_id);
                        }
                      }}
                    />
                  </InputGroupSearch>
                </PopoverAnchor>
                {/* Portalled above the dialog: the list floats over the rows instead of pushing them down. */}
                <PopoverContent
                  align="start"
                  className="w-(--anchor-width) p-1"
                  onOpenAutoFocus={(e) => e.preventDefault()}
                  onCloseAutoFocus={(e) => e.preventDefault()}
                  onInteractOutside={(e) => {
                    if (searchRef.current?.contains(e.target as Node)) e.preventDefault();
                  }}
                >
                  {matches.length === 0 ? (
                    <p className="text-muted-foreground px-2 py-1.5 text-sm">{t('noPeopleMatch')}</p>
                  ) : (
                    <ul id="artifact-share-matches" role="listbox" aria-label={t('addPeople')} className="max-h-60 overflow-y-auto overscroll-contain">
                      {matches.map((m) => {
                        const name = m.name || m.email || m.user_id;
                        return (
                          <li key={m.user_id} role="option" aria-selected={false}>
                            <button
                              type="button"
                              // Keep focus in the field until the click lands.
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => add(m.user_id)}
                              className={menuRow('lg', 'default', 'cursor-pointer gap-2.5 text-left')}
                            >
                              <UserAvatar name={name} email={m.email ?? m.user_id} avatarUrl={m.avatar_url} colorKey={m.user_id} size="sm" />
                              <span className="min-w-0 flex-1">
                                <span className="text-foreground block truncate text-sm">{name}</span>
                                {m.name && m.email ? <span className="text-muted-foreground block truncate text-xs">{m.email}</span> : null}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </PopoverContent>
              </Popover>
              {people.length > 0 ? (
                <ul className="divide-border border-border divide-y rounded-lg border" data-testid="artifact-share-people">
                  {people.map((id) => {
                    const person = personOf(id);
                    const name = person?.name || person?.email || id;
                    return (
                      <li key={id} className="flex items-center gap-3 px-3 py-2">
                        <UserAvatar name={name} email={person?.email ?? id} avatarUrl={person?.avatar_url} colorKey={id} size="sm" />
                        <span className="text-foreground min-w-0 flex-1 truncate text-sm">{name}</span>
                        {canGrantEdit ? (
                          <Select value={activeEditors.includes(id) ? 'edit' : 'view'} onValueChange={(v) => setAccess(id, v as Access)} disabled={update.isPending}>
                            <SelectTrigger variant="transparent" className="w-auto shrink-0" aria-label={t('accessFor', { name })}>
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {ACCESS.map((a) => (
                                <SelectItem key={a} value={a}>
                                  {t(`access.${a}`)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : null}
                        <Hint label={t('removePerson', { name })} side="top">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="text-muted-foreground shrink-0"
                            aria-label={t('removePerson', { name })}
                            onClick={() => remove(id)}
                            disabled={update.isPending}
                          >
                            <XIcon />
                          </Button>
                        </Hint>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </div>
          ) : null}
          <div className="space-y-2">
            <Label htmlFor="artifact-share-link">{isPublic ? t('publicLink') : t('appLink')}</Label>
            <div className="flex gap-2">
              <Input
                id="artifact-share-link"
                readOnly
                value={link ?? ''}
                className="min-w-0 font-mono text-xs md:text-xs"
                onFocus={(e) => e.currentTarget.select()}
                data-testid="artifact-share-link"
              />
              <Button variant="outline" onClick={copy} disabled={!link} className="shrink-0" aria-live="polite">
                {copied ? <CheckIcon /> : <Copy />}
                {copied ? t('copied') : t('copyLink')}
              </Button>
              {isPublic && link ? (
                <Hint label={t('openNewTab')} side="top">
                  <Button variant="ghost" size="icon" className="text-muted-foreground shrink-0" aria-label={t('openNewTab')} asChild>
                    <a href={link} target="_blank" rel="noopener noreferrer">
                      <ArrowSquareOutIcon />
                    </a>
                  </Button>
                </Hint>
              ) : null}
            </div>
            {isPublic ? null : (
              <p className="text-muted-foreground text-xs">
                {mode === 'public' && saved.visibility !== 'public' ? t('publicAfterSave') : t('appLinkHint')}
              </p>
            )}
          </div>
        </ModalBody>
        <ModalFooter>
          {changed ? (
            <>
              <Button variant="outline" onClick={() => onOpenChange(false)} disabled={update.isPending}>
                {t('cancel')}
              </Button>
              <Button onClick={save} disabled={update.isPending} aria-busy={update.isPending}>
                {update.isPending ? <Loading className="size-4 shrink-0" /> : null}
                {t('save')}
              </Button>
            </>
          ) : (
            // Nothing to save: the one way out. A save keeps the dialog open on this.
            <Button onClick={() => onOpenChange(false)}>{t('done')}</Button>
          )}
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
