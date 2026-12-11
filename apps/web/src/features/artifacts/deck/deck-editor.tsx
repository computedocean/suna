'use client';

/**
 * An HTML deck (`kortix-deck` v1) opened as an editable presentation.
 *
 * The entry file is the only source of truth. The editor reads it once, keeps it in a
 * per-editor zustand store (`deck-store.ts`) and writes every edit back through the doc
 * autosave (`doc-autosave.ts`): one save at a time, each naming the version it edited
 * (`base_version`). An agent's write while nothing is unsaved loads in place as one undo step;
 * a write that meets unsaved edits asks Reload or Keep mine.
 */

import { getArtifact, readArtifactFile, type ArtifactDetail } from '@kortix/sdk';
import { useArtifactMutations } from '@kortix/sdk/react';
import { Alert, AlertActions, AlertDescription, AlertMedia, AlertTitle } from '@kortix/ui/alert';
import { Button } from '@kortix/ui/button';
import { ConfirmDialog } from '@kortix/ui/confirm-dialog';
import { ErrorState } from '@kortix/ui/error-state';
import Loading from '@kortix/ui/loading';
import { errorToast, infoToast, undoToast } from '@kortix/ui/toast';
import { SparkleIcon, WarningIcon } from '@phosphor-icons/react';
import { AnimatePresence } from 'motion/react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useTranslations } from '@/i18n/use-translations';

import {
  createDocSaver,
  pendingSave,
  saveOnLeave,
  type DocSaver,
  type DocSaveStatus,
  type Known,
} from '../doc-autosave';
import { askMarker, plainReply } from '../ask-turn';
import { useUpdatedElsewhere } from '../use-updated-elsewhere';
import { announceDeck, DeckAnnouncer, useScopeLabel, DeckAskComposer, DeckAskContext, type DeckAskApi } from './deck-ask';
import { askContext, askScope } from './deck-ask-model';
import { DeckProjectContext, KORTIX_AUTHOR } from './deck-comments';
import { replyTo } from './deck-comments-model';
import { mergeAgentEdit, restoreElements } from './deck-merge';
import { setTitle } from './deck-model';
import { createAssetUploads, createDeckWrite, stripAssets } from './deck-assets';
import { clearAssetPreviews, dropAssetPreview, setAssetPreview, settleAssetPreview } from './deck-urls';
import { DeckBottomBar, DeckHeaderControls, DeckNotes } from './deck-chrome';
import { DeckAssetsContext, type DeckAssets } from './deck-insert-bar';
import { createStageBridge, DeckSaveContext, DeckStageContext, DeckStoreProvider, useDeck } from './deck-context';
import { useDeckExport } from './deck-export';
import type { DeckExportApi } from './deck-export-formats';
import { DeckProperties } from './deck-properties';
import { DeckGrid, DeckRail } from './deck-rail';
import { DeckPresent } from './deck-present';
import { DeckStage } from './deck-stage';
import { createDeckStore, normalizeDeck, slideToFollow, type DeckStore } from './deck-store';
import { hasActiveContent } from './deck-sanitize';
import { DeckBaseContext, DeckFonts } from './deck-thumb';
import { parseSlideHash, slideHash } from './deck-view';
import { DeckLayoutDialog } from './deck-layout-dialog';
import { copySlideLink } from './deck-slide-menu';
import { useDeckClipboard } from './use-deck-clipboard';
import { useDeckKeys } from './use-deck-keys';

const PROPERTIES_KEY = 'kortix.deck.propertiesOpen';
const NOTES_KEY = 'kortix.deck.notesOpen';
const NOTES_HEIGHT_KEY = 'kortix.deck.notesHeight';
/** Below this editor width the properties panel lies over the stage instead of beside it. */
const PANEL_OVERLAY_BELOW = 1100;

/** Agent writes this long after its Ask turn ended still merge as part of it (the last poll lands late). */
/** After the turn ends, one poll's time in which the agent's last write still merges quietly. */
const ASK_GRACE_MS = 5_000;
/** How long "Kortix changed an element you edited" stays: long enough to read and reach Undo. */
const ASK_CONFLICT_MS = 8_000;

const isConflict = (err: unknown) =>
  (err as { status?: number }).status === 409 &&
  (err as { code?: string }).code === 'version_conflict';

