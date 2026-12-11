/**
 * Images and videos a person adds to a deck. Framework-free.
 *
 * An asset is stored in the artifact's folder as `assets/<sha8>-<slug>.<ext>`: the first 8 hex
 * characters of its SHA-256, so the same bytes always get the same path (dedup) and a new file
 * never overwrites another. Each new asset the deck points at goes to the server in a save of its
 * own, before the save of the deck (`createDeckWrite`): a saved deck never points at a file that
 * is not there, and one refused file never takes the others or the deck with it.
 */
import { deleteElements, parseDecls, parseDeck, serializeDeck, type ElementBox } from './deck-model';
import { isScriptUrl, sanitize } from './deck-sanitize';
import { SLIDE_H, SLIDE_W } from './deck-view';

export type AssetKind = 'image' | 'video';

const TYPES: Record<AssetKind, Record<string, string>> = {
  image: {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
  },
  video: { 'video/mp4': 'mp4', 'video/webm': 'webm' },
};

const EXTENSIONS: Record<AssetKind, Record<string, string>> = {
  image: { png: 'png', jpg: 'jpg', jpeg: 'jpg', gif: 'gif', webp: 'webp', svg: 'svg' },
  video: { mp4: 'mp4', webm: 'webm' },
};

/** The `accept` attribute of the file pickers. */
export const ACCEPT: Record<AssetKind, string> = {
  image: '.png,.jpg,.jpeg,.gif,.webp,.svg,image/png,image/jpeg,image/gif,image/webp,image/svg+xml',
  video: '.mp4,.webm,video/mp4,video/webm',
};

export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** The API takes at most 16 MB per file (`MAX_FILE_BYTES` in the artifacts service). */
export const VIDEO_MAX_BYTES = 16 * 1024 * 1024;
const MAX: Record<AssetKind, number> = { image: IMAGE_MAX_BYTES, video: VIDEO_MAX_BYTES };

export type FileCheck = { ok: true; ext: string } | { ok: false; reason: 'empty' | 'type' | 'size' };

/** Whether a picked, dropped or pasted file can be added as `kind`, and its extension. */
export function checkFile(
  file: { name: string; type: string; size: number },
  kind: AssetKind,
): FileCheck {
  const fromName = file.name.split('.').pop()?.toLowerCase() ?? '';
  const ext = (file.type ? TYPES[kind][file.type.toLowerCase()] : undefined) ?? (
    file.type ? undefined : EXTENSIONS[kind][fromName]
  );
  if (!ext) return { ok: false, reason: 'type' };
  if (file.size <= 0) return { ok: false, reason: 'empty' };
  if (file.size > MAX[kind]) return { ok: false, reason: 'size' };
  return { ok: true, ext };
}

