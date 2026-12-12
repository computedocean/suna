'use client';

/**
 * The canvas itself: an infinite plane of live HTML artboards and notes, with
 * the tools of Claude's Design canvas (select, hand, text, artboard, sticky,
 * pen, shapes, arrow) and its keys. Everything it draws comes from
 * `@kortix/shared/canvas` (the same markup the API serves to readers), and
 * every change is an op from the same module, applied to a new document that
 * the editor saves. Plain DOM: the world is one transformed div, each item a
 * positioned box, arrows and pen one SVG; no canvas library.
 */

import {
  applyOps,
  arrowEnds,
  CANVAS_CSS,
  contentBounds,
  inkSvg,
  itemBox,
  itemsOnPage,
  noteFontPx,
  noteHtml,
  noteKind,
  type AddNote,
  type Box,
  type CanvasDoc,
  type CanvasOp,
  type NoteKind,
} from '@kortix/shared/canvas';
import { useTheme } from 'next-themes';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

import { useTranslations } from '@/i18n/use-translations';

import { CanvasPageBar, CanvasSelectionBar, CanvasToolbar, CanvasZoom, type CanvasTool } from './canvas-chrome';
import { BoardDesigner } from './html/board-designer';

export type FileInput = { content: string } | { content_base64: string };

interface Camera { x: number; y: number; z: number }

type Gesture =
  | { kind: 'pan'; sx: number; sy: number; cam: Camera }
  | { kind: 'move'; sx: number; sy: number; ids: string[]; moved: boolean; dup: boolean }
  | { kind: 'resize'; id: string; handle: string; start: Box; sx: number; sy: number }
  | { kind: 'marquee'; x0: number; y0: number; x1: number; y1: number; add: string[] }
  | { kind: 'draw'; tool: 'rect' | 'oval' | 'diamond' | 'board' | 'section'; x0: number; y0: number; x1: number; y1: number }
  | { kind: 'link'; tool: 'arrow' | 'line'; from: string | null; x0: number; y0: number; x1: number; y1: number }
  | { kind: 'pen'; points: number[] };

const MIN_Z = 0.03;
const MAX_Z = 8;
const HISTORY = 100;
const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
const TEXT_LIKE = new Set<NoteKind>(['sticky', 'text', 'title1', 'rect', 'oval', 'diamond', 'section', 'task']);

