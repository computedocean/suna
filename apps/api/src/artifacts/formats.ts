// The four artifact types. An artifact is a path in the project's Files volume:
//   doc   a Markdown file (`report.md`, or `index.md` in a folder). Kortix
//         renders it with one stylesheet (`@kortix/shared/artifact-doc`) and
//         people edit it in the app's doc editor
//   html  an HTML page (`page.html`, or `index.html` in a folder with its
//         assets) — a dashboard, a mockup, a tool — served as written
//   file  a real document file (`deck.pptx`, `budget.xlsx`, `data.csv`,
//         `report.pdf`, `memo.docx`), opened with the Files viewer; a PDF or
//         other copy beside it in the folder is offered as a download
//   canvas  a folder with `canvas.json` and HTML artboards beside it: an
//         infinite canvas of live pages, stickies, shapes, arrows, pen and
//         tasks (`@kortix/shared/canvas`), edited in the app's canvas editor
// `format` is the contract agents follow (the kortix-artifacts skill and
// `kortix artifacts types`); `starter` is a complete example.
import { ARTIFACT_DOC_CSS, ARTIFACT_PAGE_CSS } from '@kortix/shared/artifact-doc';
import { BRAND_FONTS_CSS, BRAND_TOKENS_CSS } from '@kortix/shared/brand-css';
import { CANVAS_ENTRY, canvasTitle as readCanvasTitle } from '@kortix/shared/canvas';
import { marked } from 'marked';

export const ARTIFACT_TYPE_KEYS = ['doc', 'html', 'file', 'canvas'] as const;

const MERMAID_CDN = 'https://cdn.jsdelivr.net/npm/mermaid@11.12.0/dist/mermaid.esm.min.mjs';
export type ArtifactType = (typeof ARTIFACT_TYPE_KEYS)[number];

/**
 * What an artifact is, for the gallery tabs. A finer label than `type`:
 *   slides  a .pptx deck, or an html slide deck
 *   sheet   a .xlsx / .xls / .csv / .tsv spreadsheet, or an html table page
 *   pdf     a .pdf
 *   doc     a Markdown doc, or a .docx
 *   page    any other html page
 *   canvas  a canvas
 * A file artifact's kind is its extension's (FILE_KINDS). An html artifact's
 * is stored when the publisher names it; null means "derive" (resolveArtifactKind).
 */
export const ARTIFACT_KIND_KEYS = ['slides', 'sheet', 'doc', 'pdf', 'page', 'canvas'] as const;
export type ArtifactKind = (typeof ARTIFACT_KIND_KEYS)[number];

/**
 * The documents a file artifact can be, by extension, in the order a folder
 * picks its entry: the editable original before a PDF copy of it.
 */
const FILE_KINDS: ReadonlyArray<readonly [ext: string, kind: ArtifactKind]> = [
  ['pptx', 'slides'], ['ppt', 'slides'],
  ['xlsx', 'sheet'], ['xls', 'sheet'], ['csv', 'sheet'], ['tsv', 'sheet'],
  ['docx', 'doc'],
  ['pdf', 'pdf'],
];
export const ARTIFACT_FILE_EXTENSIONS = FILE_KINDS.map(([ext]) => ext);

