'use client';

/**
 * Edit an artboard's page in place, as simply as Claude's Design canvas: click
 * anything in the page to select it, double-click words to retype them, and
 * change the look from one small toolbar above the selection (text style, bold,
 * italic, text colour, fill, alignment; more under "⋯"). A pill at the top says
 * which board is open and that it saved. Everything is written to the board's
 * `.html` file (`html-source.ts`); the page shows it at once.
 */

import { CodeEditor } from '@kortix/ui/files';
import { Button } from '@kortix/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@kortix/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@kortix/ui/dropdown-menu';
import Hint from '@kortix/ui/hint';
import { Popover, PopoverContent, PopoverTrigger } from '@kortix/ui/popover';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CaretDownIcon,
  CodeIcon,
  CopyIcon,
  DotsThreeIcon,
  TextAlignCenterIcon,
  TextAlignLeftIcon,
  TextAlignRightIcon,
  TextBIcon,
  TextItalicIcon,
  TrashIcon,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useTranslations } from '@/i18n/use-translations';

import { bridgeScript, type BridgeIn, type BridgeOut } from './bridge';
import {
  byTid,
  duplicate,
  editable,
  kindOf,
  move,
  moveTo,
  parseSource,
  remove,
  renderForEditing,
  serializeSource,
  setStyle,
  setStyles,
  setText,
  styleOf,
  tidOf,
  type HtmlSource,
} from './html-source';

const SAVE_MS = 700;
const HISTORY = 100;
type Info = Extract<BridgeIn, { type: 'info' }>;

/** The text styles the toolbar offers: a size and a weight, nothing more to learn. */
const TEXT_STYLES = {
  title: { 'font-size': '56px', 'font-weight': '700', 'line-height': '1.1' },
  heading: { 'font-size': '32px', 'font-weight': '700', 'line-height': '1.2' },
  subheading: { 'font-size': '20px', 'font-weight': '600', 'line-height': '1.3' },
  body: { 'font-size': '16px', 'font-weight': '400', 'line-height': '1.5' },
  small: { 'font-size': '13px', 'font-weight': '400', 'line-height': '1.4' },
} as const;
type TextStyle = keyof typeof TEXT_STYLES;

/** A short palette: what people pick from; any other colour stays as the page has it. */
const COLORS = ['#1d1d1b', '#6b6b66', '#ffffff', '#d9483b', '#d97706', '#2f9e44', '#2f6fdf', '#7c4ddb', '#db2777'];
const FILLS = ['', '#ffffff', '#f3f3f1', '#fde68a', '#fecaca', '#bbf7d0', '#bfdbfe', '#ddd6fe', '#1d1d1b'];

/** The text style closest to an element's computed size. */
function styleNameOf(px: number): TextStyle {
  if (px >= 44) return 'title';
  if (px >= 26) return 'heading';
  if (px >= 18) return 'subheading';
  if (px >= 15) return 'body';
  return 'small';
}

