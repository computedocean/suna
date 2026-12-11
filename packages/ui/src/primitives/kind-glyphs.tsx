import type { ArtifactKind } from '@kortix/sdk';

import { cn } from '../lib/utils';

/** What the library lists: the artifact kinds and the App. */
export type LibraryKind = ArtifactKind | 'app';

const ARTIFACT_KINDS: readonly ArtifactKind[] = ['slides', 'sheet', 'doc', 'pdf', 'page', 'canvas'];

/**
 * The artifact's kind. A current server sends `kind` (set on publish, else derived); an older
 * one omits it, so the same derivation runs here: a doc is a Doc, a `.pdf` entry is a PDF, any
 * other page is a Page.
 */
export function artifactKindOf(artifact: { kind?: ArtifactKind | null; type: string; entry?: string | null }): ArtifactKind {
  if (artifact.kind && ARTIFACT_KINDS.includes(artifact.kind)) return artifact.kind;
  if (artifact.type === 'doc') return 'doc';
  if (artifact.type === 'canvas') return 'canvas';
  return artifact.entry?.toLowerCase().endsWith('.pdf') ? 'pdf' : 'page';
}

/**
 * The full-colour glyph of each library kind: a sheet in the kind's Kortix accent with white
 * marks (lines, grid, slide, window), so the kind reads at 16px in menus, rows and cards.
 *
 * Drawn on a 16-unit canvas: the sheet is 11 × 14 at (2.5, 1), corner radius 2, with a 4-unit
 * fold at the top right in white at 40%. The marks sit in x 4.75–11.25, y 7–12.5, with gaps of
 * at least 1 unit. The marks are white, not cut out, so they stay clear on a dark page. The App
 * is a 13-unit rounded square (radius 3.5), not a sheet: an App is not a file. A Canvas is the
 * same square with two artboards and a note on it: a canvas is a plane, not a page.
 */
export type KindGlyph = (props: { className?: string }) => React.ReactElement;

/** The sheet every file kind shares, and its folded corner. */
const PAGE = 'M4.5 1H9.5L13.5 5V13A2 2 0 0 1 11.5 15H4.5A2 2 0 0 1 2.5 13V3A2 2 0 0 1 4.5 1Z';
const FOLD = 'M9.5 1L13.5 5H10.5A1 1 0 0 1 9.5 4Z';

