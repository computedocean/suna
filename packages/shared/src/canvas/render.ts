/**
 * Items as HTML strings: the served viewer writes them into its page, and the
 * web editor sets them inside its own positioned boxes. Boards are not here:
 * each host frames them itself (an iframe must stay mounted while people work).
 */
import { arrowHead, fillColor, inkColor, inlineMarkdown, noteFontPx, penPath, shapePath } from './look';
import { arrowEnds, claimLive, itemBox, noteKind, type CanvasDoc, type CanvasNote } from './model';
import { labelPoint, routeArrow } from './route';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function textStyle(note: CanvasNote): string {
  const parts = [`font-size:${noteFontPx(note)}px`];
  if (note.bold) parts.push('font-weight:650');
  if (note.italic) parts.push('font-style:italic');
  if (note.align) parts.push(`text-align:${note.align}`);
  if (note.color && noteKind(note) !== 'sticky') parts.push(`color:${inkColor(note.color)}`);
  return parts.join(';');
}

function ownerLabel(owner: string): string {
  return owner.startsWith('agent:') ? `◆ ${owner.slice(6)}` : owner;
}

/** A note's inner HTML and the class of its box. Arrows, lines and pen are SVG: see `inkSvg`. */
export function noteHtml(doc: CanvasDoc, id: string, opts: { now?: number; resolveSrc?: (src: string) => string } = {}): { className: string; style: string; html: string } | null {
  const note = doc.notes[id];
  if (!note) return null;
  const kind = noteKind(note);
  const text = note.text ?? '';
  switch (kind) {
    case 'sticky':
      return { className: 'cv-sticky', style: `background:${fillColor(note.fill)};${textStyle(note)}`, html: inlineMarkdown(text) };
    case 'text':
      return { className: 'cv-text', style: textStyle(note), html: inlineMarkdown(text) };
    case 'title1': {
      const px = noteFontPx(note);
      // Longer than maxW shrinks to fit, as in Claude's Design.
      const fit = note.maxW ? Math.min(px, Math.max(18, (note.maxW / Math.max(1, text.length * 0.56)))) : px;
      return { className: 'cv-title1', style: `${textStyle(note)};font-size:${Math.round(fit)}px`, html: esc(text) };
    }
    case 'rect':
    case 'oval':
    case 'diamond': {
      const box = itemBox(doc, id)!;
      const fill = note.fill ? fillColor(note.fill) : 'var(--cv-card)';
      const stroke = note.color ? inkColor(note.color) : 'var(--cv-line)';
      const svg = `<svg viewBox="0 0 ${box.w} ${box.h}" preserveAspectRatio="none"><path d="${shapePath(kind, box.w, box.h)}" fill="${fill}" stroke="${stroke}" stroke-width="${note.width ?? 1.5}" vector-effect="non-scaling-stroke"${note.dash ? ' stroke-dasharray="6 5"' : ''}/></svg>`;
      return { className: 'cv-shape', style: `${textStyle(note)};isolation:isolate`, html: `${svg}<div>${inlineMarkdown(text)}</div>` };
    }
    case 'section': {
      const fill = note.fill ? `background:color-mix(in oklab,${fillColor(note.fill)} 28%,transparent);border-color:color-mix(in oklab,${fillColor(note.fill)} 70%,var(--cv-line))` : '';
      return { className: 'cv-section', style: fill, html: `<div class="cv-section-name" style="font-size:${noteFontPx(note)}px">${esc(text)}</div>` };
    }
    case 'image': {
      const src = note.src ? (opts.resolveSrc ? opts.resolveSrc(note.src) : note.src) : '';
      return { className: 'cv-image', style: '', html: src ? `<img src="${esc(src)}" alt="${esc(note.alt ?? '')}" draggable="false" loading="lazy">` : '' };
    }
    case 'task': {
      const status = note.status ?? 'todo';
      const live = claimLive(note, opts.now);
      const owner = note.owner
        ? `<span class="cv-owner" title="${esc(note.owner)}">${esc(ownerLabel(note.owner))}${live || !note.lease_until || status === 'done' || status === 'blocked' ? '' : ' · lease over'}</span>`
        : status === 'done' ? '' : '<span class="cv-owner">Unclaimed</span>';
      const due = note.due ? `<span>· ${esc(note.due)}</span>` : '';
      const details = note.details ? `<div class="cv-text" style="font-size:13px;color:var(--cv-muted)">${inlineMarkdown(note.details.split('\n').slice(0, 3).join('\n'))}</div>` : '';
      return {
        className: 'cv-task',
        style: note.fill ? `box-shadow:inset 3px 0 0 ${fillColor(note.fill)},0 0 0 1px var(--cv-line),0 2px 6px -2px rgba(0,0,0,.12)` : '',
        html: `<div class="cv-task-title" style="${textStyle(note)}">${inlineMarkdown(text)}</div>${details}<div class="cv-task-meta"><span class="cv-chip" data-status="${status}">${status === 'doing' ? 'In progress' : status === 'todo' ? 'To do' : status === 'blocked' ? 'Blocked' : 'Done'}</span>${owner}${due}</div>`,
      };
    }
    default:
      return null;
  }
}

/** An arrow, line or pen stroke as SVG drawn in canvas coordinates (the SVG sits at 0, 0 of the world). */
export function inkSvg(doc: CanvasDoc, id: string): { svg: string; label?: { x: number; y: number; text: string } } | null {
  const note = doc.notes[id];
  if (!note) return null;
  const kind = noteKind(note);
  const color = inkColor(note.color);
  const width = note.width ?? (kind === 'pen' ? 3 : 2);
  const dash = note.dash ? ' stroke-dasharray="8 6"' : '';
  if (kind === 'pen') {
    const d = penPath(note.points ?? []);
    return { svg: `<path data-id="${esc(id)}" transform="translate(${note.x} ${note.y})" d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>` };
  }
  if (kind !== 'arrow' && kind !== 'line') return null;
  // Joined at both ends: around what lies between. Otherwise one straight leg.
  let route = note.from && note.to ? routeArrow(doc, note) : null;
  if (!route) {
    const ends = arrowEnds(doc, note);
    if (!ends) return null;
    route = [ends[0], ends[1]];
  }
  const a = route[0]!, b = route[route.length - 1]!;
  const d = route.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join('');
  const head = kind === 'arrow' ? note.head ?? 'end' : 'none';
  const heads = [
    head === 'end' || head === 'both' ? arrowHead(route[route.length - 2]!, b) : '',
    head === 'both' ? arrowHead(route[1]!, a) : '',
  ].filter(Boolean).map((h) => `<path d="${h}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`).join('');
  const at = labelPoint(route);
  const svg = `<g data-id="${esc(id)}"><path d="${d}" fill="none" stroke="transparent" stroke-width="14"/><path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"${dash}/>${heads}</g>`;
  return { svg, label: note.text ? { x: at.x, y: at.y, text: note.text } : undefined };
}
