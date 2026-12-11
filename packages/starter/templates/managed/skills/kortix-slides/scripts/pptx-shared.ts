/**
 * Constants and types shared by `deck.ts`, `pptx.ts` (Node) and `pptx-page.ts` (the browser
 * bundle). No imports: the page bundle must not pull in Node modules.
 */

// The sandbox image's Chromium comes from this Playwright release (packages/shared runtime-versions.json).
export const PLAYWRIGHT_VERSION = '1.60.0';
// The deck editor's pptxgenjs (apps/web package.json): the same writer as the editor's download.
export const PPTXGENJS_VERSION = '4.0.1';

/** A snapshot `pptx-page.ts` asks for: `kxsnap:<n>` in a measured slide. */
export const SNAP_TOKEN = 'kxsnap:';

export interface Crop {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SnapRequest {
  n: number;
  format: 'png' | 'jpeg';
  /** 2 for element snapshots, 1 for a slide background. */
  scale: number;
  /** The CSS color under a JPEG. */
  base?: string;
  /** Slide px; the slide sits at the page's top left. */
  crop: Crop;
}