/** Each kind's shapes: the body in the kind's accent, the fold in white at 40%, the marks in white. */
const KIND_SHAPES: Record<LibraryKind, { body: string; fold?: string; marks: string }> = {
  doc: { body: PAGE, fold: FOLD, marks: 'M5.625 7H10.375A0.625 0.625 0 0 1 11 7.625V7.625A0.625 0.625 0 0 1 10.375 8.25H5.625A0.625 0.625 0 0 1 5 7.625V7.625A0.625 0.625 0 0 1 5.625 7ZM5.625 9.25H10.375A0.625 0.625 0 0 1 11 9.875V9.875A0.625 0.625 0 0 1 10.375 10.5H5.625A0.625 0.625 0 0 1 5 9.875V9.875A0.625 0.625 0 0 1 5.625 9.25ZM5.625 11.5H8.125A0.625 0.625 0 0 1 8.75 12.125V12.125A0.625 0.625 0 0 1 8.125 12.75H5.625A0.625 0.625 0 0 1 5 12.125V12.125A0.625 0.625 0 0 1 5.625 11.5Z' },
  slides: { body: PAGE, fold: FOLD, marks: 'M5.5 7.75H10.5A0.75 0.75 0 0 1 11.25 8.5V11.25A0.75 0.75 0 0 1 10.5 12H5.5A0.75 0.75 0 0 1 4.75 11.25V8.5A0.75 0.75 0 0 1 5.5 7.75Z' },
  sheet: { body: PAGE, fold: FOLD, marks: 'M5.5 7H7A0.5 0.5 0 0 1 7.5 7.5V8.75A0.5 0.5 0 0 1 7 9.25H5.5A0.5 0.5 0 0 1 5 8.75V7.5A0.5 0.5 0 0 1 5.5 7ZM9 7H10.5A0.5 0.5 0 0 1 11 7.5V8.75A0.5 0.5 0 0 1 10.5 9.25H9A0.5 0.5 0 0 1 8.5 8.75V7.5A0.5 0.5 0 0 1 9 7ZM5.5 10.25H7A0.5 0.5 0 0 1 7.5 10.75V12A0.5 0.5 0 0 1 7 12.5H5.5A0.5 0.5 0 0 1 5 12V10.75A0.5 0.5 0 0 1 5.5 10.25ZM9 10.25H10.5A0.5 0.5 0 0 1 11 10.75V12A0.5 0.5 0 0 1 10.5 12.5H9A0.5 0.5 0 0 1 8.5 12V10.75A0.5 0.5 0 0 1 9 10.25Z' },
  pdf: { body: PAGE, fold: FOLD, marks: 'M5.625 7H10.375A0.625 0.625 0 0 1 11 7.625V7.625A0.625 0.625 0 0 1 10.375 8.25H5.625A0.625 0.625 0 0 1 5 7.625V7.625A0.625 0.625 0 0 1 5.625 7ZM6.25 9.5H9.75A1.5 1.5 0 0 1 11.25 11V11A1.5 1.5 0 0 1 9.75 12.5H6.25A1.5 1.5 0 0 1 4.75 11V11A1.5 1.5 0 0 1 6.25 9.5Z' },
  page: { body: PAGE, fold: FOLD, marks: 'M5.75 7H10.25A0.75 0.75 0 0 1 11 7.75V7.75A0.75 0.75 0 0 1 10.25 8.5H5.75A0.75 0.75 0 0 1 5 7.75V7.75A0.75 0.75 0 0 1 5.75 7ZM5.625 9.5H7.125A0.625 0.625 0 0 1 7.75 10.125V11.875A0.625 0.625 0 0 1 7.125 12.5H5.625A0.625 0.625 0 0 1 5 11.875V10.125A0.625 0.625 0 0 1 5.625 9.5ZM9.375 9.5H10.375A0.625 0.625 0 0 1 11 10.125V10.125A0.625 0.625 0 0 1 10.375 10.75H9.375A0.625 0.625 0 0 1 8.75 10.125V10.125A0.625 0.625 0 0 1 9.375 9.5ZM9.375 11.25H10.375A0.625 0.625 0 0 1 11 11.875V11.875A0.625 0.625 0 0 1 10.375 12.5H9.375A0.625 0.625 0 0 1 8.75 11.875V11.875A0.625 0.625 0 0 1 9.375 11.25Z' },
  canvas: { body: 'M5 1.5H11A3.5 3.5 0 0 1 14.5 5V11A3.5 3.5 0 0 1 11 14.5H5A3.5 3.5 0 0 1 1.5 11V5A3.5 3.5 0 0 1 5 1.5Z', marks: 'M5 4.25H8.5A0.75 0.75 0 0 1 9.25 5V7.75A0.75 0.75 0 0 1 8.5 8.5H5A0.75 0.75 0 0 1 4.25 7.75V5A0.75 0.75 0 0 1 5 4.25ZM8.5 9.5H11A0.75 0.75 0 0 1 11.75 10.25V11A0.75 0.75 0 0 1 11 11.75H8.5A0.75 0.75 0 0 1 7.75 11V10.25A0.75 0.75 0 0 1 8.5 9.5ZM10.5 4.25H11A0.75 0.75 0 0 1 11.75 5V7.75A0.75 0.75 0 0 1 11 8.5H10.5A0.5 0.5 0 0 1 10 8V4.75A0.5 0.5 0 0 1 10.5 4.25ZM4.75 9.5H6A0.5 0.5 0 0 1 6.5 10V11.25A0.5 0.5 0 0 1 6 11.75H5A0.75 0.75 0 0 1 4.25 11V10A0.5 0.5 0 0 1 4.75 9.5Z' },
  app: { body: 'M5 1.5H11A3.5 3.5 0 0 1 14.5 5V11A3.5 3.5 0 0 1 11 14.5H5A3.5 3.5 0 0 1 1.5 11V5A3.5 3.5 0 0 1 5 1.5Z', marks: 'M5 4.25H6.5A0.75 0.75 0 0 1 7.25 5V6.5A0.75 0.75 0 0 1 6.5 7.25H5A0.75 0.75 0 0 1 4.25 6.5V5A0.75 0.75 0 0 1 5 4.25ZM9.5 4.25H11A0.75 0.75 0 0 1 11.75 5V6.5A0.75 0.75 0 0 1 11 7.25H9.5A0.75 0.75 0 0 1 8.75 6.5V5A0.75 0.75 0 0 1 9.5 4.25ZM5 8.75H6.5A0.75 0.75 0 0 1 7.25 9.5V11A0.75 0.75 0 0 1 6.5 11.75H5A0.75 0.75 0 0 1 4.25 11V9.5A0.75 0.75 0 0 1 5 8.75ZM10.25 8.75H10.25A1.5 1.5 0 0 1 11.75 10.25V10.25A1.5 1.5 0 0 1 10.25 11.75H10.25A1.5 1.5 0 0 1 8.75 10.25V10.25A1.5 1.5 0 0 1 10.25 8.75Z' },
};

