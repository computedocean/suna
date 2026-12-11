/**
 * How a canvas looks: one stylesheet and one palette, used by the page the API
 * serves (read-only viewer, thumbnails, public links) and by the web editor,
 * so what a person edits is what a reader opens.
 */
import { CANVAS_FILLS, CANVAS_INKS, noteKind, textSize, type CanvasNote } from './model';

export const FILL_HEX: Record<(typeof CANVAS_FILLS)[number], string> = {
  yellow: '#fbe38e',
  orange: '#f8c18c',
  red: '#f3a7a0',
  pink: '#eba7c7',
  purple: '#cab7f2',
  blue: '#a9ccf5',
  teal: '#9fdcd2',
  green: '#9bd590',
  gray: '#dcdcd8',
  white: '#ffffff',
};

/** Ink colours are CSS: `ink` follows the theme. */
export const INK_CSS: Record<(typeof CANVAS_INKS)[number], string> = {
  ink: 'var(--cv-ink)',
  gray: 'var(--cv-muted)',
  red: '#d9483b',
  orange: '#d97706',
  green: '#2f9e44',
  blue: '#2f6fdf',
  purple: '#7c4ddb',
};

const HEX = /^#[0-9a-f]{6}$/i;

export function fillColor(fill: string | undefined, fallback = 'yellow'): string {
  if (fill && HEX.test(fill)) return fill;
  return FILL_HEX[(fill ?? fallback) as keyof typeof FILL_HEX] ?? FILL_HEX[fallback as keyof typeof FILL_HEX] ?? FILL_HEX.yellow;
}

export function inkColor(color: string | undefined): string {
  if (color && HEX.test(color)) return color;
  return INK_CSS[(color ?? 'ink') as keyof typeof INK_CSS] ?? INK_CSS.ink;
}

/** A note's default fill: stickies yellow, shapes and sections plain. */
export function defaultFill(note: CanvasNote): string | undefined {
  const kind = noteKind(note);
  if (kind === 'sticky') return 'yellow';
  return undefined;
}

export function noteFontPx(note: CanvasNote): number {
  const kind = noteKind(note);
  if (kind === 'title1') return textSize(note.size, 72);
  if (kind === 'section') return textSize(note.size, 20);
  if (kind === 'sticky') return textSize(note.size, 15);
  return textSize(note.size, 16);
}

/**
 * The canvas stylesheet. Scoped to `.kx-canvas`. Theme tokens: `--cv-bg`
 * (the canvas), `--cv-ink`, `--cv-muted`, `--cv-line`, `--cv-board` (an
 * artboard's ground), `--cv-accent` (selection).
 */
