/**
 * Relative asset URLs of a deck (`assets/photo.jpg`) made absolute against the artifact's view
 * URL, for the copies the editor draws. The app's CSP (`base-uri 'self'`) reaches a `srcdoc`
 * frame too, so a `<base href>` there is ignored. Framework-free. The saved HTML keeps its
 * relative paths: only the stage and the thumbnails are rewritten.
 */

const KEEP = /^(data:|blob:|#|[a-z][a-z0-9+.-]*:)/i;
const URL_ATTRS = ['src', 'href', 'poster'] as const;

/**
 * Local previews of assets on their way to the server: asset path → object URL. The editor's
 * copies (stage, thumbnails, Present) show the local bytes until the save lands; the deck HTML
 * keeps the relative path. One browser tab; the path holds the content hash, so one path is one
 * file in every deck. `previewPaths` (object URL → path) outlives the preview, so a copy that
 * still shows a revoked object URL reads back as its path, never as `blob:`.
 */
const previews = new Map<string, string>();
const previewPaths = new Map<string, string>();
/** The editor that made each preview: closing one editor revokes only its own. */
const previewOwners = new Map<string, object>();

export function setAssetPreview(path: string, url: string, owner?: object): void {
  previews.set(path, url);
  previewPaths.set(url, path);
  if (owner) previewOwners.set(path, owner);
  else previewOwners.delete(path);
}

/** The local preview of `path`, while it has one. */
export function assetPreview(path: string): string | undefined {
  return previews.get(path);
}

/** Revoke the preview of `path` (the asset was refused, or the server copy is shown now). */
export function dropAssetPreview(path: string): void {
  const url = previews.get(path);
  if (!url) return;
  previews.delete(path);
  previewOwners.delete(path);
  URL.revokeObjectURL(url);
}

/** Revoke the previews `owner` made (its editor closed); other editors keep theirs. */
export function clearAssetPreviews(owner: object): void {
  for (const [path, by] of [...previewOwners]) if (by === owner) dropAssetPreview(path);
}

/** The page, every same-origin frame inside it and every open shadow root: where copies are drawn. */
function drawnRoots(doc: Document, out: (Document | ShadowRoot)[] = []): (Document | ShadowRoot)[] {
  out.push(doc);
  for (const el of doc.querySelectorAll('*')) {
    if (el.shadowRoot) out.push(el.shadowRoot);
    if (el.localName === 'iframe') {
      let inner: Document | null = null;
      try {
        inner = (el as HTMLIFrameElement).contentDocument;
      } catch {
        inner = null;
      }
      if (inner) drawnRoots(inner, out);
    }
  }
  return out;
}

/**
 * The asset at `path` is saved: every drawn copy that shows its preview switches to `serverUrl`
 * (an image once the server copy has loaded, so nothing flashes), then the preview is revoked.
 */
export async function settleAssetPreview(path: string, serverUrl: string, doc: Document = document): Promise<void> {
  const url = previews.get(path);
  if (!url) return;
  if (!/\.(mp4|webm)$/i.test(path)) {
    const img = new Image();
    img.src = serverUrl;
    try {
      await img.decode();
    } catch {
      return; // Not readable yet: keep the preview; the editor revokes it when it closes.
    }
  }
  if (previews.get(path) !== url) return;
  previews.delete(path);
  previewOwners.delete(path);
  for (const root of drawnRoots(doc))
    for (const el of root.querySelectorAll('[src],[poster]'))
      for (const attr of ['src', 'poster'])
        if (el.getAttribute(attr) === url) el.setAttribute(attr, serverUrl);
  URL.revokeObjectURL(url);
}

export function absoluteUrl(value: string, base: string): string {
  const preview = previews.get(value.trim());
  if (preview) return preview;
  if (!base || KEEP.test(value.trim())) return value;
  try {
    return new URL(value, base).href;
  } catch {
    return value;
  }
}

/** Every `url(x)` in CSS text, made absolute against `base`. */
export function absoluteCssUrls(css: string, base: string): string {
  if (!base || !css.includes('url(')) return css;
  return css.replace(
    /url\(\s*(['"]?)([^'")]+)\1\s*\)/g,
    (_, q: string, url: string) => `url(${q}${absoluteUrl(url, base)}${q})`,
  );
}

/** `src`, `href`, `poster`, inline `style` and `<style>` text under `root`, made absolute. */
export function absolutizeTree(root: Document | DocumentFragment | Element, base: string): void {
  if (!base) return;
  const all = [...root.querySelectorAll('*')];
  if (root.nodeType === 1) all.unshift(root as Element);
  for (const el of all) {
    for (const attr of URL_ATTRS) {
      const value = el.getAttribute(attr);
      if (value) {
        const next = absoluteUrl(value, base);
        if (next !== value) el.setAttribute(attr, next);
      }
    }
    const style = el.getAttribute('style');
    if (style?.includes('url(')) el.setAttribute('style', absoluteCssUrls(style, base));
    if (el.localName === 'style' && el.textContent?.includes('url('))
      el.textContent = absoluteCssUrls(el.textContent, base);
  }
}

/**
 * The reverse of `absolutizeTree` for text read back from the stage: every `src`, `href`,
 * `poster` and inline-style `url()` under the deck's own folder becomes relative again.
 */
export function relativizeTree(root: Element, base: string): void {
  if (!base) return;
  let dir: string;
  try {
    dir = new URL('.', base).href;
  } catch {
    return;
  }
  const all = [root, ...root.querySelectorAll('*')];
  for (const el of all) {
    for (const attr of URL_ATTRS) {
      const value = el.getAttribute(attr);
      const local = value ? previewPaths.get(value) : undefined;
      if (local) el.setAttribute(attr, local);
      else if (value?.startsWith(dir) && value.length > dir.length)
        el.setAttribute(attr, value.slice(dir.length));
    }
    const style = el.getAttribute('style');
    if (style?.includes(dir))
      el.setAttribute('style', style.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q: string, url: string) =>
        url.startsWith(dir) ? `url(${q}${url.slice(dir.length)}${q})` : m,
      ));
  }
}