export function BoardDesigner({
  file,
  title,
  host,
  fileUrl,
  writeFiles,
  onExit,
  camera,
  finishRef,
}: {
  file: string;
  /** The board's name, for the pill. */
  title: string;
  /** The element inside the board's frame where the editable page goes. */
  host: HTMLElement | null;
  fileUrl: (file: string) => string;
  writeFiles: (files: Record<string, string>) => Promise<void>;
  onExit: () => void;
  /** The canvas camera: the toolbar follows the selection when it moves. */
  camera: { x: number; y: number; z: number };
  /** Set to this editor's Done, so the canvas can close it the same way (a click outside the board). */
  finishRef?: { current: (() => void) | null };
}) {
  const t = useTranslations('artifacts.canvas.design');
  const channel = useMemo(() => `kx-${Math.random().toString(36).slice(2)}`, []);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const src = useRef<HtmlSource | null>(null);
  const [srcdoc, setSrcdoc] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [rev, setRev] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  const [info, setInfo] = useState<Info | null>(null);
  const [status, setStatus] = useState<'saved' | 'saving' | 'unsaved' | 'error'>('saved');
  const [codeOpen, setCodeOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const past = useRef<string[]>([]);
  const future = useRef<string[]>([]);
  const lastPush = useRef<{ key: string; at: number } | null>(null);
  const pendingSelect = useRef<number | null>(null);
  const codeDraft = useRef<string | null>(null);
  const committed = useRef<(() => void) | null>(null);
  /** Ctrl+C in the page: the selected element's source, for Ctrl+V. */
  const copied = useRef<string | null>(null);
  const base = useMemo(() => new URL('.', fileUrl(file)).href, [file, fileUrl]);
  const bridge = useMemo(() => bridgeScript(channel), [channel]);

  const post = useCallback((message: BridgeOut) => {
    frame.current?.contentWindow?.postMessage({ ...message, kx: channel }, '*');
  }, [channel]);

  const draw = useCallback((select: number | null) => {
    if (!src.current) return;
    pendingSelect.current = select;
    setSrcdoc(renderForEditing(src.current, base, bridge));
  }, [base, bridge]);

  // ── Load the file ───────────────────────────────────────────────────────
  useEffect(() => {
    let live = true;
    void fetch(fileUrl(file), { cache: 'no-store' })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((html) => {
        if (!live) return;
        src.current = parseSource(html);
        draw(null);
        setRev((n) => n + 1);
      })
      .catch(() => live && setLoadError(true));
    return () => {
      live = false;
    };
    // Load once per board opened: later versions are this editor's own saves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file]);


  // ── Save ────────────────────────────────────────────────────────────────
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveNow = useCallback(async () => {
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    if (!src.current) return;
    setStatus('saving');
    try {
      await writeFiles({ [file]: serializeSource(src.current) });
      setStatus((s) => (s === 'saving' ? 'saved' : s));
    } catch {
      setStatus('error');
    }
  }, [file, writeFiles]);
  const saveSoon = useCallback(() => {
    setStatus('unsaved');
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void saveNow(), SAVE_MS);
  }, [saveNow]);
  useEffect(() => () => {
    if (saveTimer.current) void saveNow();
  }, [saveNow]);

  /**
   * One edit: remember the source for undo (edits to the same thing within a
   * second are one step), change it, show it (live for style and text, a fresh
   * draw for structure), save soon.
   */
  const edit = useCallback((key: string, change: (s: HtmlSource) => number | null, show: { live?: BridgeOut[]; redraw?: boolean } = {}) => {
    const s = src.current;
    if (!s) return;
    const before = serializeSource(s);
    let next: number | null;
    try {
      next = change(s);
    } catch {
      return;
    }
    const now = Date.now();
    if (!(lastPush.current && lastPush.current.key === key && now - lastPush.current.at < 1000)) {
      past.current.push(before);
      if (past.current.length > HISTORY) past.current.shift();
    }
    lastPush.current = { key, at: now };
    future.current = [];
    if (show.redraw) draw(next);
    else for (const m of show.live ?? []) post(m);
    setSelected(next);
    setRev((n) => n + 1);
    saveSoon();
  }, [draw, post, saveSoon]);

  const restore = useCallback((html: string, keep: number | null) => {
    src.current = parseSource(html);
    draw(keep !== null && byTid(src.current.doc, keep) ? keep : null);
    setRev((n) => n + 1);
    saveSoon();
  }, [draw, saveSoon]);
  const undo = useCallback(() => {
    const prev = past.current.pop();
    if (prev === undefined || !src.current) return;
    future.current.push(serializeSource(src.current));
    lastPush.current = null;
    restore(prev, selected);
  }, [restore, selected]);
  const redo = useCallback(() => {
    const next = future.current.pop();
    if (next === undefined || !src.current) return;
    past.current.push(serializeSource(src.current));
    lastPush.current = null;
    restore(next, selected);
  }, [restore, selected]);

  const select = useCallback((tid: number | null) => {
    setSelected(tid);
    if (tid === null) setInfo(null);
    post({ type: 'select', tid });
  }, [post]);

  const parentOf = (tid: number | null): number | null => {
    const el = tid === null || !src.current ? null : byTid(src.current.doc, tid)?.parentElement;
    return el && src.current && editable(el) ? tidOf(src.current.doc, el) : null;
  };

  // A structural change is always its own undo step: two quick deletes undo one at a time.
  const once = (what: string) => `${what}:${Date.now()}:${Math.random()}`;
  const placed = () => (info && info.tid === selected ? info.computed.position : '') === 'absolute';

  const act = useCallback((what: 'delete' | 'duplicate' | 'up' | 'down') => {
    if (selected === null) return;
    // After a delete nothing is selected: a second Delete never takes the container with it.
    if (what === 'delete') edit(once('delete'), (s) => { remove(s, selected); return null; }, { redraw: true });
    if (what === 'duplicate') {
      // A placed element's copy lands beside it, not exactly on top where nobody sees it.
      const at = placed() && info ? { left: Number.parseFloat(info.computed.left ?? ''), top: Number.parseFloat(info.computed.top ?? '') } : null;
      edit(once('duplicate'), (s) => {
        const copy = duplicate(s, selected);
        const el = byTid(s.doc, copy);
        const own = el ? styleOf(el) : {};
        const left = Number.parseFloat(own.left ?? '');
        const top = Number.parseFloat(own.top ?? '');
        if (Number.isFinite(left) && Number.isFinite(top)) setStyles(s, copy, { left: `${Math.round(left + 16)}px`, top: `${Math.round(top + 16)}px` });
        else if (at && Number.isFinite(at.left) && Number.isFinite(at.top)) setStyles(s, copy, { left: `${Math.round(at.left + 16)}px`, top: `${Math.round(at.top + 16)}px` });
        return copy;
      }, { redraw: true });
    }
    if (what === 'up') edit(once('move'), (s) => move(s, selected, -1), { redraw: true });
    if (what === 'down') edit(once('move'), (s) => move(s, selected, 1), { redraw: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [edit, selected, info]);

  /** Ctrl+V: the copied element goes after the selection (with none, at the end of the page); a placed copy sits 16 px off. */
  const paste = () => {
    const html = copied.current;
    if (!html) return;
    edit(once('paste'), (s) => {
      const scratch = s.doc.createElement('div');
      scratch.innerHTML = html;
      const node = scratch.firstElementChild;
      if (!node) return null;
      const target = selected !== null ? byTid(s.doc, selected) : null;
      if (target && editable(target)) target.after(node);
      else (s.doc.body ?? s.doc.documentElement).appendChild(node);
      const id = tidOf(s.doc, node);
      const own = styleOf(node);
      const left = Number.parseFloat(own.left ?? ''), top = Number.parseFloat(own.top ?? '');
      if (/absolute/.test(own.position ?? '') && Number.isFinite(left) && Number.isFinite(top)) setStyles(s, id, { left: `${Math.round(left + 16)}px`, top: `${Math.round(top + 16)}px` });
      return id;
    }, { redraw: true });
  };

  /** Nudge a placed element with the arrow keys: 1 px, 10 px with Shift. */
  const nudge = (dx: number, dy: number) => {
    if (selected === null || !placed() || !info) return;
    const el = src.current ? byTid(src.current.doc, selected) : null;
    const own = el ? styleOf(el) : {};
    const left = Number.parseFloat(own.left ?? info.computed.left ?? '0') || 0;
    const top = Number.parseFloat(own.top ?? info.computed.top ?? '0') || 0;
    const next = { left: `${Math.round(left + dx)}px`, top: `${Math.round(top + dy)}px`, right: '', bottom: '' };
    edit(`nudge:${selected}`, (s) => setStyles(s, selected, next), {
      live: Object.entries(next).map(([prop, value]) => ({ type: 'style' as const, tid: selected, prop, value })),
    });
  };

  /** Set inline styles on the selection, shown at once in the page. */
  const style = useCallback((key: string, styles: Record<string, string>) => {
    if (selected === null) return;
    edit(`${key}:${selected}`, (s) => setStyles(s, selected, styles), {
      live: Object.entries(styles).map(([prop, value]) => ({ type: 'style', tid: selected, prop, value })),
    });
  }, [edit, selected]);

  // ── Keys and messages ───────────────────────────────────────────────────
  const keyRef = useRef<(key: string, mod: boolean, shift: boolean) => void>(() => {});
  keyRef.current = (key, mod, shift) => {
    const step = shift ? 10 : 1;
    if (key === 'ArrowLeft') return nudge(-step, 0);
    if (key === 'ArrowRight') return nudge(step, 0);
    if (key === 'ArrowUp') return nudge(0, -step);
    if (key === 'ArrowDown') return nudge(0, step);
    if (mod && (key === 'z' || key === 'Z')) return shift ? redo() : undo();
    if (mod && key === 'y') return redo();
    if (mod && key === 'd') return act('duplicate');
    if (mod && key === 'c') { if (selected !== null && src.current) copied.current = byTid(src.current.doc, selected)?.outerHTML ?? null; return; }
    if (mod && key === 'v') return paste();
    if (mod && key === 'b') return toggleBold();
    if (mod && key === 'i') return toggleItalic();
    if (mod && key === 's') return void saveNow();
    if (key === 'Delete' || key === 'Backspace') return act('delete');
    if (key === 'Escape') {
      if (selected === null) return onExit();
      return select(parentOf(selected));
    }
  };
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const m = e.data as (BridgeIn & { kx?: string }) | null;
      if (!m || m.kx !== channel || e.source !== frame.current?.contentWindow) return;
      switch (m.type) {
        case 'ready':
          if (pendingSelect.current !== null) post({ type: 'select', tid: pendingSelect.current });
          return;
        case 'select':
          setSelected(m.tid);
          if (m.tid === null) setInfo(null);
          return;
        case 'info':
          setInfo(m);
          return;
        case 'text':
          edit(`text:${m.tid}`, (s) => setText(s, m.tid, m.html));
          return;
        case 'key':
          keyRef.current(m.key, m.mod, m.shift);
          return;
        case 'move':
          edit(once('drag'), (s) => moveTo(s, m.tid, m.parent, m.before), { redraw: true });
          return;
        case 'resize':
          edit(once('resize'), (s) => setStyles(s, m.tid, { width: `${m.width}px`, ...(m.height !== null ? { height: `${m.height}px` } : {}) }), { redraw: true });
          return;
        case 'committed':
          committed.current?.();
          return;
        case 'dragging':
          setDragging(m.on);
          return;
        case 'place':
          edit(once('drag'), (s) => setStyles(s, m.tid, { left: `${m.left}px`, top: `${m.top}px`, right: '', bottom: '' }), { redraw: true });
          return;
        default:
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [channel, edit, post]);

  // The same keys while focus is on the toolbar (not a field or the code editor).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (codeOpen || (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)))) return;
      const mod = e.metaKey || e.ctrlKey;
      if (['Escape', 'Delete', 'Backspace'].includes(e.key) || (mod && ['z', 'Z', 'y', 'd', 's', 'b', 'i', 'c', 'v'].includes(e.key))) {
        e.preventDefault();
        e.stopPropagation();
        keyRef.current(e.key, mod, e.shiftKey);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [codeOpen]);

  // ── What the toolbar shows ──────────────────────────────────────────────
  void rev;
  const doc = src.current?.doc ?? null;
  const el = doc && selected !== null ? byTid(doc, selected) : null;
  const inline = el ? styleOf(el) : {};
  const computed = info && info.tid === selected ? info.computed : {};
  const px = Number.parseFloat(computed['font-size'] ?? '16') || 16;
  const textStyle = styleNameOf(px);
  const bold = (Number.parseInt(inline['font-weight'] ?? computed['font-weight'] ?? '400', 10) || 400) >= 600;
  const italic = (inline['font-style'] ?? computed['font-style'] ?? '') === 'italic';
  const textColor = inline.color ?? computed.color ?? '';
  const computedFill = computed['background-color'] && !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(computed['background-color']) ? computed['background-color'] : '';
  const fill = inline.background ?? inline['background-color'] ?? computedFill;
  const isSvg = el?.tagName.toLowerCase() === 'svg';
  const lineColor = inline.stroke ?? computed.stroke ?? '';
  const align = inline['text-align'] ?? computed['text-align'] ?? 'left';
  const hasText = !!el && (kindOf(el) === 'text' || (el.textContent ?? '').trim().length > 0);

  function toggleBold() {
    style('bold', { 'font-weight': bold ? '400' : '700' });
  }
  function toggleItalic() {
    // Off: drop our own italic; when the page's CSS makes it italic (an <em>, a class), say normal.
    style('italic', { 'font-style': italic ? (inline['font-style'] === 'italic' && computed['font-style'] !== 'italic' ? '' : 'normal') : 'italic' });
  }
  function pickFill(c: string) {
    // No fill: drop ours; a fill from the page's CSS is cleared with transparent.
    if (!c) return style('fill', { background: computedFill && !(inline.background ?? inline['background-color']) ? 'transparent' : '', 'background-color': '' });
    style('fill', { background: c, 'background-color': '' });
  }

  // Where the toolbar goes: above the selected element, inside the canvas.
  void camera;
  const place = (() => {
    const f = frame.current;
    if (!f || !info || info.tid !== selected) return null;
    const fr = f.getBoundingClientRect();
    const stage = f.closest('.kx-canvas')?.getBoundingClientRect();
    if (!stage || !f.offsetWidth) return null;
    const scale = fr.width / f.offsetWidth;
    const x = fr.left - stage.left + (info.rect.x + info.rect.w / 2) * scale;
    const top = fr.top - stage.top + info.rect.y * scale;
    const bottom = fr.top - stage.top + (info.rect.y + info.rect.h) * scale;
    const above = top > 64;
    return { left: Math.min(Math.max(x, 200), stage.width - 200), top: above ? top - 10 : bottom + 10, above };
  })();

  /** Done: the words being typed are committed in the page first, then saved, then the editor closes. */
  function finish() {
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      committed.current = null;
      void saveNow();
      onExit();
    };
    committed.current = close;
    post({ type: 'commit' });
    // A page that never answers (it failed to load) still closes.
    setTimeout(close, 400);
  }

  // The canvas closes this editor through Done's path (a click outside the board).
  const finishNow = useRef(finish);
  finishNow.current = finish;
  useEffect(() => {
    if (!finishRef) return;
    const close = () => finishNow.current();
    finishRef.current = close;
    return () => {
      if (finishRef.current === close) finishRef.current = null;
    };
  }, [finishRef]);

  const name = title || file.replace(/\.html$/, '');
  const portal = host && srcdoc !== null
    ? createPortal(
        <iframe
          ref={frame}
          title={t('frameTitle', { file: name })}
          srcDoc={srcdoc}
          data-kx-design={file}
          sandbox="allow-scripts allow-forms allow-modals allow-popups"
          className="absolute inset-0 size-full border-0 bg-white"
          style={{ borderRadius: 'inherit' }}
        />,
        host,
      )
    : null;

  const dark = 'bg-[#1d1d1b] text-white';
  const tool = 'h-8 min-w-8 rounded-md px-1.5 text-white hover:bg-white/10 aria-pressed:bg-white/20 flex items-center justify-center gap-1 text-[13px]';

  return (
    <>
      {portal}

      {/* Which board is open, that it saved, and the way out. */}
      <div
        className={`cv-ui absolute top-3 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full py-1 pr-1 pl-3.5 text-[13px] shadow-lg ${dark}`}
        onPointerDown={(e) => e.stopPropagation()}
        role="status"
        aria-label={t('editing', { name })}
      >
        <span className="max-w-64 truncate">{t('editing', { name })}</span>
        <span className="text-white/55" aria-live="polite">{loadError ? t('loadFailed') : t(`status.${status}`)}</span>
        <button type="button" onClick={finish} className="rounded-full bg-white px-3 py-1 font-medium text-[#1d1d1b] hover:bg-white/90">
          {t('done')}
        </button>
      </div>

      {selected === null && srcdoc !== null && !loadError ? (
        <div className="cv-ui text-muted-foreground pointer-events-none absolute top-14 left-1/2 z-30 -translate-x-1/2 text-[13px]">{t('hint')}</div>
      ) : null}

      {/* The selection's toolbar, as in Claude's canvas. */}
      {el && place && !dragging ? (
        <div
          className={`cv-ui absolute z-30 flex items-center gap-0.5 rounded-xl p-1 shadow-xl ${dark}`}
          style={{ left: place.left, top: place.top, transform: `translate(-50%, ${place.above ? '-100%' : '0'})` }}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          role="toolbar"
          aria-label={t('toolbar')}
        >
          {hasText ? (
            <>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" className={`${tool} px-2.5`} aria-label={t('textStyle')}>
                    <span>{t(`styles.${textStyle}`)}</span>
                    <span className="text-white/55 tabular-nums">{Math.round(px)}</span>
                    <CaretDownIcon aria-hidden className="size-3 text-white/70" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="min-w-44">
                  {(Object.keys(TEXT_STYLES) as TextStyle[]).map((k) => (
                    <DropdownMenuItem key={k} onSelect={() => style('textstyle', { ...TEXT_STYLES[k] })}>
                      <span style={{ fontSize: Math.min(20, Number.parseInt(TEXT_STYLES[k]['font-size'], 10)), fontWeight: Number(TEXT_STYLES[k]['font-weight']) }}>{t(`styles.${k}`)}</span>
                      <span className="text-muted-foreground ml-auto text-xs tabular-nums">{Number.parseInt(TEXT_STYLES[k]['font-size'], 10)}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <Hint label={t('bold')} side="top"><button type="button" className={tool} aria-label={t('bold')} aria-pressed={bold} onClick={toggleBold}><TextBIcon aria-hidden className="size-4" weight="bold" /></button></Hint>
              <Hint label={t('italic')} side="top"><button type="button" className={tool} aria-label={t('italic')} aria-pressed={italic} onClick={toggleItalic}><TextItalicIcon aria-hidden className="size-4" /></button></Hint>
              <Swatches
                label={t('textColor')}
                colors={COLORS}
                current={textColor}
                trigger={<span className="flex size-5 flex-col items-center justify-center rounded border border-white/30 text-[12px] leading-none font-semibold">A<span className="mt-px h-[3px] w-3 rounded-full" style={{ background: textColor || '#fff' }} /></span>}
                onPick={(c) => style('color', { color: c })}
                tool={tool}
                noneLabel={null}
              />
            </>
          ) : null}
          {isSvg ? (
            <Swatches
              label={t('lineColor')}
              colors={COLORS}
              current={lineColor}
              trigger={<span className="flex size-5 items-center justify-center rounded border border-white/30"><span className="h-[3px] w-3.5 rounded-full" style={{ background: lineColor && lineColor !== 'none' ? lineColor : '#fff' }} /></span>}
              onPick={(c) => style('line', { stroke: c, color: c })}
              tool={tool}
              noneLabel={null}
            />
          ) : null}
          <Swatches
            label={t('fill')}
            colors={FILLS}
            current={fill}
            trigger={<span className="size-5 rounded border border-white/40" style={{ backgroundColor: fill || 'transparent', backgroundImage: fill ? undefined : 'linear-gradient(135deg, transparent 45%, #d9483b 45%, #d9483b 55%, transparent 55%)' }} />}
            onPick={pickFill}
            tool={tool}
            noneLabel={t('noFill')}
          />
          {hasText ? (
            <DropdownMenu>
              <Hint label={t('align')} side="top">
                <DropdownMenuTrigger asChild>
                  <button type="button" className={tool} aria-label={t('align')}>
                    {align === 'center' ? <TextAlignCenterIcon aria-hidden className="size-4" /> : align === 'right' || align === 'end' ? <TextAlignRightIcon aria-hidden className="size-4" /> : <TextAlignLeftIcon aria-hidden className="size-4" />}
                    <CaretDownIcon aria-hidden className="size-3 text-white/70" />
                  </button>
                </DropdownMenuTrigger>
              </Hint>
              <DropdownMenuContent align="center" className="min-w-36">
                <DropdownMenuItem onSelect={() => style('align', { 'text-align': 'left' })}><TextAlignLeftIcon aria-hidden />{t('alignLeft')}</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => style('align', { 'text-align': 'center' })}><TextAlignCenterIcon aria-hidden />{t('alignCenter')}</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => style('align', { 'text-align': 'right' })}><TextAlignRightIcon aria-hidden />{t('alignRight')}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          <span aria-hidden className="mx-0.5 h-5 w-px bg-white/20" />
          <DropdownMenu>
            <Hint label={t('more')} side="top">
              <DropdownMenuTrigger asChild>
                <button type="button" className={tool} aria-label={t('more')}><DotsThreeIcon aria-hidden className="size-4" weight="bold" /></button>
              </DropdownMenuTrigger>
            </Hint>
            <DropdownMenuContent align="end" className="min-w-44">
              <DropdownMenuItem onSelect={() => act('duplicate')}><CopyIcon aria-hidden />{t('duplicate')}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => act('up')}><ArrowUpIcon aria-hidden />{t('moveUp')}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => act('down')}><ArrowDownIcon aria-hidden />{t('moveDown')}</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setCodeOpen(true)}><CodeIcon aria-hidden />{t('editHtml')}</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => act('delete')}><TrashIcon aria-hidden />{t('delete')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ) : null}

      {/* The page's HTML, for people who want it. */}
      <Dialog
        open={codeOpen}
        onOpenChange={(open) => {
          if (!open && codeDraft.current !== null && src.current && codeDraft.current !== serializeSource(src.current)) {
            past.current.push(serializeSource(src.current));
            future.current = [];
            restore(codeDraft.current, null);
            setSelected(null);
          }
          codeDraft.current = null;
          setCodeOpen(open);
        }}
      >
        <DialogContent className="flex h-[80vh] max-w-4xl flex-col gap-3">
          <DialogHeader>
            <DialogTitle>{t('htmlTitle', { name })}</DialogTitle>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-hidden rounded-md border">
            {codeOpen && src.current ? (
              <CodeEditor
                content={serializeSource(src.current)}
                fileName={file}
                language="html"
                showHeader={false}
                showLineNumbers
                className="h-full"
                onChange={(next: string) => { codeDraft.current = next; }}
              />
            ) : null}
          </div>
          <div className="flex justify-end">
            <Button onClick={() => {
              if (codeDraft.current !== null && src.current && codeDraft.current !== serializeSource(src.current)) {
                past.current.push(serializeSource(src.current));
                future.current = [];
                restore(codeDraft.current, null);
                setSelected(null);
              }
              codeDraft.current = null;
              setCodeOpen(false);
            }}>{t('apply')}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** A colour button that opens a row of swatches. */
function Swatches({ label, colors, current, trigger, onPick, tool, noneLabel }: {
  label: string;
  colors: string[];
  current: string;
  trigger: React.ReactNode;
  onPick: (color: string) => void;
  tool: string;
  noneLabel: string | null;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Hint label={label} side="top">
        <PopoverTrigger asChild>
          <button type="button" className={tool} aria-label={label}>{trigger}</button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent side="top" align="center" className="w-auto p-2" onOpenAutoFocus={(e) => e.preventDefault()}>
        <div className="flex items-center gap-1.5" role="group" aria-label={label}>
          {colors.map((c) => (
            <button
              key={c || 'none'}
              type="button"
              aria-label={c || noneLabel || ''}
              title={c || noneLabel || ''}
              aria-pressed={current.toLowerCase() === c.toLowerCase()}
              onClick={() => { onPick(c); setOpen(false); }}
              className="size-6 rounded-full border border-black/15 aria-pressed:ring-2 aria-pressed:ring-[var(--cv-accent,#2f6fdf)] aria-pressed:ring-offset-1"
              style={{ backgroundColor: c || 'transparent', backgroundImage: c ? undefined : 'linear-gradient(135deg, transparent 45%, #d9483b 45%, #d9483b 55%, transparent 55%)' }}
            />
          ))}
          <label className="text-muted-foreground relative ml-1 size-6 cursor-pointer overflow-hidden rounded-full border border-dashed border-black/30" title={label}>
            <input type="color" aria-label={label} className="absolute inset-0 size-full cursor-pointer opacity-0" onChange={(e) => onPick(e.target.value)} />
            <span aria-hidden className="grid size-full place-items-center text-sm">+</span>
          </label>
        </div>
      </PopoverContent>
    </Popover>
  );
}