type ScriptGate = 'none' | 'ask' | 'asking' | 'ok';

export interface DeckEditorProps {
  projectId: string;
  artifact: ArtifactDetail;
  editable: boolean;
  onStatus: (status: DocSaveStatus) => void;
  /** Open the deck again at its current version (the conflict's Reload). */
  onReload: () => void;
  /**
   * Ask Kortix: the chat opens beside the deck and sends `text`; resolves with the answer's words
   * when the turn that answers it ends (null when it failed). Absent: this viewer cannot ask.
   */
  onAsk?: (request: { id: number; text: string; marker: string }) => Promise<string | null>;
  /** The artifact header's slot for the deck's own controls (View, Add slide, Present). */
  headerSlot: HTMLElement | null;
  /** Keep `#slide-<id>` in the address bar (the full page; not the session panel). */
  deepLink?: boolean;
  /** The deck's downloads (PowerPoint, PDF, PNG, HTML) for the viewer's Download menu; null while loading. */
  onExport?: (api: DeckExportApi | null) => void;
  /**
   * The panel of the session that makes the deck, while that session works: the chat beside it
   * says what the agent writes. Its writes merge with the person's edits as an Ask turn's do (no
   * "Updated elsewhere" notice, no conflict banner), and a slide added after the last one is shown
   * when the last one was on screen (a deck built slide by slide). False once the run ends.
   */
  followAgent?: boolean;
}