const COLOR: Record<LibraryKind, string> = {
  doc: 'text-kortix-blue',
  sheet: 'text-kortix-green',
  slides: 'text-kortix-orange',
  page: 'text-kortix-purple',
  pdf: 'text-kortix-red',
  canvas: 'text-kortix-yellow',
  app: 'text-kortix-base',
};

// The marks stay white on the accent in both themes, as on a file icon. audit:allow file-type marks
const MARK = 'fill-white';

const glyph = (kind: LibraryKind): KindGlyph => {
  const { body, fold, marks } = KIND_SHAPES[kind];
  const Glyph: KindGlyph = ({ className }) => (
    <svg
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden
      className={cn('size-4 shrink-0', COLOR[kind], className)}
    >
      <path d={body} />
      {fold ? <path className={MARK} opacity={0.4} d={fold} /> : null}
      <path className={MARK} d={marks} />
    </svg>
  );
  return Glyph;
};

export const KIND_GLYPH: Record<LibraryKind, KindGlyph> = {
  doc: glyph('doc'),
  slides: glyph('slides'),
  sheet: glyph('sheet'),
  pdf: glyph('pdf'),
  page: glyph('page'),
  canvas: glyph('canvas'),
  app: glyph('app'),
};

/**
 * The accent of each kind as a hex, light theme then dark (the `--kortix-*` values in
 * `apps/web/src/app/globals.css`): a favicon is a standalone image and reads no CSS variable.
 */
const FAVICON_HEX: Record<LibraryKind, readonly [string, string]> = {
  doc: ['#1784e9', '#2b91f7'], // audit:allow favicon is a standalone image
  sheet: ['#037225', '#199338'], // audit:allow favicon is a standalone image
  slides: ['#b47508', '#d18b19'], // audit:allow favicon is a standalone image
  page: ['#9b70c5', '#ab80d6'], // audit:allow favicon is a standalone image
  pdf: ['#c21425', '#f14b4c'], // audit:allow favicon is a standalone image
  canvas: ['#9f7f02', '#cca300'], // audit:allow favicon is a standalone image
  app: ['#0099ff', '#0099ff'], // audit:allow favicon is a standalone image
};

/**
 * The kind's glyph as a standalone SVG for a browser tab's icon: the same shapes as `KIND_GLYPH`,
 * in the kind's accent, the dark-theme accent under `prefers-color-scheme: dark`.
 */
export function kindIconSvg(kind: LibraryKind): string {
  const { body, fold, marks } = KIND_SHAPES[kind];
  const [light, dark] = FAVICON_HEX[kind];
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">` +
    `<style>.b{fill:${light}}@media (prefers-color-scheme:dark){.b{fill:${dark}}}</style>` +
    `<path class="b" d="${body}"/>` +
    (fold ? `<path fill="#fff" opacity="0.4" d="${fold}"/>` : '') + // audit:allow file-type marks
    `<path fill="#fff" d="${marks}"/></svg>` // audit:allow file-type marks
  );
}