const BOARD_STARTER = (title: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title.replace(/[<>&]/g, '')}</title>
<style>
  body { margin: 0; font: 16px/1.5 ui-sans-serif, system-ui, sans-serif; color: #1d1d1b; background: #fff; }
  main { padding: 64px; }
  h1 { font-size: 40px; line-height: 1.15; margin: 0 0 12px; }
  p { color: #6b6b66; margin: 0; }
</style>
</head>
<body>
<main>
  <h1>${title.replace(/[<>&]/g, '')}</h1>
  <p>An artboard is an HTML page. Ask Kortix to design it, or edit its file.</p>
</main>
</body>
</html>
`;

const isTyping = (target: EventTarget | null) => {
  const el = target as HTMLElement | null;
  return !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
};

const normBox = (x0: number, y0: number, x1: number, y1: number): Box => ({ x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) });

export function CanvasStage({
  doc,
  editable,
  onChange,
  writeFiles,
  fileUrl,
  onAsk,
  askInChat,
}: {
  doc: CanvasDoc;
  editable: boolean;
  onChange: (doc: CanvasDoc) => void;
  writeFiles: (files: Record<string, FileInput | string>) => Promise<void>;
  fileUrl: (file: string) => string;
  onAsk?: (text: string) => void;
  askInChat?: (text: string) => void;
}) {
  const t = useTranslations('artifacts.canvas');
  const { resolvedTheme } = useTheme();
  const root = useRef<HTMLDivElement>(null);

  // ── Document, history ───────────────────────────────────────────────────
  const docRef = useRef(doc);
  docRef.current = doc;
  const past = useRef<CanvasDoc[]>([]);
  const future = useRef<CanvasDoc[]>([]);
  const commit = useCallback((next: CanvasDoc) => {
    past.current.push(docRef.current);
    if (past.current.length > HISTORY) past.current.shift();
    future.current = [];
    onChange(next);
  }, [onChange]);
  /** Apply ops as one undoable step; the ids they made, or null when they were refused. */
  const run = useCallback((ops: CanvasOp[]): string[] | null => {
    if (!editable || !ops.length) return null;
    try {
      const done = applyOps(docRef.current, ops);
      if (Object.keys(done.files).length) void writeFiles(done.files);
      commit(done.doc);
      return done.results.flatMap((r) => r.ids);
    } catch {
      return null;
    }
  }, [editable, commit, writeFiles]);
  const undo = () => {
    const prev = past.current.pop();
    if (!prev) return;
    future.current.push(docRef.current);
    onChange(prev);
  };
  const redo = () => {
    const next = future.current.pop();
    if (!next) return;
    past.current.push(docRef.current);
    onChange(next);
  };

  // ── View ────────────────────────────────────────────────────────────────
  const firstPage = (doc.launch?.view === 'canvas' && doc.launch.page) || doc.pages[0]?.id || null;
  const [page, setPage] = useState<string | null>(firstPage);
  const pageId = doc.pages.some((p) => p.id === page) ? page : doc.pages[0]?.id ?? null;
  const [cam, setCam] = useState<Camera>({ x: 0, y: 0, z: 1 });
  const camRef = useRef(cam);
  camRef.current = cam;
  const [tool, setTool] = useState<CanvasTool>('select');
  const [selection, setSelection] = useState<string[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  /** Commits the note being typed in (set by its text box). */
  const commitEditing = useRef<(() => void) | null>(null);
  const [live, setLive] = useState<string | null>(null);
  /** The board whose HTML is open in the design editor. */
  const [designing, setDesigning] = useState<string | null>(null);
  /** Closes the board editor as Done does: the words being typed are committed and saved first. */
  const finishDesign = useRef<(() => void) | null>(null);
  const [designHost, setDesignHost] = useState<HTMLDivElement | null>(null);
  const [preview, setPreview] = useState<CanvasDoc | null>(null);
  const [gestureView, setGestureView] = useState<Gesture | null>(null);
  const gesture = useRef<Gesture | null>(null);
  const space = useRef(false);
  const view = preview ?? doc;

  const toWorld = useCallback((clientX: number, clientY: number) => {
    const rect = root.current!.getBoundingClientRect();
    const c = camRef.current;
    return { x: (clientX - rect.left - c.x) / c.z, y: (clientY - rect.top - c.y) / c.z };
  }, []);

  const fit = useCallback((box?: Box | null, rightInset = 0) => {
    const el = root.current;
    if (!el) return;
    const target = box ?? contentBounds(docRef.current, pageId);
    const W = el.clientWidth - rightInset, H = el.clientHeight;
    if (!target || target.w <= 0) return setCam({ x: W / 2, y: H / 2, z: 1 });
    const pad = 72;
    const z = Math.min(1, Math.max(MIN_Z, Math.min((W - pad * 2) / target.w, (H - pad * 2 - 64) / target.h)));
    setCam({ z, x: (W - target.w * z) / 2 - target.x * z, y: (H - target.h * z) / 2 - target.y * z - 16 });
  }, [pageId]);

  useLayoutEffect(() => {
    fit();
    // Fit once per page opened: later changes keep the view where the person put it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageId]);

  const zoomAt = useCallback((factor: number, sx?: number, sy?: number) => {
    const el = root.current;
    if (!el) return;
    const c = camRef.current;
    const px = sx ?? el.clientWidth / 2, py = sy ?? el.clientHeight / 2;
    const z = Math.min(MAX_Z, Math.max(MIN_Z, c.z * factor));
    setCam({ z, x: px - (px - c.x) * (z / c.z), y: py - (py - c.y) * (z / c.z) });
  }, []);

  // Wheel: pan; with ⌘/Ctrl (and a trackpad pinch): zoom at the pointer.
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (live && (e.target as HTMLElement).closest('.cv-board[data-live]')) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) zoomAt(Math.exp(-e.deltaY * (e.ctrlKey && !e.metaKey ? 0.012 : 0.004)), e.clientX - rect.left, e.clientY - rect.top);
      else setCam((c) => ({ ...c, x: c.x - (e.shiftKey ? e.deltaY : e.deltaX), y: c.y - (e.shiftKey ? 0 : e.deltaY) }));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAt, live]);

  // A board opened for design comes into view.
  useEffect(() => {
    if (!designing) return;
    const box = itemBox(docRef.current, designing);
    if (box) fit({ x: box.x, y: box.y - 28, w: box.w, h: box.h + 28 });
    // Only when a board is opened: later edits keep the view where the person put it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [designing]);

  // Drop selection of items that are gone (an agent removed them, undo).
  useEffect(() => {
    setSelection((sel) => {
      const kept = sel.filter((id) => id in doc.boards || id in doc.notes);
      return kept.length === sel.length ? sel : kept;
    });
    if (editing && !(editing in doc.notes)) setEditing(null);
    if (live && !(live in doc.boards)) setLive(null);
    if (designing && !(designing in doc.boards)) setDesigning(null);
  }, [doc, editing, live, designing]);

  const ids = useMemo(() => itemsOnPage(view, pageId), [view, pageId]);
  const hitId = (target: EventTarget | null): string | null => {
    const el = (target as Element | null)?.closest?.('[data-id]');
    const id = el?.getAttribute('data-id');
    return id && (id in docRef.current.boards || id in docRef.current.notes) ? id : null;
  };

  /** What a section carries is selected with it only by moving it; the selection is what was clicked. */
  const pageField = pageId && pageId !== doc.pages[0]?.id ? { page: pageId } : {};

  const addNote = (item: AddNote, edit = false) => {
    const made = run([{ op: 'add', item: { ...pageField, ...item } }]);
    if (!made) return;
    setSelection(made);
    if (edit) setEditing(made[0]!);
    setTool('select');
  };

  const addBoard = async (box: Box | null, at: { x: number; y: number }) => {
    const n = Object.keys(docRef.current.boards).length + 1;
    const title = t('newBoard', { n });
    const w = box && box.w > 40 ? Math.round(box.w) : 1440;
    const h = box && box.h > 40 ? Math.round(box.h) : 900;
    const pos = box && box.w > 40 ? { x: Math.round(box.x), y: Math.round(box.y) } : { x: Math.round(at.x), y: Math.round(at.y) };
    try {
      const done = applyOps(docRef.current, [{ op: 'add', item: { type: 'board', title, html: BOARD_STARTER(title), w, h, ...pos, ...pageField } }]);
      setTool('select');
      await writeFiles(done.files);
      commit(done.doc);
      setSelection(done.results[0]!.ids);
    } catch {
      // A refused board (too many) adds nothing.
    }
  };

  // ── Pointer ─────────────────────────────────────────────────────────────
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('.cv-ui, textarea')) return;
    const boardLive = (e.target as HTMLElement).closest('.cv-board[data-live]');
    if (boardLive) return;
    // A click on the canvas outside the board being edited closes the editor (and does only that).
    if (designing) {
      e.preventDefault();
      if (finishDesign.current) finishDesign.current();
      else setDesigning(null);
      return;
    }
    // The canvas keeps focus where the editor puts it (a new note's text), not on itself.
    e.preventDefault();
    if (live) setLive(null);
    // A click elsewhere ends typing: the words are saved first.
    if (editing) {
      if (commitEditing.current) commitEditing.current();
      else setEditing(null);
    }
    const p = toWorld(e.clientX, e.clientY);
    // A pointer that is already gone (a lifted pen, a synthetic event) cannot be captured: drag without capture.
    try {
      root.current!.setPointerCapture(e.pointerId);
    } catch {
      /* no capture */
    }
    const handle = (e.target as HTMLElement).closest<HTMLElement>('[data-handle]');
    if (e.button === 1 || tool === 'hand' || space.current || (!editable && !hitId(e.target))) {
      gesture.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, cam: camRef.current };
      return;
    }
    if (handle && editable) {
      const id = handle.dataset.for!;
      const box = itemBox(docRef.current, id);
      if (box) gesture.current = { kind: 'resize', id, handle: handle.dataset.handle!, start: box, sx: p.x, sy: p.y };
      return;
    }
    if (!editable) {
      const id = hitId(e.target);
      setSelection(id ? [id] : []);
      gesture.current = { kind: 'pan', sx: e.clientX, sy: e.clientY, cam: camRef.current };
      return;
    }
    switch (tool) {
      case 'select': {
        const id = hitId(e.target);
        if (!id) {
          gesture.current = { kind: 'marquee', x0: p.x, y0: p.y, x1: p.x, y1: p.y, add: e.shiftKey ? selection : [] };
          if (!e.shiftKey) setSelection([]);
          return;
        }
        let sel = selection;
        if (e.shiftKey) sel = selection.includes(id) ? selection.filter((s) => s !== id) : [...selection, id];
        else if (!selection.includes(id)) sel = [id];
        setSelection(sel);
        gesture.current = { kind: 'move', sx: p.x, sy: p.y, ids: sel.filter((s) => !(docRef.current.boards[s] ?? docRef.current.notes[s])?.locked), moved: false, dup: e.altKey };
        return;
      }
      case 'sticky':
        return addNote({ type: 'sticky', x: Math.round(p.x - 120), y: Math.round(p.y - 120) }, true);
      case 'text':
        return addNote({ type: 'text', x: Math.round(p.x), y: Math.round(p.y - 12), text: '' }, true);
      case 'task':
        return addNote({ type: 'task', x: Math.round(p.x - 140), y: Math.round(p.y - 60), text: '' }, true);
      case 'pen':
        gesture.current = { kind: 'pen', points: [p.x, p.y] };
        return;
      case 'arrow':
      case 'line': {
        const from = hitId(e.target);
        const fromNote = from ? docRef.current.notes[from] : null;
        const joinable = from && !(fromNote && ['arrow', 'line', 'pen'].includes(noteKind(fromNote)));
        gesture.current = { kind: 'link', tool, from: joinable ? from : null, x0: p.x, y0: p.y, x1: p.x, y1: p.y };
        return;
      }
      case 'rect':
      case 'oval':
      case 'diamond':
      case 'board':
      case 'section':
        gesture.current = { kind: 'draw', tool, x0: p.x, y0: p.y, x1: p.x, y1: p.y };
        return;
      default:
        return;
    }
  };

  const frame = useRef<number | null>(null);
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g) return;
    const p = toWorld(e.clientX, e.clientY);
    if (g.kind === 'pan') {
      setCam({ ...g.cam, x: g.cam.x + e.clientX - g.sx, y: g.cam.y + e.clientY - g.sy });
      return;
    }
    if (g.kind === 'pen') {
      const n = g.points.length;
      const dx = p.x - g.points[n - 2]!, dy = p.y - g.points[n - 1]!;
      if (dx * dx + dy * dy * 1 > (2 / camRef.current.z) ** 2) g.points.push(p.x, p.y);
    } else if (g.kind === 'move') {
      const dx = p.x - g.sx, dy = p.y - g.sy;
      if (!g.moved && Math.abs(dx) + Math.abs(dy) < 3 / camRef.current.z) return;
      g.moved = true;
      if (frame.current === null) frame.current = requestAnimationFrame(() => {
        frame.current = null;
        try {
          setPreview(applyOps(docRef.current, [{ op: 'move', ids: g.ids, dx: Math.round(dx), dy: Math.round(dy) }]).doc);
        } catch { /* a locked item: no preview */ }
      });
      return;
    } else if (g.kind === 'resize') {
      if (frame.current === null) frame.current = requestAnimationFrame(() => {
        frame.current = null;
        const box = resized(g.start, g.handle, p.x - g.sx, p.y - g.sy, e.shiftKey);
        const note = docRef.current.notes[g.id];
        const set: Record<string, number> = { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w) };
        if (!note || noteKind(note) !== 'text') set.h = Math.round(box.h);
        try { setPreview(applyOps(docRef.current, [{ op: 'update', id: g.id, set }]).doc); } catch { /* locked */ }
      });
      return;
    } else {
      g.x1 = p.x;
      g.y1 = p.y;
    }
    setGestureView({ ...g } as Gesture);
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    gesture.current = null;
    if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null; }
    setGestureView(null);
    setPreview(null);
    if (!g) return;
    const p = toWorld(e.clientX, e.clientY);
    // Pointer capture names the canvas as the target: read what is under the pointer.
    const under = document.elementFromPoint(e.clientX, e.clientY) ?? e.target;
    switch (g.kind) {
      case 'move': {
        if (!g.moved) return;
        const dx = Math.round(p.x - g.sx), dy = Math.round(p.y - g.sy);
        if (g.dup) return void duplicate(g.ids, dx, dy);
        run([{ op: 'move', ids: g.ids, dx, dy }]);
        return;
      }
      case 'resize': {
        const box = resized(g.start, g.handle, p.x - g.sx, p.y - g.sy, e.shiftKey);
        const note = docRef.current.notes[g.id];
        const set: Record<string, number> = { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w) };
        if (!note || noteKind(note) !== 'text') set.h = Math.round(box.h);
        run([{ op: 'update', id: g.id, set }]);
        return;
      }
      case 'marquee': {
        const box = normBox(g.x0, g.y0, g.x1, g.y1);
        if (box.w < 2 && box.h < 2) return;
        const hits = itemsOnPage(docRef.current, pageId).filter((id) => {
          const b = itemBox(docRef.current, id);
          return b && b.x >= box.x && b.y >= box.y && b.x + b.w <= box.x + box.w && b.y + b.h <= box.y + box.h;
        });
        setSelection([...new Set([...g.add, ...hits])]);
        return;
      }
      case 'draw': {
        const box = normBox(g.x0, g.y0, g.x1, g.y1);
        const dragged = box.w > 8 || box.h > 8;
        if (g.tool === 'board') return void addBoard(dragged ? box : null, { x: g.x0, y: g.y0 });
        if (g.tool === 'section') {
          return addNote({ type: 'section', text: t('newSection'), ...(dragged ? { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.h) } : { x: Math.round(g.x0), y: Math.round(g.y0) }) }, true);
        }
        return addNote({ type: g.tool, ...(dragged ? { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.h) } : { x: Math.round(g.x0 - 100), y: Math.round(g.y0 - 60) }) }, true);
      }
      case 'link': {
        const to = hitId(under);
        const toNote = to ? docRef.current.notes[to] : null;
        const joinTo = to && to !== g.from && !(toNote && ['arrow', 'line', 'pen'].includes(noteKind(toNote))) ? to : null;
        if (!g.from && !joinTo && Math.hypot(g.x1 - g.x0, g.y1 - g.y0) < 8) return;
        const item: AddNote = { type: g.tool, x: 0, y: 0 };
        if (g.from) item.from = g.from;
        if (joinTo) item.to = joinTo;
        if (!g.from || !joinTo) item.points = [Math.round(g.x0), Math.round(g.y0), Math.round(p.x), Math.round(p.y)];
        addNote(item);
        return;
      }
      case 'pen': {
        const pts = g.points;
        if (pts.length < 4) pts.push(pts[0]! + 0.5, pts[1]! + 0.5);
        let x0 = Infinity, y0 = Infinity;
        for (let i = 0; i < pts.length; i += 2) { x0 = Math.min(x0, pts[i]!); y0 = Math.min(y0, pts[i + 1]!); }
        const rel = pts.map((v, i) => Math.round((v - (i % 2 ? y0 : x0)) * 10) / 10);
        const made = run([{ op: 'add', item: { type: 'pen', x: Math.round(x0 * 10) / 10, y: Math.round(y0 * 10) / 10, points: rel, ...pageField } }]);
        // The pen stays on: people draw several strokes.
        if (made) setSelection([]);
        return;
      }
      default:
    }
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('.cv-ui, textarea')) return;
    // The canvas captured the pointer on press, so the event names the canvas: read what is under the pointer.
    const id = hitId(document.elementFromPoint(e.clientX, e.clientY) ?? e.target);
    if (!id) {
      if (editable && tool === 'select') addNote({ type: 'text', ...(() => { const p = toWorld(e.clientX, e.clientY); return { x: Math.round(p.x), y: Math.round(p.y - 12) }; })(), text: '' }, true);
      return;
    }
    if (docRef.current.boards[id]) {
      setSelection([id]);
      // Double-click opens a board's HTML for design, as in Claude's canvas; a viewer interacts with it.
      if (editable) setDesigning(id);
      else setLive(id);
      return;
    }
    const note = docRef.current.notes[id];
    if (editable && note && (TEXT_LIKE.has(noteKind(note)) || noteKind(note) === 'arrow' || noteKind(note) === 'line')) {
      setSelection([id]);
      setEditing(id);
    }
  };

  // ── Clipboard, duplicate ────────────────────────────────────────────────
  const clip = useRef<{ boards: Record<string, unknown>; notes: Record<string, unknown> } | null>(null);
  const duplicate = async (sel: string[], dx = 40, dy = 40) => {
    const d = docRef.current;
    const map = new Map<string, string>();
    const ops: CanvasOp[] = [];
    const files: Record<string, string> = {};
    for (const id of sel) {
      const board = d.boards[id];
      if (board) {
        const html = await fetch(fileUrl(id)).then((r) => (r.ok ? r.text() : BOARD_STARTER(board.title ?? id))).catch(() => BOARD_STARTER(board.title ?? id));
        const { locked: _l, ...rest } = board;
        ops.push({ op: 'add', item: { type: 'board', ...rest, x: board.x + dx, y: board.y + dy, title: board.title ? `${board.title} copy` : undefined, html } });
        continue;
      }
      const note = d.notes[id];
      if (!note) continue;
      const { locked: _l, kind, ...rest } = note;
      const newId = `${id.replace(/-?copy\d*$/, '')}-copy${Math.floor(Math.random() * 1e4)}`;
      map.set(id, newId);
      ops.push({ op: 'add', item: { type: kind ?? 'sticky', id: newId, ...rest, x: note.x + dx, y: note.y + dy } as AddNote });
    }
    // Arrows among the copies join the copies.
    for (const op of ops) {
      if (op.op !== 'add' || op.item.type === 'board') continue;
      const item = op.item as AddNote;
      if (item.from && map.has(item.from)) item.from = map.get(item.from);
      if (item.to && map.has(item.to)) item.to = map.get(item.to);
    }
    try {
      const done = applyOps(d, ops);
      Object.assign(files, done.files);
      if (Object.keys(files).length) await writeFiles(files);
      commit(done.doc);
      setSelection(done.results.flatMap((r) => r.ids));
    } catch { /* nothing duplicated */ }
  };

  // ── Keys ────────────────────────────────────────────────────────────────
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e.target) || !root.current || designing) return;
      // Only while the canvas is what the person works on (not a dialog, not the chat).
      if (document.activeElement && document.activeElement !== document.body && !root.current.contains(document.activeElement)) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      if (e.key === ' ') { space.current = e.type === 'keydown'; return; }
      if (e.type !== 'keydown') return;
      if (e.key === 'Escape') { setLive(null); setEditing(null); setSelection([]); setTool('select'); return; }
      if (mod && key === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
      if (mod && key === 'y') { e.preventDefault(); redo(); return; }
      if (mod && (key === '=' || key === '+')) { e.preventDefault(); zoomAt(1.25); return; }
      if (mod && key === '-') { e.preventDefault(); zoomAt(0.8); return; }
      if ((mod && key === '0') || (e.shiftKey && e.code === 'Digit1')) { e.preventDefault(); fit(); return; }
      if (e.shiftKey && e.code === 'Digit2' && selection.length) { e.preventDefault(); fit(contentBounds(docRef.current, null, selection)); return; }
      if (mod && key === 'a') { e.preventDefault(); setSelection(itemsOnPage(docRef.current, pageId)); return; }
      if (!editable) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && selection.length) {
        e.preventDefault();
        // Locked items stay; the rest goes (one locked item no longer stops the whole delete).
        const d = docRef.current;
        const ids = selection.filter((id) => !(d.boards[id] ?? d.notes[id])?.locked);
        if (ids.length) run([{ op: 'remove', ids }]);
        return;
      }
      if (mod && key === 'd' && selection.length) { e.preventDefault(); void duplicate(selection); return; }
      if (mod && key === 'c' && selection.length) {
        const d = docRef.current;
        clip.current = { boards: Object.fromEntries(selection.filter((id) => d.boards[id]).map((id) => [id, d.boards[id]])), notes: Object.fromEntries(selection.filter((id) => d.notes[id]).map((id) => [id, d.notes[id]])) };
        return;
      }
      if (mod && key === 'v' && clip.current) {
        const ids = [...Object.keys(clip.current.boards), ...Object.keys(clip.current.notes)].filter((id) => id in docRef.current.boards || id in docRef.current.notes);
        if (ids.length) { e.preventDefault(); void duplicate(ids); }
        return;
      }
      if (e.key.startsWith('Arrow') && selection.length) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        run([{ op: 'move', ids: selection, dx: e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0, dy: e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0 }]);
        return;
      }
      if (e.key === 'Enter' && selection.length === 1 && docRef.current.notes[selection[0]!]) { e.preventDefault(); setEditing(selection[0]!); return; }
      if (mod || e.altKey) return;
      const tools: Record<string, CanvasTool> = { v: 'select', h: 'hand', t: 'text', f: 'board', '#': 'board', s: 'sticky', p: 'pen', r: 'rect', o: 'oval', a: 'arrow', l: 'line', k: 'task', g: 'section' };
      const next = tools[e.key] ?? tools[key];
      if (next) { e.preventDefault(); setTool(next); }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
    };
  });

  // ── Paste or drop a picture: it becomes a file of the artifact and an image on the canvas ──
  const addImage = async (file: File, at?: { x: number; y: number }) => {
    if (!editable || !file.type.startsWith('image/')) return;
    const buf = new Uint8Array(await file.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    const ext = (file.type.split('/')[1] ?? 'png').replace('jpeg', 'jpg').replace('svg+xml', 'svg');
    const path = `media/${Date.now().toString(36)}.${ext}`;
    const dims = await new Promise<{ w: number; h: number }>((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
      img.onerror = () => resolve({ w: 320, h: 240 });
      img.src = URL.createObjectURL(file);
    });
    const scale = Math.min(1, 640 / Math.max(dims.w, dims.h));
    await writeFiles({ [path]: { content_base64: btoa(bin) } });
    const el = root.current!;
    const center = at ?? toWorld(el.getBoundingClientRect().left + el.clientWidth / 2, el.getBoundingClientRect().top + el.clientHeight / 2);
    const w = Math.round(dims.w * scale), h = Math.round(dims.h * scale);
    addNote({ type: 'image', src: path, alt: file.name, w, h, x: Math.round(center.x - w / 2), y: Math.round(center.y - h / 2) });
  };
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (isTyping(e.target)) return;
      const image = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
      if (image) { e.preventDefault(); void addImage(image); }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  });

  // ── Draw ────────────────────────────────────────────────────────────────
  const resolveSrc = useCallback((src: string) => (/^(https?:|data:)/.test(src) ? src : fileUrl(src)), [fileUrl]);
  const now = Date.now();
  const inks: { id: string; svg: string; label?: { x: number; y: number; text: string } }[] = [];
  for (const id of ids) {
    const note = view.notes[id];
    if (!note || !['arrow', 'line', 'pen'].includes(noteKind(note))) continue;
    const drawn = inkSvg(view, id);
    if (drawn) inks.push({ id, ...drawn });
  }
  // The board being designed shows its elements' selection, not its own.
  const selBoxes = selection.filter((id) => id !== designing).map((id) => ({ id, box: itemBox(view, id) })).filter((s): s is { id: string; box: Box } => !!s.box);
  const single = selection.length === 1 ? selection[0]! : null;
  const singleNote = single ? view.notes[single] : null;
  const resizable = editable && single && single !== designing && !(view.boards[single] ?? view.notes[single])?.locked && (!!view.boards[single] || (singleNote && !['arrow', 'line', 'pen'].includes(noteKind(singleNote))));
  const z = cam.z;
  const cursor = tool === 'hand' || space.current ? 'grab' : tool === 'select' ? 'default' : 'crosshair';
  const empty = ids.length === 0;

  return (
    <div
      ref={root}
      tabIndex={-1}
      className="kx-canvas relative min-h-0 min-w-0 flex-1 outline-none"
      data-theme={resolvedTheme === 'dark' ? 'dark' : 'light'}
      style={{ cursor }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={onDoubleClick}
      onDragOver={(e) => { if (editable) e.preventDefault(); }}
      onDrop={(e) => {
        const image = [...e.dataTransfer.files].find((f) => f.type.startsWith('image/'));
        if (!image || !editable) return;
        e.preventDefault();
        void addImage(image, toWorld(e.clientX, e.clientY));
      }}
    >
      <style>{CANVAS_CSS}</style>
      <div className="cv-world" style={{ transform: `translate(${cam.x}px, ${cam.y}px) scale(${z})`, ['--cv-label-scale' as string]: Math.min(2.5, 1 / z) }}>
        {ids.map((id) => {
          const board = view.boards[id];
          if (board) {
            return (
              <div
                key={id}
                data-id={id}
                className="cv-item cv-board"
                data-live={live === id || designing === id ? '' : undefined}
                style={{ left: board.x, top: board.y, width: board.w, height: board.h, borderRadius: board.radius ?? 0 }}
              >
                <div className="cv-name" style={{ transform: `scale(${Math.min(2.5, 1 / z)})`, maxWidth: board.w / Math.min(2.5, 1 / z) }}>
                  {board.is_interactive ? <span className="cv-play" /> : null}
                  <b>{board.title ?? id.replace(/\.html$/, '')}</b>
                </div>
                {designing === id ? (
                  <div ref={setDesignHost} className="absolute inset-0" style={{ borderRadius: 'inherit' }} />
                ) : (
                  <BoardFrame src={fileUrl(id)} title={board.title ?? id} />
                )}
                <div className="cv-shield" />
              </div>
            );
          }
          const note = view.notes[id]!;
          const kind = noteKind(note);
          if (kind === 'arrow' || kind === 'line' || kind === 'pen') return null;
          const drawn = noteHtml(view, id, { now, resolveSrc });
          const box = itemBox(view, id);
          if (!drawn || !box) return null;
          const auto = kind === 'text' || kind === 'title1';
          return (
            <div
              key={id}
              data-id={id}
              className={`cv-item ${drawn.className}`}
              style={{
                left: box.x,
                top: box.y,
                ...(auto ? { width: note.w ?? note.maxW ?? 'auto', minWidth: kind === 'text' ? 24 : undefined, minHeight: '1.4em' } : { width: box.w, height: box.h }),
                ...cssOf(drawn.style),
                visibility: editing === id ? 'hidden' : undefined,
              }}
              // The markup is built by @kortix/shared/canvas from escaped text (the API serves the same).
              dangerouslySetInnerHTML={{ __html: drawn.html }}
            />
          );
        })}
        <svg className="cv-ink" width="1" height="1">
          {inks.map((ink) => <g key={ink.id} data-id={ink.id} dangerouslySetInnerHTML={{ __html: ink.svg }} />)}
          {gestureView?.kind === 'link' ? (
            <line x1={linkStart(view, gestureView).x} y1={linkStart(view, gestureView).y} x2={gestureView.x1} y2={gestureView.y1} stroke="var(--cv-accent)" strokeWidth={2 / z} strokeDasharray={`${6 / z} ${4 / z}`} />
          ) : null}
          {gestureView?.kind === 'pen' ? (
            <polyline points={chunk(gestureView.points)} fill="none" stroke="var(--cv-ink)" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" />
          ) : null}
        </svg>
        {inks.filter((i) => i.label).map((ink) => (
          <div key={`${ink.id}-label`} data-id={ink.id} className="cv-label" style={{ left: ink.label!.x, top: ink.label!.y, visibility: editing === ink.id ? 'hidden' : undefined }}>{ink.label!.text}</div>
        ))}
        {gestureView?.kind === 'marquee' || gestureView?.kind === 'draw' ? (
          <div
            className="pointer-events-none absolute"
            style={{
              ...boxStyle(normBox(gestureView.x0, gestureView.y0, gestureView.x1, gestureView.y1)),
              border: `${1 / z}px solid var(--cv-accent)`,
              background: 'color-mix(in oklab, var(--cv-accent) 8%, transparent)',
              borderRadius: gestureView.kind === 'draw' && gestureView.tool === 'oval' ? '50%' : 0,
            }}
          />
        ) : null}
        {selBoxes.map(({ id, box }) => (
          <div key={`sel-${id}`} className="pointer-events-none absolute" style={{ ...boxStyle(box), outline: `${1.5 / z}px solid var(--cv-accent)`, outlineOffset: 2 / z }} />
        ))}
        {resizable && single ? (
          HANDLES.filter((h) => !(singleNote && noteKind(singleNote) === 'text') || h === 'e' || h === 'w').map((h) => {
            const box = itemBox(view, single)!;
            const s = 9 / z;
            const x = h.includes('w') ? box.x : h.includes('e') ? box.x + box.w : box.x + box.w / 2;
            const y = h.includes('n') ? box.y : h.includes('s') ? box.y + box.h : box.y + box.h / 2;
            return (
              <div
                key={h}
                data-handle={h}
                data-for={single}
                className="absolute rounded-[2px] bg-white"
                style={{ left: x - s / 2, top: y - s / 2, width: s, height: s, border: `${1.5 / z}px solid var(--cv-accent)`, cursor: `${h}-resize` }}
              />
            );
          })
        ) : null}
        {editing && view.notes[editing] ? (
          <NoteText
            key={editing}
            doc={view}
            id={editing}
            commitRef={commitEditing}
            onDone={(text) => {
              setEditing(null);
              const note = docRef.current.notes[editing];
              if (!note) return;
              const kind = noteKind(note);
              // An empty new text or task goes away, as in any canvas.
              if (!text.trim() && (kind === 'text' || kind === 'task') && !note.text) return void run([{ op: 'remove', ids: [editing] }]);
              if (text !== (note.text ?? '')) run([{ op: 'update', id: editing, set: { text } }]);
            }}
          />
        ) : null}
      </div>

      {empty ? (
        <div className="text-muted-foreground pointer-events-none absolute inset-0 grid place-items-center text-sm">
          {editable ? t('empty') : t('emptyReadOnly')}
        </div>
      ) : null}

      <CanvasPageBar
        doc={doc}
        page={pageId}
        editable={editable}
        onPage={(id) => { setPage(id); setSelection([]); }}
        onOps={(ops) => { const made = run(ops); const added = ops.find((o) => o.op === 'page.add'); if (made && added) setPage(made[made.length - 1]!); }}
      />
      {/* While a board plays, its clicks are its own: this says so, and is the way out (Escape cannot reach in). */}
      {live && view.boards[live] ? (
        <div
          className="cv-ui absolute top-3 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full bg-[#1d1d1b] py-1 pr-1 pl-3.5 text-[13px] text-white shadow-lg"
          role="status"
        >
          <span className="max-w-64 truncate">{t('playing', { name: view.boards[live]!.title || live.replace(/\.html$/i, '') })}</span>
          <button type="button" onClick={() => setLive(null)} className="rounded-full bg-white px-3 py-1 font-medium text-[#1d1d1b] hover:bg-white/90">
            {t('stopPlaying')}
          </button>
        </div>
      ) : null}
      {designing ? (
        <BoardDesigner
          key={designing}
          file={designing}
          title={doc.boards[designing]?.title ?? ''}
          camera={cam}
          host={designHost}
          fileUrl={fileUrl}
          writeFiles={writeFiles}
          onExit={() => setDesigning(null)}
          finishRef={finishDesign}
        />
      ) : null}
      {selection.length && !gestureView && !preview && !editing && !designing ? (
        <CanvasSelectionBar
          doc={doc}
          selection={selection}
          camera={cam}
          width={root.current?.clientWidth ?? 1200}
          editable={editable}
          onOps={(ops) => run(ops)}
          onDuplicate={() => void duplicate(selection)}
          onInteract={(id) => setLive(id)}
          onDesign={editable ? (id) => setDesigning(id) : undefined}
          openUrl={fileUrl}
          onAsk={onAsk ?? askInChat}
        />
      ) : null}
      <CanvasToolbar tool={tool} editable={editable} onTool={setTool} onAsk={onAsk ?? askInChat} doc={doc} selection={selection} />
      <CanvasZoom zoom={z} onZoom={(f) => zoomAt(f)} onFit={() => fit()} onReset={() => zoomAt(1 / z)} onFitSelection={selection.length ? () => fit(contentBounds(docRef.current, null, selection)) : undefined} />
    </div>
  );
}

/** An artboard's page. Mounted once per file: moving or resizing it never reloads the page. */
function BoardFrame({ src, title }: { src: string; title: string }) {
  return (
    <iframe
      src={src}
      title={title}
      loading="lazy"
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
    />
  );
}

/** The text of a note being edited: a textarea over it, in its own look. */
function NoteText({ doc, id, onDone, commitRef }: { doc: CanvasDoc; id: string; onDone: (text: string) => void; commitRef?: { current: (() => void) | null } }) {
  const note = doc.notes[id]!;
  const kind = noteKind(note);
  const ref = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState(note.text ?? '');
  const done = useRef(false);
  const latestValue = useRef(value);
  latestValue.current = value;
  const finish = () => {
    if (done.current) return;
    done.current = true;
    onDone(latestValue.current);
  };
  // The canvas ends editing on a click elsewhere: it asks for the words through this.
  useEffect(() => {
    if (!commitRef) return;
    commitRef.current = finish;
    return () => {
      if (commitRef.current === finish) commitRef.current = null;
    };
  });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // After the pointer's own focus handling: the new box takes the keys.
    const frame = requestAnimationFrame(() => {
      el.focus({ preventScroll: true });
      el.select();
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  let box = itemBox(doc, id)!;
  if (kind === 'arrow' || kind === 'line') {
    const ends = arrowEnds(doc, note);
    const mid = ends ? { x: (ends[0].x + ends[1].x) / 2, y: (ends[0].y + ends[1].y) / 2 } : { x: box.x, y: box.y };
    box = { x: mid.x - 90, y: mid.y - 14, w: 180, h: 28 };
  }
  const px = noteFontPx(note);
  const padded = kind === 'sticky' ? '16px 18px' : kind === 'task' ? '12px 14px' : kind === 'section' ? '0' : kind === 'rect' || kind === 'oval' || kind === 'diamond' ? '10px' : '0';
  const top = kind === 'section' ? box.y - px * 1.6 : box.y;
  return (
    <textarea
      ref={ref}
      value={value}
      onChange={(e) => {
        setValue(e.target.value);
        if (kind === 'text' || kind === 'title1') {
          e.target.style.height = 'auto';
          e.target.style.height = `${e.target.scrollHeight}px`;
        }
      }}
      onBlur={finish}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) { e.preventDefault(); finish(); }
        if (e.key === 'Enter' && !e.shiftKey && (kind === 'title1' || kind === 'section' || kind === 'arrow' || kind === 'line')) { e.preventDefault(); finish(); }
      }}
      onPointerDown={(e) => e.stopPropagation()}
      className="absolute resize-none border-0 bg-transparent outline-none"
      style={{
        left: box.x,
        top,
        width: kind === 'text' ? Math.max(box.w, 160) : kind === 'title1' ? Math.max(box.w, 400) : box.w,
        height: kind === 'text' || kind === 'title1' || kind === 'section' ? undefined : box.h,
        minHeight: px * 1.45,
        padding: padded,
        font: `${note.bold || kind === 'title1' || kind === 'section' ? 650 : 400} ${px}px/1.45 var(--font-sans, ui-sans-serif, system-ui)`,
        color: kind === 'sticky' ? '#1f1f1d' : 'var(--cv-ink)',
        textAlign: kind === 'rect' || kind === 'oval' || kind === 'diamond' || kind === 'arrow' || kind === 'line' ? 'center' : note.align ?? 'left',
        background: kind === 'arrow' || kind === 'line' ? 'var(--cv-bg)' : 'transparent',
        zIndex: 5,
      }}
    />
  );
}

function resized(start: Box, handle: string, dx: number, dy: number, keepRatio: boolean): Box {
  let { x, y, w, h } = start;
  if (handle.includes('e')) w = Math.max(24, start.w + dx);
  if (handle.includes('s')) h = Math.max(24, start.h + dy);
  if (handle.includes('w')) { w = Math.max(24, start.w - dx); x = start.x + start.w - w; }
  if (handle.includes('n')) { h = Math.max(24, start.h - dy); y = start.y + start.h - h; }
  if (keepRatio && handle.length === 2) {
    const ratio = start.w / Math.max(1, start.h);
    if (w / h > ratio) w = h * ratio; else h = w / ratio;
    if (handle.includes('w')) x = start.x + start.w - w;
    if (handle.includes('n')) y = start.y + start.h - h;
  }
  return { x, y, w, h };
}

function boxStyle(b: Box) {
  return { left: b.x, top: b.y, width: b.w, height: b.h };
}

function chunk(points: number[]): string {
  const out: string[] = [];
  for (let i = 0; i + 1 < points.length; i += 2) out.push(`${points[i]},${points[i + 1]}`);
  return out.join(' ');
}

function linkStart(doc: CanvasDoc, g: { from: string | null; x0: number; y0: number }) {
  if (!g.from) return { x: g.x0, y: g.y0 };
  const b = itemBox(doc, g.from);
  return b ? { x: b.x + b.w / 2, y: b.y + b.h / 2 } : { x: g.x0, y: g.y0 };
}

/** `a:b;c:d` → a React style object. */
function cssOf(style: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of style.split(';')) {
    const i = part.indexOf(':');
    if (i <= 0) continue;
    const prop = part.slice(0, i).trim().replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
    out[prop] = part.slice(i + 1).trim();
  }
  return out;
}
