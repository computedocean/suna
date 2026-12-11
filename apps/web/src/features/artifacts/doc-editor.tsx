'use client';

import {
  getArtifact,
  getLinkPreview,
  readArtifactFile,
  type ArtifactDetail,
} from '@kortix/sdk';
import { useArtifactMutations, useArtifactText } from '@kortix/sdk/react';
import { ARTIFACT_DOC_CSS } from '@kortix/shared/artifact-doc';
import { canEmbed, fetchEmbed } from '@kortix/ui/markdown/doc-editor/doc-embed';
import { docExtensions } from '@kortix/ui/markdown/doc-editor/doc-extensions';
import { DocMenus } from '@kortix/ui/markdown/doc-editor/doc-menus';
import { htmlToMarkdown, markdownToHtml } from '@kortix/ui/markdown/doc-editor/markdown';
import { Button } from '@kortix/ui/button';
import { ButtonGroup } from '@kortix/ui/button-group';
import { ConfirmDialog } from '@kortix/ui/confirm-dialog';
import { ErrorState } from '@kortix/ui/error-state';
import { Alert as BannerAlert, AlertTitle as BannerAlertTitle, AlertDescription as BannerAlertDescription, AlertActions as BannerAlertActions, AlertMedia as BannerAlertMedia } from '@kortix/ui/alert';
import Loading from '@kortix/ui/loading';
import { MENU_PANEL_STATIC, menuRow } from '@kortix/ui/menu-recipe';
import { errorToast, infoToast, successToast } from '@kortix/ui/toast';
import { CardsIcon, LinkSimpleIcon, WarningIcon } from '@phosphor-icons/react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { floatingZ, useDialogDepth } from '@kortix/ui/lib/z-stack';

import {
  createDocSaver,
  pendingSave,
  saveOnLeave,
  type DocSaveStatus,
  type DocSaver,
  type Known,
} from './doc-autosave';
import { useUpdatedElsewhere } from './use-updated-elsewhere';
import {
  DocFindBar,
  DocTabMenu,
  DocTabStrip,
  DocToolbar,
  DocViewControls,
  type DocMode,
  type DocZoom,
} from './doc-chrome';
import { DocFind } from './doc-find';
import { DocPageLines } from './doc-page-lines';
import { pasteAsMarkdown } from './doc-paste';
import { cleanTabName, composeDocTabs, docHeadingTitle, parseDocTabs, type DocTabs } from './doc-tabs';
import { fileBase64, isMedia, mediaPath, mediaUrls, tooLarge } from './doc-media';
import { SlashCommand, SlashMenu, type SlashState } from './doc-slash-menu';

import { useTranslations } from '@/i18n/use-translations';

export type { DocSaveStatus };

const isConflict = (err: unknown) =>
  (err as { status?: number }).status === 409 &&
  (err as { code?: string }).code === 'version_conflict';

/** What the editor opened on: the first tab's HTML, every tab, and the file version it came from. */
type Loaded = { html: string; start: Known; doc: DocTabs };

/** The doc page around the text: tabs, zoom, the toolbar and find. */
export type DocPageOptions = {
  /** Raised by the header's title: the first tab opens and the caret goes to its title line. */
  titleFocus?: number;
};

/**
 * Start the editor's undo history over. The editor holds one tab at a time: an undo step from
 * another tab's text would rewrite this one. Only the history plugin starts again (taken out,
 * then put back); every other plugin keeps its state, so an open find keeps its query.
 */
function freshHistory(editor: Editor) {
  const { state, view } = editor;
  const history = state.plugins.filter((p) => (p as unknown as { key: string }).key.startsWith('history$'));
  if (!history.length) return;
  const bare = state.reconfigure({ plugins: state.plugins.filter((p) => !history.includes(p)) });
  view.updateState(bare.reconfigure({ plugins: state.plugins }));
  // A transaction after it: the toolbar and the find count read the new state.
  view.dispatch(view.state.tr.setMeta('addToHistory', false));
}

const ZOOM_KEY = 'kortix:doc-zoom';
/** The doc column's widest line (`.kx-doc` max-width, 46rem): Fit scales it to the pane. */
const DOC_WIDTH_REM = 46;

function readZoom(): DocZoom {
  try {
    const raw = localStorage.getItem(ZOOM_KEY);
    if (raw === 'fit') return 'fit';
    const n = Number(raw);
    return n >= 0.5 && n <= 2 ? n : 1;
  } catch {
    return 1;
  }
}