/** The first 8 hex characters of the SHA-256 of `bytes`. */
export async function sha8(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return [...digest.slice(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A file name as a path segment: no extension, lower case ASCII, dashes, at most 40 chars. */
export function slugName(name: string): string {
  const base = name.trim().replace(/\.[^./\\]*$/, '');
  const slug = base
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return slug || 'file';
}

export function assetPath(hash: string, name: string, ext: string): string {
  return `assets/${hash}-${slugName(name)}.${ext}`;
}

/** A new image or video fits inside 60% of the slide. */
export const FIT_BOUNDS = { w: Math.round(SLIDE_W * 0.6), h: Math.round(SLIDE_H * 0.6) };

/**
 * The size of a new image: its natural aspect, inside `bounds`, never larger than its natural
 * size. No natural size (an SVG without width and height): 800 × 600.
 */
export function fitSize(
  natural: { w: number; h: number },
  bounds: { w: number; h: number } = FIT_BOUNDS,
): { w: number; h: number } {
  if (!(natural.w > 0 && natural.h > 0)) return { w: 800, h: 600 };
  const k = Math.min(1, bounds.w / natural.w, bounds.h / natural.h);
  return { w: Math.round(natural.w * k), h: Math.round(natural.h * k) };
}

/** A box of `size` centered on the slide, or centered on `at` and kept on the slide. */
export function placeBox(size: { w: number; h: number }, at?: { x: number; y: number }): ElementBox {
  const cx = at ? at.x : SLIDE_W / 2;
  const cy = at ? at.y : SLIDE_H / 2;
  const clamp = (v: number, max: number) => Math.max(0, Math.min(Math.round(v), Math.max(0, max)));
  return {
    x: clamp(cx - size.w / 2, SLIDE_W - size.w),
    y: clamp(cy - size.h / 2, SLIDE_H - size.h),
    w: size.w,
    h: size.h,
    rotate: 0,
  };
}

const SVG_BLOCKED =
  'script, foreignObject, iframe, object, embed, audio, video, handler, listener, style, meta, link';
/** Elements that may point at another resource: only a `#fragment` of this SVG. */
const SVG_LOCAL_REF = new Set(['use', 'image', 'feimage']);
/** `<image>` and `<feImage>` may also hold a raster picture inline. */
const SVG_DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/=\s]*$/i;
const allowedRef = (tag: string, value: string) =>
  value.trim().startsWith('#') || ((tag === 'image' || tag === 'feimage') && SVG_DATA_IMAGE.test(value.trim()));

/**
 * An uploaded SVG without anything that runs or loads: no `<script>`, no `<foreignObject>` (HTML
 * inside an SVG), no `<style>`, `<meta>` or `<link>`, no `on*` attribute, no script URL, no
 * animation that rewrites an href, and `<use>`, `<image>` and `<feImage>` only point inside the
 * file (`<image>` and `<feImage>` may also hold a base64 PNG, JPEG, GIF or WebP). The deck's shared `sanitize` runs too. Null when the text is not an SVG document.
 */
export function sanitizeSvg(text: string): string | null {
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  } catch {
    return null;
  }
  const root = doc.documentElement;
  if (!root || root.localName !== 'svg' || doc.getElementsByTagName('parsererror').length) return null;
  sanitize(root);
  for (const el of [...root.querySelectorAll(SVG_BLOCKED)]) el.remove();
  for (const el of [root, ...root.querySelectorAll('*')]) {
    const tag = el.localName.toLowerCase();
    if ((tag === 'set' || tag === 'animate') && /href$/i.test(el.getAttribute('attributeName') ?? '')) {
      el.remove();
      continue;
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const isRef = /(^|:)href$|^src$/.test(name);
      if (
        name.startsWith('on') ||
        (isRef && isScriptUrl(attr.value)) ||
        (isRef && SVG_LOCAL_REF.has(tag) && !allowedRef(tag, attr.value))
      )
        el.removeAttribute(attr.name);
    }
  }
  return new XMLSerializer().serializeToString(root);
}

/** Bytes as base64 (the API's `content_base64`), in chunks so large files do not overflow the stack. */
export function toBase64(bytes: Uint8Array): string {
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK)
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(bin);
}

/** The paths of `paths` that `html` points at (in `src`, `poster`, `data-src` or `url()`). */
export function referencedAssets(html: string, paths: Iterable<string>): string[] {
  return [...paths].filter((p) => html.includes(`"${p}"`) || html.includes(`(${p})`));
}

/** The attributes of a deck element that hold an asset path. */
const ASSET_ATTRS = ['src', 'poster', 'data-src'] as const;

/**
 * The `data-el` ids of the elements under `root` that point at any of `paths`: for each
 * reference, the innermost element holding it (an image frame, not the group around it).
 */
export function elementsUsing(root: Document | Element, paths: readonly string[]): string[] {
  if (!paths.length) return [];
  const ids = new Set<string>();
  for (const el of root.querySelectorAll('[src],[poster],[data-src]')) {
    if (!ASSET_ATTRS.some((a) => paths.includes(el.getAttribute(a)?.trim() ?? ''))) continue;
    const id = el.closest('[data-el]')?.getAttribute('data-el');
    if (id) ids.add(id);
  }
  return [...ids];
}

/** The deck without the elements that point at `paths`. */
export function stripAssets(html: string, paths: readonly string[]): string {
  if (!referencedAssets(html, paths).length) return html;
  const deck = parseDeck(html);
  // A background image (a slide's, from the properties panel) loses only that declaration.
  for (const el of deck.doc.querySelectorAll('[style*="url("]')) {
    const decls = parseDecls(el.getAttribute('style') ?? '');
    const bg = decls.get('background-image') ?? '';
    if (!paths.some((p) => bg.includes(`(${p})`) || bg.includes(`"${p}"`))) continue;
    decls.delete('background-image');
    if (decls.size) el.setAttribute('style', [...decls].map(([k, v]) => `${k}:${v}`).join(';'));
    else el.removeAttribute('style');
  }
  // As a delete does: the element and its indent go, so the deck reads as before the insert.
  const ids = elementsUsing(deck.doc, paths);
  return ids.length ? deleteElements(deck, ids).html : serializeDeck(deck);
}

/** The codes with which the server refuses the file itself; a retry cannot fix them. */
const REFUSAL_CODES = new Set([
  'file_too_large',
  'publish_too_large',
  'storage_limit_exceeded',
  'invalid_file',
  'invalid_path',
  'unsupported_type',
]);

/**
 * A refusal of an asset save that the file caused: too large, Files full, a bad file. Each asset
 * goes in a save of its own, so the deck's HTML cannot have caused it. A conflict, a server or
 * network error, or a status without one of these codes is not the file's fault.
 */