export function DeckEditor({
  projectId,
  artifact,
  editable,
  onStatus,
  onReload,
  onAsk,
  headerSlot,
  deepLink = false,
  onExport,
  followAgent = false,
}: DeckEditorProps) {
  const t = useTranslations('artifacts.deck');
  const scopeLabel = useScopeLabel();
  const scopeLabelRef = useRef(scopeLabel);
  useEffect(() => {
    scopeLabelRef.current = scopeLabel;
  });
  const { save: saveMutation } = useArtifactMutations(projectId);
  const latest = useRef({ save: saveMutation, onStatus, artifact });
  useEffect(() => {
    latest.current = { save: saveMutation, onStatus, artifact };
  });

  // The same file text always gives the same ids: a deck written without ids gets them once.
  const normalized = useRef(new Map<string, string>());
  // The file text as read last, before `normalize` strips its scripts.
  const lastRaw = useRef('');
  const normalize = useCallback((raw: string) => {
    lastRaw.current = raw;
    const map = normalized.current;
    let html = map.get(raw);
    if (html === undefined) {
      html = normalizeDeck(raw);
      map.set(raw, html);
      while (map.size > 8) map.delete(map.keys().next().value!);
    }
    return html;
  }, []);

  const oldVersion = artifact.version.id ?? undefined;
  const readNow = useCallback(async (): Promise<Known> => {
    const { artifact: current } = latest.current;
    const [detail, blob] = await Promise.all([
      getArtifact(projectId, current.artifact_id),
      readArtifactFile(projectId, current.artifact_id, oldVersion ? { version: oldVersion } : {}),
    ]);
    return { version: detail.entry_version, text: normalize(await blob.text()) };
  }, [projectId, oldVersion, normalize]);
  // The saver reads through this ref: a new `readNow` (a new version after each save) must not
  // rebuild the saver from the version it opened with.
  const readNowRef = useRef(readNow);
  useEffect(() => {
    readNowRef.current = readNow;
  }, [readNow]);

  // ── Load ─────────────────────────────────────────────────────────────────
  const saver = useRef<DocSaver | null>(null);
  const updatedElsewhere = useUpdatedElsewhere(artifact.artifact_id);
  const [store, setStore] = useState<DeckStore | null>(null);
  const [start, setStart] = useState<Known | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // A deck with scripts or `on*` handlers loses them on its first save: ask once, before it.
  // `ask`: not answered yet; the first edit shows the question and waits for it.
  const [scripts, setScriptsState] = useState<ScriptGate>('none');
  const scriptsRef = useRef<ScriptGate>('none');
  const setScripts = useCallback((next: ScriptGate) => {
    scriptsRef.current = next;
    setScriptsState(next);
  }, []);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        await pendingSave(artifact.artifact_id);
        const known = await readNow();
        if (!live) return;
        const scripted = editable && hasActiveContent(lastRaw.current);
        const deckStore = createDeckStore({
          html: known.text,
          editable,
          slideId: deepLink ? parseSlideHash(window.location.hash) : null,
          onChange: (_html, kind) => {
            updatedElsewhere.edited();
            const gate = scriptsRef.current;
            if (gate === 'ask') setScripts('asking');
            if (gate === 'ask' || gate === 'asking') return;
            // A slide added, moved or deleted saves at once; notes typing waits for quiet.
            saver.current?.edited(kind);
          },
        });
        setScripts(scripted ? 'ask' : 'none');
        setStore(deckStore);
        setStart(known);
      } catch {
        if (live) setLoadError(true);
      }
    })();
    return () => {
      live = false;
    };
    // The editor opens once per artifact; a new version reaches it through `refresh` below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artifact.artifact_id, attempt]);

  // ── Name ─────────────────────────────────────────────────────────────────
  // A rename writes the deck's <title> on the server (downloads and agents read the name from the
  // file); the header saves this editor's edits before it renames (`settleSaves`). Here every undo
  // step takes the new <title>, with no new step and no save of its own, so ⌘Z never brings the
  // old name back and the file's new version is read as this tab's text (`pullExternal`).
  const named = useRef(artifact.title);
  useEffect(() => {
    const title = artifact.title;
    if (!store || title === named.current) return;
    named.current = title;
    if (editable) store.getState().scrubHistory((html) => setTitle(html, title).html, { save: false });
  }, [artifact.title, editable, store]);

  // ── Assets ───────────────────────────────────────────────────────────────
  // Images and videos added in this editor. Each is saved on its own before the deck that
  // points at it; a path the artifact has already is not sent again.
  const uploads = useMemo(
    () => createAssetUploads(artifact.version.files.map((f) => f.path)),
    // One queue per artifact opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [artifact.artifact_id],
  );
  // This editor's local previews: revoked when it closes, never another editor's.
  const [previewOwner] = useState(() => ({}));
  const assets = useMemo<DeckAssets>(
    () => ({
      add: (path, bytes) => uploads.add(path, bytes),
      pathForHash: (hash) => uploads.pathForHash(hash),
      preview: (path, url) => setAssetPreview(path, url, previewOwner),
    }),
    [uploads, previewOwner],
  );
  useEffect(() => () => clearAssetPreviews(previewOwner), [previewOwner]);
  const assetsRefusedText = t('insert.uploadFailed');
  const assetsRefused = useRef<(paths: string[], fresh: boolean) => void>(() => {});
  useEffect(() => {
    assetsRefused.current = (paths, fresh) => {
      // The server refused the files: the elements that point at them leave the deck and every
      // undo step, adding no step, so no undo brings back a picture that is not there.
      for (const path of paths) dropAssetPreview(path);
      store?.getState().scrubHistory((html) => stripAssets(html, paths));
      if (fresh) errorToast(assetsRefusedText);
    };
  });

  // ── Save ─────────────────────────────────────────────────────────────────
  const [conflict, setConflict] = useState(false);
  const lastKnown = useRef<{ start: Known; known: Known } | null>(null);
  const [confirmReload, setConfirmReload] = useState(false);
  useEffect(() => {
    if (!editable || !start || !store) return;
    const { artifact: current } = latest.current;
    // A re-run of this effect (new uploads, a hot reload) rebuilds the saver from the version the
    // last one knew, never from the version the editor opened with: that base would be a 409.
    const from = lastKnown.current?.start === start ? lastKnown.current.known : start;
    const deckSaver = createDocSaver(from, {
      artifactId: current.artifact_id,
      write: createDeckWrite({
        uploads,
        entry: current.entry,
        save: async (files, base, options) => {
          const next = await latest.current.save.mutateAsync({
            artifactId: current.artifact_id,
            ...(base ? { base_version: base } : {}),
            ...(options?.keepalive ? { keepalive: true } : {}),
            files,
          });
          // A saved asset: the stage shows the server's copy and the local one is let go.
          for (const path of Object.keys(files))
            if (path !== current.entry) void settleAssetPreview(path, new URL(path, latest.current.artifact.version.view_url).href);
          return next.entry_version;
        },
        onRefused: (paths, fresh) => assetsRefused.current(paths, fresh),
      }),
      read: () => readNowRef.current(),
      text: () => store.getState().html,
      onStatus: (status) => latest.current.onStatus(status),
      // During an Ask turn the agent's write is expected: merge it instead of asking.
      onConflict: () =>
        void askConflict
          .current()
          .catch(() => false)
          .then((merged) => merged || setConflict(true)),
      isConflict,
    });
    saver.current = deckSaver;
    const onLeave = (e: BeforeUnloadEvent) => {
      // Edits held for the scripts question are not saved yet either.
      const held = scriptsRef.current === 'asking' && store.getState().html !== start.text;
      if (deckSaver.busy() || held) e.preventDefault();
    };
    window.addEventListener('beforeunload', onLeave);
    const stopLeave = saveOnLeave(deckSaver);
    return () => {
      stopLeave();
      window.removeEventListener('beforeunload', onLeave);
      setConflict(false);
      deckSaver.close();
      lastKnown.current = { start, known: deckSaver.known() };
      if (saver.current === deckSaver) saver.current = null;
    };
  }, [editable, start, store, uploads]);

  // ── Ask Kortix ───────────────────────────────────────────────────────────
  // The Ask turn running: the deck as it was when it was sent (then as the agent last wrote it),
  // so the agent's write merges with what the person changed meanwhile (`deck-merge.ts`).
  const askRun = useRef<{ id: number; base: string; join: string; endedAt: number | null; follow?: boolean } | null>(null);
  const conflictText = t('ask.conflict');
  // After the turn the write may be anyone's: the toast does not name Kortix.
  const conflictElsewhereText = t('ask.conflictElsewhere');
  const undoText = t('ask.keepMine');
  const undoneText = t('undone');
  const askLive = () => {
    const run = askRun.current;
    return run && (run.endedAt === null || Date.now() - run.endedAt < ASK_GRACE_MS) ? run : null;
  };
  /** Merge the agent's `now` into the deck on screen as the turn's one external step. */
  const mergeAgent = (run: NonNullable<typeof askRun.current>, now: Known) => {
    if (!store) return { html: now.text, conflicts: [] as string[] };
    const mine = store.getState().html;
    const merged = mergeAgentEdit(run.base, mine, now.text);
    run.base = now.text;
    store.getState().loadExternal(merged.html, { join: run.join });
    if (merged.conflicts.length) {
      const ids = merged.conflicts;
      undoToast(run.endedAt === null ? conflictText : conflictElsewhereText, {
        id: `deck-ask-conflict-${run.id}`,
        duration: ASK_CONFLICT_MS,
        undoLabel: undoText,
        onUndo: () => {
          store.getState().apply(restoreElements(store.getState().html, mine, ids), { select: null });
          announceDeck(undoneText);
        },
      });
    }
    return merged;
  };
  // A save met the agent's write (the person edited during the turn): merge, then save on it.
  const askConflict = useRef<() => Promise<boolean>>(async () => false);
  useEffect(() => {
    askConflict.current = async () => {
      const run = askLive();
      const deckSaver = saver.current;
      if (!run || !deckSaver) return false;
      const now = await readNowRef.current().catch(() => null);
      if (!now) return false;
      mergeAgent(run, now);
      deckSaver.rebase(now);
      return true;
    };
  });

  /** Show a write that is not this tab's: merged into an Ask turn, else with "Updated elsewhere". */
  const pullExternal = useCallback(
    async (version?: string | null) => {
      const deckSaver = saver.current;
      if (!deckSaver || !store) return;
      // Edits held for the scripts question are unsaved too: they are not replaced.
      if (scriptsRef.current === 'asking') return;
      const now = await deckSaver.refresh(version);
      if (!now) return;
      // The file holds what this editor shows (the server wrote a rename's <title>): nothing to show.
      if (now.text === store.getState().html) return;
      const run = askLive();
      // Writes that land during an Ask turn or a making run (and shortly after) are expected: no notice.
      if (run) {
        const before = store.getState();
        const merged = mergeAgent(run, now);
        if (run.follow) {
          const after = store.getState();
          const next = slideToFollow(
            before.slides.map((sl) => sl.id),
            before.currentSlideId,
            after.slides.map((sl) => sl.id),
          );
          if (next) after.goTo(next);
        }
        // The person's kept edits are not in the file yet: save the merged deck on the agent's version.
        if (merged.html !== now.text) deckSaver.edited('structural');
        return;
      }
      store.getState().loadExternal(now.text);
      updatedElsewhere.announce({
        text: now.text,
        current: () => store.getState().html === now.text,
        // A new step (the outside version stays one ⌘Z away). While the scripts question is
        // unanswered, the restore waits for it like any edit.
        restore: () =>
          store.getState().apply(
            { html: now.previous, slides: [store.getState().currentSlideId ?? ''] },
            { select: null },
          ),
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, conflictText, conflictElsewhereText, undoText, undoneText],
  );

  // The making session works: the agent publishes slide by slide on its own base version. Its
  // writes merge with what the person edits meanwhile, as an Ask turn's do (a save that meets one
  // merges and saves on it). The run ends with the session's work; the grace window still merges.
  useEffect(() => {
    if (!editable || !store) return;
    const run = askRun.current;
    if (followAgent) {
      if (run && run.endedAt === null) return;
      const id = Date.now();
      askRun.current = { id, base: saver.current?.known().text ?? store.getState().html, join: `follow:${id}`, endedAt: null, follow: true };
      return;
    }
    if (run?.follow && run.endedAt === null) run.endedAt = Date.now();
  }, [followAgent, editable, store]);

  // The file moved (an agent wrote it): an editor with nothing unsaved shows the new version.
  const fileVersion = artifact.entry_version;
  useEffect(() => {
    void pullExternal(fileVersion);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileVersion]);

  const onAskRef = useRef(onAsk);
  useEffect(() => {
    onAskRef.current = onAsk;
  });
  const hasAsk = !!onAsk;
  const askApi = useMemo<DeckAskApi | null>(() => {
    if (!hasAsk || !editable || !store) return null;
    return {
      run({ text, target, commentId }) {
        const send = onAskRef.current;
        if (!send) return;
        const s = store.getState();
        const id = Date.now();
        const marker = askMarker(id);
        const scope = askScope(s.deck, target);
        const prompt = askContext({
          text,
          label: scopeLabelRef.current(scope),
          ...(commentId ? { reply: 'comment' as const } : {}),
          artifactId: latest.current.artifact.artifact_id,
          entry: latest.current.artifact.entry,
          scope,
          marker,
        });
        // The base is the saved file the agent will read: edits not saved yet count as the
        // person's, so the merge keeps them. They are saved now too.
        const deckSaver = saver.current;
        const base = deckSaver?.known().text ?? s.html;
        deckSaver?.flush();
        askRun.current = { id, base, join: `ask:${id}`, endedAt: null };
        s.setAskRun(
          scope.kind === 'deck'
            ? { slideId: null, elementIds: [] }
            : { slideId: scope.slideId, elementIds: scope.kind === 'elements' ? scope.elements.map((e) => e.id) : [] },
        );
        void send({ id, text: prompt, marker }).then(async (reply) => {
          const run = askRun.current;
          if (run?.id !== id) return;
          run.endedAt = Date.now();
          store.getState().setAskRun(null);
          // The agent's last write first, so the reply below saves on top of it (no conflict).
          await pullExternal();
          if (commentId && reply)
            store.getState().apply(replyTo(store.getState().deck, commentId, { text: plainReply(reply), author: KORTIX_AUTHOR, authorId: null }), {
              select: null,
            });
        });
      },
    };
  }, [hasAsk, editable, store, pullExternal]);

  // ⌘S saves now (here, and from the text being edited in the stage frame).
  const saveNow = useCallback(() => saver.current?.flush(), []);
  useEffect(() => {
    if (!editable) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 's' || !(e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      saver.current?.flush();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editable]);

  // `#slide-<id>` follows the slide on screen.
  useEffect(() => {
    if (!deepLink || !store) return;
    const write = (id: string | null) => {
      const hash = id ? slideHash(id) : '';
      if (window.location.hash === hash) return;
      const url = `${window.location.pathname}${window.location.search}${hash}`;
      window.history.replaceState(window.history.state, '', url);
    };
    write(store.getState().currentSlideId);
    // A link to another slide of this deck, followed on this page.
    const onHash = () => {
      const id = parseSlideHash(window.location.hash);
      if (id) store.getState().goTo(id);
    };
    window.addEventListener('hashchange', onHash);
    const stop = store.subscribe((s, prev) => {
      if (s.currentSlideId !== prev.currentSlideId) write(s.currentSlideId);
    });
    return () => {
      window.removeEventListener('hashchange', onHash);
      stop();
    };
  }, [deepLink, store]);

  // The properties panel: open or closed as this browser left it last.
  const [stageBridge] = useState(createStageBridge);
  // The properties panel and the speaker notes keep their open state (and the notes their height)
  // across decks and reloads, per browser.
  useEffect(() => {
    if (!store) return;
    try {
      if (localStorage.getItem(PROPERTIES_KEY) === '1') store.getState().setPropertiesOpen(true);
      if (localStorage.getItem(NOTES_KEY) === '1') store.getState().setNotesOpen(true);
      const height = Number(localStorage.getItem(NOTES_HEIGHT_KEY));
      if (height) store.getState().setNotesHeight(height);
    } catch {
      // Storage blocked: the panels start closed.
    }
    return store.subscribe((s, prev) => {
      try {
        if (s.propertiesOpen !== prev.propertiesOpen) localStorage.setItem(PROPERTIES_KEY, s.propertiesOpen ? '1' : '0');
        if (s.notesOpen !== prev.notesOpen) localStorage.setItem(NOTES_KEY, s.notesOpen ? '1' : '0');
        if (s.notesHeight !== prev.notesHeight) localStorage.setItem(NOTES_HEIGHT_KEY, String(s.notesHeight));
      } catch {
        // Storage blocked: the choice lasts until the page closes.
      }
    });
  }, [store]);

  useDeckExport(store, artifact, onExport);

  const root = useRef<HTMLDivElement>(null);
  const onCopyLink = useCallback(
    (id: string) => void copySlideLink(id, { copied: t('linkCopied'), failed: t('copyFailed') }),
    [t],
  );
  useDeckKeys(root, store, headerSlot, onCopyLink);
  const onPresentEnd = useCallback(() => root.current?.focus({ preventScroll: true }), []);
  const untitled = useCallback((n: number) => t('slideNumber', { n }), [t]);
  const onCutAll = useCallback(() => infoToast(t('deleteLastHint')), [t]);
  useDeckClipboard(root, store, untitled, onCutAll);
  // The keyboard starts in the deck, so the arrow keys move through it at once.
  useEffect(() => {
    if (store && !document.activeElement?.closest('input, textarea, [contenteditable="true"]'))
      root.current?.focus({ preventScroll: true });
  }, [store]);

  /** Continue: the held edits save, and the deck saves from now on without its scripts. */
  const allowScripts = () => {
    setScripts('ok');
    saver.current?.edited();
  };
  /** Cancel: the deck goes back to the file and stays read-only, so nothing is saved. */
  const keepScripts = () => {
    setScripts('none');
    if (!store || !start) return;
    store.getState().loadExternal(start.text);
    store.setState({ editable: false });
  };

  const keepMine = () => {
    setConflict(false);
    saver.current?.keepMine();
  };

  // ── Render ───────────────────────────────────────────────────────────────
  if (loadError) {
    return (
      <div className="grid flex-1 place-items-center p-6">
        <ErrorState
          size="sm"
          title={t('loadError')}
          action={
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setLoadError(false);
                setAttempt((n) => n + 1);
              }}
            >
              {t('retry')}
            </Button>
          }
        />
      </div>
    );
  }
  if (!store) {
    return (
      <div className="bg-muted grid flex-1 place-items-center">
        <Loading className="size-4" />
      </div>
    );
  }
  return (
    <DeckStoreProvider value={store}>
      <DeckSaveContext.Provider value={saveNow}>
        <DeckStageContext.Provider value={stageBridge}>
        <DeckAssetsContext.Provider value={assets}>
        <DeckBaseContext.Provider value={artifact.version.view_url}>
        <DeckProjectContext.Provider value={projectId}>
          <DeckFonts />
          <div
            ref={root}
            tabIndex={-1}
            className="bg-background @container/deck flex min-h-0 min-w-0 flex-1 flex-col outline-none"
            data-testid="deck-editor"
          >
            {editable && conflict ? (
              <div className="border-b px-3 py-2">
                <Alert variant="warning">
                  <AlertMedia>
                    <WarningIcon />
                  </AlertMedia>
                  <AlertTitle>{t('conflictTitle')}</AlertTitle>
                  <AlertDescription>{t('conflict')}</AlertDescription>
                  <AlertActions>
                    <Button size="xs" variant="outline" onClick={keepMine}>
                      {t('conflictKeepMine')}
                    </Button>
                    <Button size="xs" variant="outline" onClick={() => setConfirmReload(true)}>
                      {t('conflictReload')}
                    </Button>
                  </AlertActions>
                </Alert>
              </div>
            ) : null}
            {scripts === 'asking' ? (
              <div className="border-b px-3 py-2">
                <Alert variant="warning" data-testid="deck-scripts-alert">
                  <AlertMedia>
                    <WarningIcon />
                  </AlertMedia>
                  <AlertTitle>{t('scriptsTitle')}</AlertTitle>
                  <AlertDescription>{t('scriptsHint')}</AlertDescription>
                  <AlertActions>
                    <Button size="xs" variant="outline" onClick={keepScripts}>
                      {t('scriptsCancel')}
                    </Button>
                    <Button size="xs" onClick={allowScripts}>
                      {t('scriptsContinue')}
                    </Button>
                  </AlertActions>
                </Alert>
              </div>
            ) : null}
            <DeckAskContext.Provider value={askApi}>
              <DeckBody title={artifact.title} canAsk={!!askApi} />
            </DeckAskContext.Provider>
            {headerSlot ? createPortal(<DeckHeader />, headerSlot) : null}
          </div>
          <DeckLayoutDialog />
          <DeckPresent artifactId={artifact.artifact_id} title={artifact.title} onEnd={onPresentEnd} />
          <ConfirmDialog
            open={confirmReload && conflict}
            onOpenChange={setConfirmReload}
            title={t('conflictReloadTitle')}
            description={t('conflictReloadHint')}
            confirmLabel={t('conflictReload')}
            onConfirm={() => {
              setConfirmReload(false);
              onReload();
            }}
          />
        </DeckProjectContext.Provider>
        </DeckBaseContext.Provider>
        </DeckAssetsContext.Provider>
        </DeckStageContext.Provider>
      </DeckSaveContext.Provider>
    </DeckStoreProvider>
  );
}