function extensionOf(name: string): string {
  const base = name.slice(name.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/** The kind of a document file (`deck.pptx` → slides), or null when it is not one. */
export function fileKindOf(name: string): ArtifactKind | null {
  const ext = extensionOf(name);
  return FILE_KINDS.find(([e]) => e === ext)?.[1] ?? null;
}

/** The kind an artifact shows as: a file's by its extension; else the stored kind, else doc for a doc, pdf for a .pdf entry, else page. */
export function resolveArtifactKind(row: { kind: string | null; type: string; entry: string }): ArtifactKind {
  if (row.type === 'file') return fileKindOf(row.entry) ?? 'page';
  if (row.type === 'canvas') return 'canvas';
  if (row.kind && (ARTIFACT_KIND_KEYS as readonly string[]).includes(row.kind)) return row.kind as ArtifactKind;
  if (row.type === 'doc') return 'doc';
  if (/\.pdf$/i.test(row.entry)) return 'pdf';
  return 'page';
}

/**
 * `doc` goes with a doc; a file only with its own extension's kind; every
 * other kind with html.
 */
export function kindFitsType(kind: ArtifactKind, type: string, entry: string): boolean {
  if (type === 'file') return fileKindOf(entry) === kind;
  if (type === 'canvas' || kind === 'canvas') return type === 'canvas' && kind === 'canvas';
  return kind === 'doc' ? type === 'doc' : type === 'html';
}

/** The type of an entry file, or null when it is none of the four. */
export function typeOfEntry(name: string): ArtifactType | null {
  if (name === CANVAS_ENTRY || name.endsWith(`/${CANVAS_ENTRY}`)) return 'canvas';
  if (/\.(md|markdown)$/i.test(name)) return 'doc';
  if (/\.html?$/i.test(name)) return 'html';
  if (fileKindOf(name)) return 'file';
  return null;
}

/**
 * The entry of a new artifact from the paths it holds (relative, `/`-separated).
 * `explicit` names it. Otherwise index.md, then index.html, then canvas.json; otherwise a
 * document at the top of the folder: the first extension in FILE_KINDS order,
 * so `deck.pptx` beside `deck.pdf` is the deck. Two documents of that
 * extension are ambiguous. Null when nothing can be the entry.
 */
export function pickEntry(paths: readonly string[], explicit?: string): { entry: string } | { error: 'not_an_entry' | 'ambiguous_entry' | 'missing_entry' } {
  if (explicit !== undefined) {
    return paths.includes(explicit) && typeOfEntry(explicit) ? { entry: explicit } : { error: 'not_an_entry' };
  }
  for (const index of ['index.md', 'index.html', CANVAS_ENTRY]) if (paths.includes(index)) return { entry: index };
  const top = paths.filter((p) => !p.includes('/') && fileKindOf(p));
  for (const [ext] of FILE_KINDS) {
    const found = top.filter((p) => extensionOf(p) === ext);
    if (found.length === 1) return { entry: found[0]! };
    if (found.length > 1) return { error: 'ambiguous_entry' };
  }
  return { error: 'missing_entry' };
}

/** A file artifact's default title: its file name without the extension. */
export function fileTitle(name: string): string {
  const base = name.slice(name.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return (dot > 0 ? base.slice(0, dot) : base).trim() || base;
}

const DOC_STARTER = `# Untitled doc

Write the answer first, in one or two sentences.
`;

const HTML_STARTER = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Untitled page</title>
<style>
  /* Layout: one centered reading column. Replace the tokens with this subject's own. */
  :root {
    --bg: #fbfbfa; --fg: #1d1d1b; --muted: #6b6b66; --rule: #e4e3df; --accent: #2f5bd3;
    --font-display: ui-serif, Georgia, serif; --font-body: ui-sans-serif, system-ui, sans-serif;
    color-scheme: light;
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #151514; --fg: #ecebe7; --muted: #a09f99; --rule: #2c2c2a; --accent: #8aa8ff; color-scheme: dark; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.6 var(--font-body); }
  main { max-width: 68ch; margin: 0 auto; padding-block: 48px; padding-inline: max(16px, 4vw); }
  h1 { font: 600 2.25rem/1.15 var(--font-display); text-wrap: balance; margin: 0 0 .5rem; }
  p { margin: 0 0 1rem; }
  .muted { color: var(--muted); }
  img, video { max-width: 100%; height: auto; }
</style>
</head>
<body>
<main>
  <h1>Untitled page</h1>
  <p class="muted">Lead with the answer. Put images, scripts and data next to this file and load them by relative path.</p>
</main>
</body>
</html>
`;

export const ARTIFACT_TYPES = [
  {
    type: 'doc' as const,
    name: 'Doc',
    description: 'A document to read and edit: a spec, report, memo or plan. A Markdown file in Files; people edit it in place in Kortix.',
    format: [
      'A Markdown file (GitHub flavored). Start with one `# Title`. Kortix renders and styles it; add no HTML layout, CSS or scripts.',
      'Supported: headings, paragraphs, bold, italic, strikethrough, inline code, links, bulleted, numbered and task lists (`- [ ]`), blockquotes, code blocks, tables, horizontal rules, ```mermaid diagrams, images (`![alt](media/chart.png)` next to index.md, or an absolute URL) and videos (`<video src="media/demo.mp4" controls></video>`).',
      'Need layout, charts or interaction? Make an html artifact instead.',
    ].join('\n'),
    starter: DOC_STARTER,
  },
  {
    type: 'html' as const,
    name: 'HTML',
    description: 'Any page or bundle: a dashboard, a design mockup, a tool or an app. A deck people download or present is a file artifact (.pptx).',
    format: [
      'A folder with index.html and its assets (scripts, styles, images, data, referenced by relative path). Publishing one .html file makes that folder for you. Served exactly as written: write the doctype, the viewport meta and the <title> yourself.',
      'The page runs sandboxed: no cookies, storage may throw (wrap it in try/catch), no access to Kortix. Load libraries from a CDN (cdnjs, jsdelivr, unpkg) at a pinned version when they do real work.',
      'Make it work from 400px wide to a large screen with no sideways scroll, and in light and dark: every color a token on :root, redefined under prefers-color-scheme: dark.',
      'The design method (treatment, token plan, charts, copy, naming) is in the kortix-artifacts skill, references/design.md.',
      'Name what it is with `kind` (`--kind` in the CLI): slides for a deck, sheet for a spreadsheet-like table, page for a dashboard, tool or any other page. Default: page.',
    ].join('\n'),
    starter: HTML_STARTER,
  },
  {
    type: 'file' as const,
    name: 'File',
    description: 'A real document: a deck (.pptx), a spreadsheet (.xlsx, .csv), a PDF or a Word file (.docx). Kortix opens it in its file viewer; people download the original.',
    format: [
      `One document file: ${ARTIFACT_FILE_EXTENSIONS.map((ext) => `.${ext}`).join(', ')}. Its extension is its kind: .pptx slides, .xlsx/.xls/.csv/.tsv sheet, .pdf pdf, .docx doc.`,
      'Publish the file itself (`kortix artifacts publish deck.pptx`). It keeps its name; the title defaults to the name without the extension.',
      'A folder makes one artifact: its document is the entry (a .pptx before a .pdf), and the other files beside it are downloads. Put the PDF copy of a deck next to the .pptx: people get both in one click.',
      'Build the file with the presentations (pptx), xlsx or docx skill. Never put an office file inside an html page.',
    ].join('\n'),
    starter: '',
  },
  {
    type: 'canvas' as const,
    name: 'Canvas',
    description: 'An infinite canvas of live HTML artboards with stickies, text, shapes, arrows, pen and tasks: screens and flows side by side, a plan by owner, a board agents claim work from. People move, draw and edit on it in Kortix.',
    format: [
      'A folder with canvas.json and one .html file per artboard (any page: plain HTML, Tailwind or React from a CDN, a chart). Each artboard is drawn live in a sandboxed frame at its place on the canvas.',
      'canvas.json: {"v":1,"title","pages":[{"id","name"}],"boards":{"Main.html":{"x","y","w","h","title","page","is_interactive"}},"order":[files back to front],"notes":{"<id>":{…}}}. x, y, w, h are canvas px. 80 px between frames in a row, 120 between rows; a web page is 1440 wide, a phone screen 390 × 844.',
      'A note is a sticky (no kind; fill yellow|orange|red|pink|purple|blue|teal|green|gray|white; w), or kind title1 (one big heading over several boards; maxW), text (w, size s|m|l|xl|xxl or px), rect|oval|diamond (w, h, fill, color), section (a titled area that carries what lies on it), arrow|line (from/to item ids or a board file, label in text), pen (points), image (src) or task (text, status todo|doing|blocked|done, owner, lease_until, link, details, due).',
      'Change a canvas that exists with ops, not by rewriting canvas.json: `kortix canvas ops <id>` (add, update, move, remove, arrange, align, order, connect, page.*, task.*) applies them to the newest version and never loses what a person did meanwhile. `kortix canvas get <id>` reads it as an outline with every id.',
      'Tasks: `kortix canvas task claim <id> <task>` takes one for a lease (15 min by default); renew it while you work, then `task done`. A lease that runs out frees the task for others.',
    ].join('\n'),
    starter: `${JSON.stringify({ v: 1, title: 'Untitled canvas', launch: { view: 'canvas' }, pages: [], boards: { 'Main.html': { x: 0, y: 0, w: 1440, h: 900, title: 'Main' } }, order: ['Main.html'], notes: { t1: { kind: 'title1', x: 0, y: -260, text: 'Untitled canvas', maxW: 1440 } } }, null, 2)}\n`,
  },
];

/** A Markdown doc as the page Kortix serves: GFM, task lists, the doc stylesheet; `print` opens the print dialog. */
export function renderDoc(markdown: string, opts: { print: boolean }): string {
  const body = (marked.parse(markdown, { gfm: true, async: false }) as string)
    // A loose list (blank lines between items) puts the box inside a <p>: keep the <p> as the item's text.
    .replace(/<li>(<p>)?<input (checked="" )?disabled="" type="checkbox">\s*/g, (_m, p, checked) => `<li data-type="taskItem" data-checked="${checked ? 'true' : 'false'}"><input type="checkbox" disabled${checked ? ' checked' : ''}> ${p ?? ''}`)
    .replace(/<ul>(\s*<li data-type="taskItem")/g, '<ul data-type="taskList">$1');
  const title = docTitle(markdown) ?? 'Untitled doc';
  const escaped = title.replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`);
  // ```mermaid blocks render as diagrams (the CDN build, pinned); print waits for them.
  const diagrams = body.includes('class="language-mermaid"');
  const html = (diagrams ? body.replace(/<pre><code class="language-mermaid">([\s\S]*?)<\/code><\/pre>/g, '<pre class="mermaid">$1</pre>') : body)
    // The chrome UnifiedMarkdown gives code and tables: a captioned code figure, a bordered table box.
    .replace(/<pre><code(?: class="language-([\w+#-]+)")?>/g, (_m, lang?: string) => `<figure class="kx-code"><figcaption>${lang ?? 'text'}</figcaption><pre><code>`)
    .replace(/<\/code><\/pre>/g, '</code></pre></figure>')
    .replace(/<table>/g, '<div class="kx-table"><table>')
    .replace(/<\/table>/g, '</table></div>');
  const mermaid = diagrams
    ? `<script type="module">import m from "${MERMAID_CDN}";m.initialize({startOnLoad:false,securityLevel:"strict",theme:${opts.print ? '"neutral"' : 'matchMedia("(prefers-color-scheme: dark)").matches?"dark":"neutral"'},fontFamily:getComputedStyle(document.querySelector(".kx-doc")).fontFamily});await m.run();window.__kxDiagrams=true;</script>`
    : '';
  // Print once the fonts are in, and the diagrams (at most 8 s) when the doc has any. Tell the app
  // (it prints from a hidden frame) as the dialog opens, so its progress ends, and after printing,
  // so it can remove the frame.
  const print = opts.print
    ? `<script>addEventListener("load",function(){var t=Date.now();(function go(){if(${diagrams ? '!window.__kxDiagrams&&Date.now()-t<8000' : 'false'})return setTimeout(go,150);document.fonts.ready.then(function(){addEventListener("afterprint",function(){parent!==window&&parent.postMessage({kortix:"artifact-printed"},"*")});parent!==window&&parent.postMessage({kortix:"artifact-print-opening"},"*");print()})})()})</script>`
    : '';
  // A PDF is always light, whatever the reader's system theme (the kit honours data-theme).
  return `<!doctype html>\n<html lang="en"${opts.print ? ' data-theme="light"' : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escaped}</title><style>${BRAND_FONTS_CSS}${BRAND_TOKENS_CSS}${ARTIFACT_PAGE_CSS}${ARTIFACT_DOC_CSS}</style>${mermaid}${print}</head>\n<body><main class="kx-doc">\n${html}</main></body></html>\n`;
}

/** A canvas's title: the `title` in its canvas.json. */
export function canvasTitle(json: string): string | null {
  return readCanvasTitle(json);
}

/** A doc's title: its first `# ` heading. */
export function docTitle(markdown: string): string | null {
  return /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim() || null;
}

/** An HTML page's <title>. */
export function htmlTitle(html: string): string | null {
  const [from, to] = headRange(html);
  const raw = TITLE.exec(html.slice(from, to))?.[2]?.trim();
  return raw && raw.length <= 200 ? decodeTitle(raw) : null;
}

const TITLE = /(<title[^>]*>)([^<]*)(<\/title>)/i;
const TITLE_ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
const decodeTitle = (s: string) => s.replace(/&(?:amp|lt|gt|quot|#39);/g, (m) => TITLE_ENTITIES[m]!);
/** As a browser serializes text: quotes stay, so the editor's own save of the same title is byte-equal. */
const escapeTitle = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Where the page's title may be: inside `<head>…</head>`; with no head tag, everything before
 * `<body`. An inline SVG's `<title>` in the body is never the page's.
 */
function headRange(html: string): [number, number] {
  const open = /<head(?:\s[^>]*)?>/i.exec(html);
  if (open) {
    const from = open.index + open[0].length;
    const close = html.slice(from).search(/<\/head\s*>|<body[\s>]/i);
    return [from, close < 0 ? html.length : from + close];
  }
  const body = html.search(/<body[\s>]/i);
  return [0, body < 0 ? html.length : body];
}

/**
 * The page with its `<title>` set to `title` (escaped), every other byte kept; a head without a
 * title gets one first in it. Null when the title already reads `title`, the title is blank, or
 * the page has no `<head>`.
 */
export function withHtmlTitle(html: string, title: string): string | null {
  const name = title.trim();
  if (!name) return null;
  const [from, to] = headRange(html);
  const tag = TITLE.exec(html.slice(from, to));
  if (tag) {
    if (decodeTitle(tag[2]!.trim()) === name) return null;
    const at = from + tag.index;
    return html.slice(0, at) + tag[1] + escapeTitle(name) + tag[3] + html.slice(at + tag[0].length);
  }
  const head = /<head(?:\s[^>]*)?>/i.exec(html);
  if (!head) return null;
  const at = head.index + head[0].length;
  return `${html.slice(0, at)}<title>${escapeTitle(name)}</title>${html.slice(at)}`;
}