export function isAssetRefusal(err: unknown): boolean {
  const e = err as { status?: number; code?: string } | null;
  if (!e || typeof e !== 'object') return false;
  if (e.status === 415 || e.status === 507) return true;
  return typeof e.code === 'string' && REFUSAL_CODES.has(e.code);
}

export interface AssetUploads {
  /**
   * Queue an asset for the next save. False when the artifact has that path already, or it is
   * queued (dedup). A path refused before is queued again.
   */
  add(path: string, bytes: Uint8Array): boolean;
  /** The path is in the artifact or on its way there. */
  has(path: string): boolean;
  /** The saved or queued path of the bytes with this content hash, or null. */
  pathForHash(hash: string): string | null;
  /** The queued assets `html` points at. */
  pendingIn(html: string): string[];
  /** The refused assets `html` still points at (an undo brought their element back). */
  failedIn(html: string): string[];
  /** A queued asset as a save file, encoded once. */
  file(path: string): { content_base64: string } | null;
  /** These assets were saved. */
  done(paths: string[]): void;
  /** These assets were refused: they leave the queue and are remembered as refused. */
  fail(paths: string[]): void;
  /** The paths waiting for a save. */
  pending(): string[];
}

const hashOf = (path: string) => /^assets\/([0-9a-f]+)-/.exec(path)?.[1] ?? null;

/** One editor's asset queue. `existing`: the paths the artifact has already. */
export function createAssetUploads(existing: Iterable<string> = []): AssetUploads {
  const saved = new Set(existing);
  const queue = new Map<string, { bytes: Uint8Array; file?: { content_base64: string } }>();
  const failed = new Set<string>();
  return {
    add(path, bytes) {
      if (saved.has(path) || queue.has(path)) return false;
      failed.delete(path);
      queue.set(path, { bytes });
      return true;
    },
    has: (path) => saved.has(path) || queue.has(path),
    pathForHash(hash) {
      for (const path of [...queue.keys(), ...saved]) if (hashOf(path) === hash) return path;
      return null;
    },
    pendingIn: (html) => referencedAssets(html, queue.keys()),
    failedIn: (html) => referencedAssets(html, failed),
    file(path) {
      const entry = queue.get(path);
      if (!entry) return null;
      entry.file ??= { content_base64: toBase64(entry.bytes) };
      return entry.file;
    },
    done(paths) {
      for (const p of paths) {
        queue.delete(p);
        saved.add(p);
      }
    },
    fail(paths) {
      for (const p of paths) {
        queue.delete(p);
        failed.add(p);
      }
    },
    pending: () => [...queue.keys()],
  };
}

export type SaveFile = { content: string } | { content_base64: string };

export interface DeckWriteDeps {
  uploads: AssetUploads;
  /** The deck's entry file (`index.html`). */
  entry: string;
  /** One save; resolves to the entry's new version. `base` only with the entry. */
  save(
    files: Record<string, SaveFile>,
    base: string | undefined,
    options?: { keepalive?: boolean },
  ): Promise<string | null>;
  /**
   * The server refused these assets: the editor removes the elements that point at them.
   * `fresh`: refused in this save (say so once); false when an undo brought an element back.
   */
  onRefused(paths: string[], fresh: boolean): void;
}

/**
 * The deck editor's save: each new asset the deck points at in a save of its own (at most
 * 16 MB each, under the 32 MB publish limit), then the deck. A refused asset leaves the deck
 * (and its element the editor) and the deck saves without it; the result then names the text
 * saved. Any other error throws, and the deck waits: it is never saved pointing at a file the
 * server does not have.
 */
export function createDeckWrite(deps: DeckWriteDeps) {
  return async (
    html: string,
    base: string | null,
    options?: { keepalive?: boolean },
  ): Promise<string | null | { version: string | null; text: string }> => {
    const { uploads } = deps;
    const known = uploads.failedIn(html);
    const fresh: string[] = [];
    for (const path of uploads.pendingIn(html)) {
      const file = uploads.file(path);
      if (!file) continue;
      try {
        await deps.save({ [path]: file }, undefined, options);
        uploads.done([path]);
      } catch (err) {
        if (!isAssetRefusal(err)) throw err;
        uploads.fail([path]);
        fresh.push(path);
      }
    }
    if (fresh.length) deps.onRefused(fresh, true);
    if (known.length) deps.onRefused(known, false);
    const clean = stripAssets(html, [...fresh, ...known]);
    const version = await deps.save({ [deps.entry]: { content: clean } }, base ?? undefined, options);
    // The saver learns what was saved: without the refused element, so an undo that brings it
    // back is a change, saved (and the element removed) again.
    return clean === html ? version : { version, text: clean };
  };
}