export const CANVAS_CSS = `
.kx-canvas{--cv-bg:#ebebe9;--cv-ink:#1f1f1d;--cv-muted:#7a7a75;--cv-line:#d4d4cf;--cv-board:#fff;--cv-accent:#2f6fdf;--cv-card:#fff;
  position:relative;overflow:hidden;background:var(--cv-bg);color:var(--cv-ink);font:14px/1.45 var(--font-sans,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif);
  -webkit-font-smoothing:antialiased;touch-action:none;user-select:none;-webkit-user-select:none}
.kx-canvas[data-theme=dark],.dark .kx-canvas{--cv-bg:#1b1b1a;--cv-ink:#ecebe7;--cv-muted:#9b9a94;--cv-line:#3a3a37;--cv-board:#fff;--cv-card:#262624}
.kx-canvas .cv-world{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform}
.kx-canvas .cv-item{position:absolute;box-sizing:border-box}
.kx-canvas .cv-board{background:var(--cv-board);box-shadow:0 0 0 1px rgba(0,0,0,.06),0 1px 3px rgba(0,0,0,.06)}
.kx-canvas .cv-board iframe{display:block;width:100%;height:100%;border:0;background:var(--cv-board);border-radius:inherit}
.kx-canvas .cv-board .cv-shield{position:absolute;inset:0}
.kx-canvas .cv-board[data-live] .cv-shield{display:none}
.kx-canvas .cv-name{position:absolute;left:0;bottom:100%;padding-bottom:6px;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  color:var(--cv-muted);font-size:13px;line-height:18px;transform-origin:0 100%}
.kx-canvas .cv-name b{font-weight:500;color:var(--cv-ink)}
.kx-canvas .cv-play{display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--cv-accent);margin-right:6px;vertical-align:1px}
.kx-canvas .cv-sticky{padding:16px 18px;box-shadow:0 1px 1px rgba(0,0,0,.08),0 6px 14px -6px rgba(0,0,0,.18);color:#1f1f1d;overflow:hidden;white-space:pre-wrap;overflow-wrap:anywhere}
.kx-canvas .cv-text{white-space:pre-wrap;overflow-wrap:anywhere}
.kx-canvas .cv-title1{font-weight:700;letter-spacing:-.02em;line-height:1.1;white-space:nowrap}
.kx-canvas .cv-shape{display:flex;align-items:center;justify-content:center;text-align:center;padding:10px;white-space:pre-wrap;overflow-wrap:anywhere}
.kx-canvas .cv-shape>svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible;z-index:-1}
.kx-canvas .cv-section{border-radius:12px;border:1px solid var(--cv-line);background:color-mix(in oklab,var(--cv-card) 55%,transparent)}
.kx-canvas .cv-section>.cv-section-name{position:absolute;left:0;bottom:100%;transform:scale(var(--cv-label-scale,1));transform-origin:0 100%;padding:0 0 8px 2px;font-weight:650;letter-spacing:-.01em;color:var(--cv-ink);white-space:nowrap}
.kx-canvas .cv-task{background:var(--cv-card);border-radius:10px;padding:12px 14px;box-shadow:0 0 0 1px var(--cv-line),0 2px 6px -2px rgba(0,0,0,.12);display:flex;flex-direction:column;gap:8px;overflow:hidden}
.kx-canvas .cv-task-title{font-weight:550;white-space:pre-wrap;overflow-wrap:anywhere}
.kx-canvas .cv-task[data-status=done] .cv-task-title{text-decoration:line-through;color:var(--cv-muted)}
.kx-canvas .cv-task-meta{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--cv-muted);min-width:0}
.kx-canvas .cv-chip{display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 7px;border-radius:999px;font-size:11.5px;font-weight:500;white-space:nowrap}
.kx-canvas .cv-chip::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}
.kx-canvas .cv-chip[data-status=todo]{background:color-mix(in oklab,var(--cv-muted) 16%,transparent);color:var(--cv-muted)}
.kx-canvas .cv-chip[data-status=doing]{background:#2f6fdf1f;color:#2f6fdf}
.kx-canvas .cv-chip[data-status=blocked]{background:#d9483b1f;color:#d9483b}
.kx-canvas .cv-chip[data-status=done]{background:#2f9e441f;color:#2f9e44}
.kx-canvas .cv-owner{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kx-canvas .cv-image img{width:100%;height:100%;object-fit:cover;display:block;border-radius:4px}
.kx-canvas .cv-ink{position:absolute;left:0;top:0;overflow:visible;pointer-events:none}
.kx-canvas .cv-ink path{pointer-events:stroke}
.kx-canvas .cv-label{position:absolute;transform:translate(-50%,-50%);background:var(--cv-bg);padding:1px 6px;border-radius:4px;font-size:13px;white-space:nowrap;color:var(--cv-ink)}
.kx-canvas a{color:var(--cv-accent)}
.kx-canvas code{font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;background:rgba(0,0,0,.06);padding:1px 4px;border-radius:4px}
.kx-canvas ul{margin:0;padding-left:18px}
`;

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A note's light Markdown as HTML: **bold**, *italic*, `code`, [label](https://…), and `- ` list lines. */
export function inlineMarkdown(text: string): string {
  const inline = (line: string) => escape(line)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '<b><i>$1</i></b>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\*([^*]+)\*/g, '<i>$1</i>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  const out: string[] = [];
  let list: string[] | null = null;
  for (const line of text.split('\n')) {
    const item = /^\s*[-*]\s+(.*)$/.exec(line);
    if (item) { (list ??= []).push(`<li>${inline(item[1]!)}</li>`); continue; }
    if (list) { out.push(`<ul>${list.join('')}</ul>`); list = null; }
    out.push(inline(line));
  }
  if (list) out.push(`<ul>${list.join('')}</ul>`);
  return out.join('\n').replace(/\n?(<ul>)/g, '$1').replace(/(<\/ul>)\n?/g, '$1');
}

/** A smooth SVG path through pen points (relative to the note): quadratic midpoints. */
export function penPath(points: number[]): string {
  if (points.length < 4) return points.length === 2 ? `M${points[0]} ${points[1]}l0.01 0` : '';
  let d = `M${points[0]} ${points[1]}`;
  for (let i = 2; i + 3 < points.length; i += 2) {
    const mx = (points[i]! + points[i + 2]!) / 2, my = (points[i + 1]! + points[i + 3]!) / 2;
    d += `Q${points[i]} ${points[i + 1]} ${mx} ${my}`;
  }
  const n = points.length;
  return `${d}L${points[n - 2]} ${points[n - 1]}`;
}

/** The SVG outline of a shape kind in a w × h box. */
export function shapePath(kind: 'rect' | 'oval' | 'diamond', w: number, h: number): string {
  if (kind === 'oval') return `M${w / 2} 0A${w / 2} ${h / 2} 0 1 1 ${w / 2} ${h}A${w / 2} ${h / 2} 0 1 1 ${w / 2} 0Z`;
  if (kind === 'diamond') return `M${w / 2} 0L${w} ${h / 2}L${w / 2} ${h}L0 ${h / 2}Z`;
  const r = Math.min(10, w / 4, h / 4);
  return `M${r} 0H${w - r}Q${w} 0 ${w} ${r}V${h - r}Q${w} ${h} ${w - r} ${h}H${r}Q0 ${h} 0 ${h - r}V${r}Q0 0 ${r} 0Z`;
}

/** An arrowhead at `b` coming from `a`. */
export function arrowHead(a: { x: number; y: number }, b: { x: number; y: number }, size = 12): string {
  const ang = Math.atan2(b.y - a.y, b.x - a.x);
  const p = (d: number) => `${b.x - size * Math.cos(ang + d)} ${b.y - size * Math.sin(ang + d)}`;
  return `M${p(0.45)}L${b.x} ${b.y}L${p(-0.45)}`;
}