/** The editing page on top of the doc stylesheet: find matches are marked. */
const DOC_PAGE_CSS = `
.kx-doc-page .kx-doc .ProseMirror:focus{outline:none}
/* The tab menu and the view controls float over the page's top edge: the title starts under them at every width. */
.kx-doc-page>.kx-doc{padding-top:max(calc(var(--s)*16),4rem)}
/* The page reads at the app's text size (14px, as the sidebar and the composer), each heading one step above the next.
   The published page and the exports keep the document scale in ARTIFACT_DOC_CSS. */
.kx-doc-page>.kx-doc{font-size:var(--text-sm,.875rem)}
.kx-doc-page .kx-doc h1{font-size:var(--text-xl,1.25rem)}
.kx-doc-page .kx-doc :where(.ProseMirror,main)>h1:first-child{font-size:var(--text-2xl,1.5rem)}
.kx-doc-page .kx-doc h2{font-size:var(--text-lg,1.125rem)}
.kx-doc-page .kx-doc h3{font-size:var(--text-base,1rem)}
.kx-doc-page .kx-doc :where(h4,h5,h6){font-size:var(--text-sm,.875rem)}
.kx-doc .kx-find{background:color-mix(in oklab,var(--kortix-yellow) 30%,transparent);border-radius:2px}
.kx-doc .kx-find-current{background:color-mix(in oklab,var(--kortix-orange) 45%,transparent)}
`;

/**
 * A doc artifact, edited in place: its Markdown file in Files, shown with the
 * same stylesheet the published page uses. Markdown shortcuts (`# `, `- `,
 * `1. `, `[ ] `, `> `, ``` ```), a menu on selected text, a `/` block menu,
 * tables, task lists, links, images, and GitHub or Linear links as cards
 * (a pasted one offers the card).
 *
 * Changes save themselves back to the file; each save is a commit of the Files
 * volume (`doc-autosave.ts` has the rules).
 */