/** The header's deck controls. They render through a portal: the store's context still reaches them. */
function DeckHeader() {
  const hasSlides = useDeck((s) => s.slides.length > 0);
  return <DeckHeaderControls hasSlides={hasSlides} />;
}

function DeckBody({ title, canAsk }: { title: string; canAsk: boolean }) {
  const t = useTranslations('artifacts.deck');
  const view = useDeck((s) => s.view);
  const railOpen = useDeck((s) => s.railOpen);
  const notesOpen = useDeck((s) => s.notesOpen);
  const editable = useDeck((s) => s.editable);
  const empty = useDeck((s) => s.slides.length === 0);
  const addSlide = useDeck((s) => s.addSlide);
  const requestAsk = useDeck((s) => s.requestAsk);
  const propertiesOpen = useDeck((s) => s.propertiesOpen) && editable && !empty;
  // The panel squeezes the stage only while the editor is wide enough to keep it readable.
  const body = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    const measure = () => setNarrow(el.clientWidth < PANEL_OVERLAY_BELOW);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [view]);

  if (view === 'grid' && !empty) return <DeckGrid />;
  return (
    <div ref={body} className="relative flex min-h-0 flex-1">
      {railOpen && !empty ? <DeckRail /> : null}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="bg-muted @container relative min-h-0 flex-1">
          {empty ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <p className="text-muted-foreground text-sm">{t('empty')}</p>
              {editable ? (
                <div className="flex items-center gap-2">
                  <Button size="xs" variant="outline" onClick={() => addSlide('title', null)}>
                    {t('addSlide')}
                  </Button>
                  {canAsk ? (
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={() => requestAsk({ slideId: null, elementIds: [] })}
                    >
                      <SparkleIcon weight="fill" aria-hidden />
                      {t('askKortix')}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : (
            <>
              <DeckStage title={title} />
              <DeckBottomBar canAsk={canAsk} />
            </>
          )}
          <DeckAskComposer />
          <DeckAnnouncer />
        </div>
        {notesOpen && !empty ? <DeckNotes /> : null}
      </div>
      <AnimatePresence>{propertiesOpen ? <DeckProperties key="properties" overlay={narrow} /> : null}</AnimatePresence>
    </div>
  );
}