export function DocEditor({
  projectId,
  artifact,
  editable,
  onStatus,
  onReload,
  onReady,
  page,
}: {
  projectId: string;
  artifact: ArtifactDetail;
  editable: boolean;
  /** The full doc page (title, tabs, mode, zoom, toolbar, find). Omitted: the text alone. */
  page?: DocPageOptions;
  onStatus: (status: DocSaveStatus) => void;
  /** Open the doc again at its current version (the conflict's Reload). */
  onReload: () => void;
  /** The doc's text is on screen (once per editor): the viewer restores its scroll position. */
  onReady?: () => void;
}) {
  const t = useTranslations('artifacts');
  const { save: saveMutation } = useArtifactMutations(projectId);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const saver = useRef<DocSaver | null>(null);
  // Another writer changed the file under unsaved edits: autosave waits for the person's choice,
  // shown above the doc until they make it (a toast could be closed and take the choice with it).
  const [conflict, setConflict] = useState(false);
  const [confirmReload, setConfirmReload] = useState(false);
  // "Updated elsewhere" after an outside change loads; any edit ends it.
  const updatedElsewhere = useUpdatedElsewhere(artifact.artifact_id);
  const latest = useRef({ save: saveMutation, onStatus, onReload, artifact, onReady, page });
  useLayoutEffect(() => {
    latest.current = { save: saveMutation, onStatus, onReload, artifact, onReady, page };
  });
  // Relative media paths in the Markdown ↔ absolute URLs in the editor (the page URL of this version).
  const [media] = useState(() => mediaUrls(artifact.version.view_url));
  /** Single-file docs serve only themselves: their media must be absolute URLs. */
  const holdsMedia = !artifact.path.endsWith(`/${artifact.entry}`);

  // A save from a closed editor of this doc still on its way: wait for it (undefined), then open on it.
  const [pendingHandoff] = useState(() => pendingSave(artifact.artifact_id));
  const [handoff, setHandoff] = useState<Known | null | undefined>(
    pendingHandoff ? undefined : null,
  );
  useEffect(() => {
    if (!pendingHandoff) return;
    let live = true;
    void pendingHandoff.then((result) => live && setHandoff(result));
    return () => {
      live = false;
    };
  }, [pendingHandoff]);

  // Usually already in the cache (prefetched by the project preloader or a hover).
  // Pinned to the version opened: our own saves move `entry_version` and must not refetch.
  const [opened] = useState(artifact);
  const text = useArtifactText(projectId, handoff === null ? opened : null);
  const start: Known | null =
    handoff ??
    (handoff === null && text.data !== undefined
      ? { version: opened.entry_version, text: text.data }
      : null);
  /** A tab's Markdown as editor HTML. On the page, the first tab always has a title line: an
   *  empty one ("Title") before text that does not open with `# `, and the line under it in a
   *  new doc ("Start typing"). An empty title line saves as nothing. */
  const tabHtml = (markdown: string, index: number) => {
    if (!page || !editable || index !== 0) return media.resolveHtml(markdownToHtml(markdown));
    if (!markdown.trim()) return '<h1></h1><p></p>';
    const html = media.resolveHtml(markdownToHtml(markdown));
    // The first non-blank line, as Markdown reads it: four spaces of indent is code, not a heading.
    const first = markdown.split('\n').find((line) => line.trim()) ?? '';
    return /^ {0,3}#[ \t]/.test(first) ? html : `<h1></h1>${html}`;
  };
  if (loaded === null && start) {
    const doc = parseDocTabs(start.text);
    setLoaded({ html: tabHtml(doc.tabs[0]!.markdown, 0), start, doc });
  }
  // The text did not load: the doc area says so and offers a retry (below), never a spinner forever.
  const textFailed = loaded === null && handoff === null && text.isError;

  /** The title line as last loaded or saved: a save renames the doc only when it changed. */
  const headingSeen = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (loaded && headingSeen.current === undefined) headingSeen.current = docHeadingTitle(loaded.start.text)?.slice(0, 200).trim() ?? null;
  }, [loaded]);

  const markdownOf = (editor: Editor) => htmlToMarkdown(media.restore(editor.getHTML()));

  // The doc's tabs. The editor holds the open one: `docRef` keeps the others, and the open
  // tab's text in it is stale until it is read from the editor (`fileText`).
  const [doc, setDoc] = useState<DocTabs | null>(null);
  const [active, setActive] = useState(0);
  const docRef = useRef<DocTabs | null>(null);
  const activeRef = useRef(0);
  if (loaded && doc === null) setDoc(loaded.doc);
  useLayoutEffect(() => {
    docRef.current = doc;
    activeRef.current = active;
  });
  /** Every tab, the open one read from the editor. */
  const currentDoc = (editor: Editor): DocTabs => {
    const d = docRef.current ?? loaded?.doc ?? { tabs: [{ name: 'Tab 1', markdown: '' }], show: false };
    const i = activeRef.current;
    return { ...d, tabs: d.tabs.map((tab, n) => (n === i ? { ...tab, markdown: markdownOf(editor) } : tab)) };
  };
  /** The whole file: every tab composed (a one-tab doc is its Markdown, as before tabs). */
  const fileText = (editor: Editor) => composeDocTabs(currentDoc(editor));
  const readNow = async (current: ArtifactDetail): Promise<Known> => {
    const [detail, file] = await Promise.all([
      getArtifact(projectId, current.artifact_id),
      readArtifactFile(projectId, current.artifact_id),
    ]);
    return { version: detail.entry_version, text: await file.text() };
  };

  const writeEntry = async (
    current: ArtifactDetail,
    markdown: string,
    base: string | null,
    keepalive = false,
  ) => {
    // On the page, the doc's name is its title line: a save carries it when it changed.
    // The API keeps a name to 200 characters; the heading itself stays whole in the file.
    // Only an edit of the title line renames: a name set on purpose survives body edits.
    const heading = latest.current.page ? (docHeadingTitle(markdown)?.slice(0, 200).trim() ?? null) : null;
    const edited = headingSeen.current !== undefined && heading !== headingSeen.current;
    const title = edited && heading && heading !== latest.current.artifact.title ? heading : null;
    const next = await latest.current.save.mutateAsync({
      artifactId: current.artifact_id,
      ...(base ? { base_version: base } : {}),
      ...(title ? { title } : {}),
      ...(keepalive ? { keepalive } : {}),
      files: { [current.entry]: { content: markdown } },
    });
    headingSeen.current = heading;
    return next.entry_version;
  };

  const showConflict = () => setConflict(true);
  const keepMine = () => {
    setConflict(false);
    saver.current?.keepMine();
  };

  /**
   * Pasted, dropped or picked images and videos: shown at once from a local
   * URL with an "Uploading…" chip, written next to the doc in Files
   * (`media/…`), then pointed at that file. A failed upload removes it.
   */
  const upload = async (editor: Editor, files: File[], pos?: number) => {
    const { save: run, onStatus: report, artifact: current } = latest.current;
    const picked = files.flatMap((file) => {
      const kind = isMedia(file);
      return kind ? [{ file, kind }] : [];
    });
    if (!picked.length) return;
    if (!holdsMedia) return errorToast(t('mediaSingleFile'));
    const placed = picked.flatMap(({ file, kind }) => {
      if (!tooLarge(file)) return [{ file, kind, local: URL.createObjectURL(file) }];
      errorToast(t('mediaTooLarge'));
      return [];
    });
    if (!placed.length) return;
    editor
      .chain()
      .focus()
      .insertContentAt(
        pos ?? editor.state.selection.to,
        placed.map(({ kind, local }) => ({ type: kind, attrs: { src: local, uploading: true } })),
      )
      .run();
    for (const { file, kind, local } of placed) {
      const path = mediaPath(file);
      report('saving');
      let src: string | null = null;
      try {
        await run.mutateAsync({
          artifactId: current.artifact_id,
          files: { [path]: { content_base64: await fileBase64(file) } },
        });
        src = media.absolute(path);
        // Swap to the uploaded file once it has loaded, so the picture does not blink.
        if (kind === 'image') await preload(src);
      } catch {
        // The API client toasts the error; the doc's own text is unaffected.
        report(saver.current?.busy() ? 'unsaved' : 'saved');
      }
      if (!editor.isDestroyed) replaceMedia(editor, local, src);
      URL.revokeObjectURL(local);
    }
  };
  const uploadRef = useRef(upload);
  useEffect(() => {
    uploadRef.current = upload;
  });

  const [slash, setSlash] = useState<SlashState | null>(null);
  const slashKeys = useRef<(event: KeyboardEvent) => boolean>(() => false);
  // eslint-disable-next-line react-hooks/refs -- configure stores this callback; slash-menu events read the ref after render.
  const [slashExtension] = useState(() =>
    SlashCommand.configure({ onChange: setSlash, onKey: (event) => slashKeys.current(event) }),
  );
  /** A GitHub or Linear link just pasted: the offer to show it as a card. */
  const [offer, setOffer] = useState<Offer | null>(null);
  const picker = useRef<HTMLInputElement>(null);

  const editor = useEditor(
    {
      immediatelyRender: false,
      editable,
      extensions: [
        ...docExtensions({
          editable,
          placeholder: (node, pos) => {
            // None in a code block: it would sit on the block's language caption.
            if (node.type.name === 'codeBlock') return '';
            if (page) {
              // The caret's line agrees with DocPageLines: "Title" on the title, "Start typing" on text.
              if (pos === 0 && node.type.name === 'heading' && node.attrs.level === 1) return t('docPage.titlePlaceholder');
              if (node.type.name === 'paragraph') return t('docPage.bodyPlaceholder');
            }
            return node.type.name === 'heading' ? t('placeholderHeading') : t('placeholder');
          },
        }),
        slashExtension,
        DocFind,
        ...(page ? [DocPageLines.configure({ title: t('docPage.titlePlaceholder'), body: t('docPage.bodyPlaceholder') })] : []),
      ],
      content: loaded?.html ?? '',
      editorProps: {
        handlePaste: (view, event) => {
          const ed = editorRef.current;
          if (!editable || !ed) return false;
          const files = Array.from(event.clipboardData?.files ?? []).filter(isMedia);
          if (files.length) {
            void uploadRef.current(ed, files);
            return true;
          }
          const { selection } = view.state;
          // Markdown text (a note, a chat reply, a README) pastes as blocks, not as `## …` text.
          const text = event.clipboardData?.getData('text/plain') ?? '';
          if (!selection.$from.parent.type.spec.code && pasteAsMarkdown(text, event.clipboardData?.getData('text/html') ?? '')) {
            ed.chain().focus().insertContent(markdownToHtml(text)).run();
            return true;
          }
          // A lone link on an empty selection: paste it as a link, then offer the card.
          const href = text.trim();
          if (
            !canEmbed(href) ||
            /\s/.test(href) ||
            !selection.empty ||
            selection.$from.parent.type.spec.code
          )
            return false;
          ed.chain()
            .focus()
            .insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] })
            .run();
          setOffer({ from: selection.from, to: selection.from + href.length, href });
          return true;
        },
        handleDrop: (view, event) => {
          const files = Array.from(event.dataTransfer?.files ?? []).filter(isMedia);
          if (!editable || !files.length) return false;
          event.preventDefault();
          const at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;
          const ed = editorRef.current;
          if (ed) void uploadRef.current(ed, files, at);
          return true;
        },
      },
      onUpdate: ({ editor: updated }) => {
        if (!editable || updated.isDestroyed || !updated.isEditable) return;
        updatedElsewhere.edited();
        saver.current?.edited();
      },
    },
    [loaded, editable],
  );
  const editorRef = useRef<Editor | null>(null);
  useEffect(() => {
    editorRef.current = editor;
    return () => {
      if (editorRef.current === editor) editorRef.current = null;
    };
  }, [editor]);

  // The text is on screen: once per editor.
  useEffect(() => {
    if (editor && loaded) latest.current.onReady?.();
  }, [editor, loaded]);

  // The file moved (an agent wrote it, the artifact says so): an editor with nothing unsaved shows
  // the new text, with a notice whose Undo puts the text back and saves it.
  const fileVersion = artifact.entry_version;
  useEffect(() => {
    const docSaver = saver.current;
    if (!editor || !docSaver) return;
    /** Show a whole file's text, as loaded (no save, a fresh undo history). */
    const show = (text: string) => {
      const next = parseDocTabs(text);
      headingSeen.current = docHeadingTitle(text)?.slice(0, 200).trim() ?? null;
      const i = Math.min(activeRef.current, next.tabs.length - 1);
      docRef.current = next;
      activeRef.current = i;
      setDoc(next);
      setActive(i);
      editor.commands.setContent(tabHtml(next.tabs[i]!.markdown, i), { emitUpdate: false });
      freshHistory(editor);
    };
    let live = true;
    void docSaver.refresh(fileVersion).then((now) => {
      if (!live || !now || editor.isDestroyed) return;
      show(now.text);
      // The file as this editor writes it now: any edit after this changes it.
      const shown = fileText(editor);
      updatedElsewhere.announce({
        text: now.text,
        current: () => !editor.isDestroyed && fileText(editor) === shown,
        restore: () => {
          show(now.previous);
          saver.current?.edited('structural');
        },
      });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileVersion]);

  // One saver per editor; save now on ⌘S, warn before the page goes away with changes not in the file.
  useEffect(() => {
    if (!editor || editor.isDestroyed || !editable || !loaded) return;
    const current = latest.current.artifact;
    const docSaver = createDocSaver(loaded.start, {
      artifactId: current.artifact_id,
      write: (markdown, base, options) => writeEntry(current, markdown, base, options?.keepalive),
      read: () => readNow(current),
      text: () => fileText(editor),
      onStatus: (status) => latest.current.onStatus(status),
      onConflict: showConflict,
      isConflict,
    });
    saver.current = docSaver;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 's' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        docSaver.flush();
      }
    };
    const onLeave = (e: BeforeUnloadEvent) => {
      if (docSaver.busy()) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('beforeunload', onLeave);
    const stopLeave = saveOnLeave(docSaver);
    return () => {
      stopLeave();
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('beforeunload', onLeave);
      setConflict(false);
      docSaver.close();
      if (saver.current === docSaver) saver.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, editable, loaded]);

  // ── The page around the text ──────────────────────────────────────────────
  const isPage = !!page;
  const [mode, setMode] = useState<DocMode>('editing');
  const editing = editable && (!page || mode === 'editing');
  useEffect(() => {
    if (editor && !editor.isDestroyed && editor.isEditable !== editing) editor.setEditable(editing, false);
  }, [editor, editing]);

  const [zoom, setZoomState] = useState<DocZoom>(() => (isPage ? readZoom() : 1));
  const setZoom = (next: DocZoom) => {
    setZoomState(next);
    try {
      localStorage.setItem(ZOOM_KEY, String(next));
    } catch {
      // Storage blocked: the zoom lasts until the page closes.
    }
  };
  const pageRef = useRef<HTMLDivElement>(null);
  const [fitScale, setFitScale] = useState(1);
  useEffect(() => {
    const el = pageRef.current;
    if (!el || !isPage) return;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const measure = () => setFitScale(Math.min(2, Math.max(0.5, el.clientWidth / (DOC_WIDTH_REM * rem))));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [isPage, loaded]);
  const scale = zoom === 'fit' ? fitScale : zoom;

  const [finding, setFinding] = useState(false);
  // Bumped by every ⌘F and every "Find" pick: an open bar takes the keyboard back.
  const [findCall, setFindCall] = useState(0);
  const openFind = () => {
    setFinding(true);
    setFindCall((n) => n + 1);
  };
  // ⌘F / Ctrl+F opens find on the page (the browser's own find cannot see a hidden tab).
  useEffect(() => {
    if (!isPage || !editor) return;
    const onKey = (e: KeyboardEvent) => {
      const focused = document.activeElement;
      const here = !focused || focused === document.body || !!pageRef.current?.contains(focused);
      if (here && e.key.toLowerCase() === 'f' && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        openFind();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isPage, editor]);

  /** Show another set of tabs (and open tab) in the editor. `edited`: the file changes. */
  const commitTabs = useCallback(
    (next: DocTabs, nextActive: number, edited: boolean) => {
      const ed = editorRef.current;
      if (!ed || ed.isDestroyed) return;
      const switching = nextActive !== activeRef.current;
      docRef.current = next;
      activeRef.current = nextActive;
      setDoc(next);
      setActive(nextActive);
      if (switching) {
        ed.chain()
          .setMeta('addToHistory', false)
          .setContent(tabHtml(next.tabs[nextActive]!.markdown, nextActive), { emitUpdate: false })
          .run();
        freshHistory(ed);
        ed.commands.focus('start');
      }
      if (edited && editable) saver.current?.edited();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editable],
  );
  // The header's title was clicked: the title line is the first tab's first line. Renaming is
  // an edit, so Viewing gives way and the caret can write in the title.
  const titleFocus = page?.titleFocus ?? 0;
  const [seenTitleFocus, setSeenTitleFocus] = useState(titleFocus);
  if (titleFocus !== seenTitleFocus) {
    setSeenTitleFocus(titleFocus);
    if (editable) setMode('editing');
  }
  const focusTitle = useEffectEvent(() => {
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed) return;
    if (editable) ed.setEditable(true, false);
    if (activeRef.current !== 0) commitTabs(currentDoc(ed), 0, false);
    ed.chain().focus('start').run();
  });
  useEffect(() => {
    if (titleFocus) focusTitle();
  }, [titleFocus]);
  const pickTab = (i: number) => {
    const ed = editorRef.current;
    if (!ed || i === activeRef.current) return;
    commitTabs(currentDoc(ed), i, false);
  };
  const addTab = (name: string) => {
    const ed = editorRef.current;
    if (!ed) return;
    const now = currentDoc(ed);
    const tabs = [...now.tabs, { name: cleanTabName(name, now.tabs.length), markdown: '' }];
    commitTabs({ ...now, tabs }, tabs.length - 1, true);
  };
  const renameTab = (i: number, name: string) => {
    const ed = editorRef.current;
    if (!ed) return;
    const now = currentDoc(ed);
    const clean = cleanTabName(name, i);
    if (now.tabs[i]?.name === clean) return;
    commitTabs({ ...now, tabs: now.tabs.map((tab, n) => (n === i ? { ...tab, name: clean } : tab)) }, activeRef.current, true);
  };
  const removeTab = (i: number) => {
    const ed = editorRef.current;
    if (!ed) return;
    const before = currentDoc(ed);
    const wasActive = activeRef.current;
    if (before.tabs.length < 2) return;
    const tabs = before.tabs.filter((_, n) => n !== i);
    const nextActive = i < wasActive ? wasActive - 1 : Math.min(wasActive, tabs.length - 1);
    // Removing the open tab shows its neighbour: force the editor to load it.
    if (i === wasActive) activeRef.current = -1;
    commitTabs({ ...before, tabs }, nextActive, true);
    successToast(t('docPage.tabRemoved', { name: before.tabs[i]!.name }), {
      actions: [
        {
          label: t('docPage.undo'),
          onClick: () => {
            const ed2 = editorRef.current;
            if (!ed2) return;
            const now = currentDoc(ed2);
            const restored = [...now.tabs];
            restored.splice(i, 0, before.tabs[i]!);
            activeRef.current = -1;
            commitTabs({ ...now, tabs: restored }, i, true);
          },
        },
      ],
    });
  };
  const showTabs = (show: boolean) => {
    const ed = editorRef.current;
    if (!ed) return;
    commitTabs({ ...currentDoc(ed), show }, activeRef.current, true);
  };

  const tabs = doc?.tabs ?? loaded?.doc.tabs ?? [];
  const tabsOnPage = !!page && !!doc?.show && tabs.length > 0;

  return (
    <div ref={pageRef} className={page ? 'kx-doc-page @container/doc relative flex min-h-full flex-col' : 'kx-doc min-h-full'}>
      <style>{page ? ARTIFACT_DOC_CSS + DOC_PAGE_CSS : ARTIFACT_DOC_CSS}</style>
      {page && editor && loaded ? (
        // Over the page's top margin, pinned while the doc scrolls: tabs on the left, view on the right.
        <div className="sticky top-0 z-10 h-0">
          <div className="pointer-events-none absolute inset-x-0 top-0 flex flex-col gap-2 p-3">
            <div className="flex items-start justify-between gap-2 *:pointer-events-auto">
            <DocTabMenu
              tabs={tabs}
              active={active}
              editable={editing}
              show={!!doc?.show}
              onPick={pickTab}
              onAdd={addTab}
              onRename={renameTab}
              onRemove={removeTab}
              onShow={showTabs}
            />
            <div className="ml-auto shrink-0">
              <DocViewControls
                canEdit={editable}
                mode={mode}
                zoom={zoom}
                fitScale={fitScale}
                onZoom={setZoom}
                onFind={openFind}
              />
            </div>
            </div>
            {finding ? (
              // Its own row under the controls, as wide as the pane allows: never past its edge.
              <div className="flex justify-end">
                <DocFindBar
                  editor={editor}
                  replace={editing}
                  focusKey={findCall}
                  onClose={() => {
                    setFinding(false);
                    // After the bar unmounts: the caret goes back to the text, so ⌘Z undoes a replace.
                    requestAnimationFrame(() => {
                      if (!editor.isDestroyed) editor.view.focus();
                    });
                  }}
                />
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      <div
        className={page ? 'kx-doc w-full flex-1' : 'contents'}
        // The clearance under the floating controls is not zoomed: it stays as tall at 50% as at 100%.
        style={page && scale !== 1 ? { zoom: scale, paddingTop: `calc(max(var(--s) * 16, 4rem) / ${scale})` } : undefined}
      >
      {tabsOnPage ? <DocTabStrip tabs={tabs} active={active} onPick={pickTab} /> : null}
      {textFailed ? (
        <div className="grid min-h-60 place-items-center">
          <ErrorState
            size="sm"
            title={t('docLoadError')}
            action={
              <Button
                variant="outline"
                disabled={text.isFetching}
                onClick={() => void text.refetch()}
              >
                {text.isFetching ? <Loading className="size-4 shrink-0" /> : null}
                {t('retry')}
              </Button>
            }
          />
        </div>
      ) : loaded === null || !editor ? (
        // One quiet spinner while the text loads (usually cached: no wait at all).
        <div className="grid min-h-60 place-items-center">
          <Loading className="size-4" />
        </div>
      ) : (
        <>
          {editing ? <DocMenus editor={editor} blockMenu={false} editable /> : null}
          {editing && slash ? (
            <SlashMenu
              editor={editor}
              state={slash}
              keysRef={slashKeys}
              onPickMedia={() => picker.current?.click()}
            />
          ) : null}
          {editing && offer ? (
            <EmbedOffer
              projectId={projectId}
              editor={editor}
              offer={offer}
              onClose={() => setOffer(null)}
            />
          ) : null}
          {editable && conflict ? (
            // Pinned to the top of the doc while it scrolls: the choice stays in reach.
            <div className="bg-background sticky top-0 z-10 mb-6 pt-2">
              <BannerAlert variant="warning" ><BannerAlertMedia><WarningIcon /></BannerAlertMedia><BannerAlertTitle>{t('conflictTitle')}</BannerAlertTitle><BannerAlertDescription>
                {t('conflict')}
              </BannerAlertDescription><BannerAlertActions>{<ButtonGroup>
                    <Button variant="outline" onClick={keepMine}>
                      {t('conflictKeepMine')}
                    </Button>
                    <Button variant="outline" onClick={() => setConfirmReload(true)}>
                      {t('conflictReload')}
                    </Button>
                  </ButtonGroup>}</BannerAlertActions></BannerAlert>
            </div>
          ) : null}
          <ConfirmDialog
            open={confirmReload && conflict}
            onOpenChange={setConfirmReload}
            title={t('conflictReloadTitle')}
            description={t('conflictReloadHint')}
            confirmLabel={t('conflictReload')}
            confirmVariant="destructive"
            onConfirm={() => {
              setConfirmReload(false);
              latest.current.onReload();
            }}
          />
          <EditorContent editor={editor} />
          <input
            ref={picker}
            type="file"
            accept="image/*,video/*"
            multiple
            hidden
            onChange={(e) => {
              void upload(editor, Array.from(e.target.files ?? []));
              e.target.value = '';
            }}
          />
        </>
      )}
      </div>
      {page && editor && loaded ? (
        <DocToolbar
          editor={editor}
          editing={editing}
          onPickMedia={() => picker.current?.click()}
        />
      ) : null}
    </div>
  );
}

/** Resolves when the image at `src` has loaded or failed (5 s at most). */
function preload(src: string): Promise<void> {
  return new Promise((resolve) => {
    const img = new window.Image();
    const done = () => resolve();
    img.onload = done;
    img.onerror = done;
    window.setTimeout(done, 5_000);
    img.src = src;
  });
}

/** The uploading media at `local`: pointed at its uploaded `src`, or removed (null). */
function replaceMedia(editor: Editor, local: string, src: string | null) {
  let at = -1;
  editor.state.doc.descendants((node, pos) => {
    if (at >= 0) return false;
    if (node.attrs.src === local) at = pos;
  });
  if (at < 0) return;
  const node = editor.state.doc.nodeAt(at)!;
  const tr = src
    ? editor.state.tr.setNodeMarkup(at, undefined, { ...node.attrs, src, uploading: false })
    : editor.state.tr.delete(at, at + node.nodeSize);
  editor.view.dispatch(tr);
}

type Offer = { from: number; to: number; href: string };

/**
 * Under a pasted link: keep it as a link, or show it as a card. ↑ ↓ move
 * between the two, Enter picks, Escape keeps the link; those keys belong to
 * the menu while it is open (the caret stays put). Typing, clicking elsewhere
 * or scrolling keeps the link.
 */
function EmbedOffer({
  projectId,
  editor,
  offer,
  onClose,
}: {
  projectId: string;
  editor: Editor;
  offer: Offer;
  onClose: () => void;
}) {
  const t = useTranslations('artifacts');
  // Portaled to <body>: on the floating scale, so it shows above a dialog the editor sits in.
  const depth = useDialogDepth();
  const [loading, setLoading] = useState(false);
  // 0: Keep as link, 1: Show embed (the default, the reason the menu opened).
  const [active, setActive] = useState(1);
  const activeRef = useRef(1);
  const choose = (i: number) => {
    activeRef.current = i;
    setActive(i);
  };
  const close = useRef(onClose);
  const pick = useRef<(choice: number) => void>(() => {});
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const onTransaction = ({
      transaction,
    }: {
      transaction: { docChanged: boolean; selection: { from: number } };
    }) => {
      if (transaction.docChanged || transaction.selection.from !== offer.to) close.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const own = (run: () => void) => {
        e.preventDefault();
        e.stopPropagation();
        run();
      };
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp')
        own(() => choose(activeRef.current === 0 ? 1 : 0));
      else if (e.key === 'Enter') own(() => pick.current(activeRef.current));
      else if (e.key === 'Escape') own(() => close.current());
    };
    const onScroll = () => close.current();
    editor.on('transaction', onTransaction);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      editor.off('transaction', onTransaction);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [editor, offer]);

  const embed = async () => {
    setLoading(true);
    const meta = await fetchEmbed(offer.href, (url) => getLinkPreview(projectId, url));
    // Closed while the preview loaded (Escape, typing, Keep as link): the link stays a link.
    if (!mounted.current) return;
    if (!meta) {
      infoToast(t('embedUnavailable'));
      close.current();
      return;
    }
    const { doc } = editor.state;
    // The link must still be where it was pasted.
    if (offer.to <= doc.content.size && doc.textBetween(offer.from, offer.to) === offer.href) {
      const $from = doc.resolve(offer.from);
      // A top-level paragraph that holds only the link becomes the card; otherwise the card splits it
      // (a list item must start with a paragraph).
      const alone =
        $from.depth === 1 &&
        $from.parent.type.name === 'paragraph' &&
        $from.parent.textContent.trim() === offer.href;
      const range = alone
        ? { from: $from.before(), to: $from.after() }
        : { from: offer.from, to: offer.to };
      editor.chain().focus().insertContentAt(range, { type: 'linkEmbed', attrs: meta }).run();
    }
    close.current();
  };
  useEffect(() => {
    close.current = onClose;
    pick.current = (choice) => (choice === 0 ? onClose() : void embed());
  });

  let at: { left: number; bottom: number };
  try {
    at = editor.view.coordsAtPos(offer.to);
  } catch {
    return null;
  }
  return createPortal(
    <div
      role="menu"
      aria-label={t('embedOffer')}
      style={{ top: at.bottom + 6, left: at.left, zIndex: floatingZ(depth) }}
      onMouseDown={(e) => e.preventDefault()}
      className={`${MENU_PANEL_STATIC} fixed w-48`}
    >
      <button
        type="button"
        role="menuitem"
        data-highlighted={active === 0 ? '' : undefined}
        onMouseMove={() => choose(0)}
        className={menuRow('sm', 'default')}
        onClick={onClose}
      >
        <LinkSimpleIcon className="text-muted-foreground" /> {t('keepAsLink')}
      </button>
      <button
        type="button"
        role="menuitem"
        data-highlighted={active === 1 ? '' : undefined}
        onMouseMove={() => choose(1)}
        className={menuRow('sm', 'default')}
        disabled={loading}
        aria-busy={loading}
        onClick={() => void embed()}
      >
        {loading ? <Loading className="size-4" /> : <CardsIcon className="text-muted-foreground" />}{' '}
        {t('showEmbed')}
      </button>
    </div>,
    document.body,
  );
}
