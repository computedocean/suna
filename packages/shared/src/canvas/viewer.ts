/**
 * The page the API serves for a canvas's entry: the whole canvas, read-only,
 * with pan, zoom, pages and live artboards. Public links, the gallery card,
 * the mobile app and an artifact frame all open this; the web app opens the
 * editor instead. `?thumb=1` draws it fitted with no controls (a card).
 */
import { CANVAS_CSS } from './look';
import { itemBox, noteKind, notesInOrder, type CanvasDoc } from './model';
import { inkSvg, noteHtml } from './render';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const encodePath = (p: string) => p.split('/').map(encodeURIComponent).join('/');

function itemsHtml(doc: CanvasDoc, now: number): string {
  const out: string[] = [];
  const pageOf = (item: { page?: string }) => item.page ?? doc.pages[0]?.id ?? '';
  const notes = notesInOrder(doc);
  const sections = notes.filter((id) => noteKind(doc.notes[id]!) === 'section');
  const ink: string[] = [];
  const labels: string[] = [];
  const pushNote = (id: string) => {
    const note = doc.notes[id]!;
    const kind = noteKind(note);
    if (kind === 'arrow' || kind === 'line' || kind === 'pen') {
      const drawn = inkSvg(doc, id);
      if (!drawn) return;
      ink.push(`<g data-page="${esc(pageOf(note))}">${drawn.svg}</g>`);
      if (drawn.label) labels.push(`<div class="cv-label" data-page="${esc(pageOf(note))}" style="left:${drawn.label.x}px;top:${drawn.label.y}px">${esc(drawn.label.text)}</div>`);
      return;
    }
    const drawn = noteHtml(doc, id, { now });
    const box = itemBox(doc, id);
    if (!drawn || !box) return;
    const size = kind === 'text' || kind === 'title1' ? `width:${note.w ?? note.maxW ?? 'auto'}${note.w || note.maxW ? 'px' : ''}` : `width:${box.w}px;height:${box.h}px`;
    out.push(`<div class="cv-item ${drawn.className}" data-page="${esc(pageOf(note))}" style="left:${box.x}px;top:${box.y}px;${size};${drawn.style}">${drawn.html}</div>`);
  };
  sections.forEach(pushNote);
  for (const file of doc.order) {
    const b = doc.boards[file]!;
    const name = b.title ? `<b>${esc(b.title)}</b>` : `<b>${esc(file.replace(/\.html$/, ''))}</b>`;
    out.push(`<div class="cv-item cv-board" id="board-${esc(file)}" data-page="${esc(pageOf(b))}" data-file="${esc(file)}" style="left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px;border-radius:${b.radius ?? 0}px"><div class="cv-name">${b.is_interactive ? '<span class="cv-play"></span>' : ''}${name}</div><iframe data-src="${esc(encodePath(file))}" title="${esc(b.title ?? file)}" loading="lazy" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"></iframe><div class="cv-shield"></div></div>`);
  }
  notes.filter((id) => !sections.includes(id)).forEach(pushNote);
  out.push(`<svg class="cv-ink" width="1" height="1">${ink.join('')}</svg>`, ...labels);
  return out.join('\n');
}

const SCRIPT = `
(()=>{const root=document.querySelector('.kx-canvas'),world=root.querySelector('.cv-world'),thumb=root.dataset.thumb==='1';
const pages=JSON.parse(root.dataset.pages||'[]');let page=pages[0]?pages[0].id:'';
let cam={x:0,y:0,z:1};const apply=()=>{world.style.transform='translate('+cam.x+'px,'+cam.y+'px) scale('+cam.z+')';world.style.setProperty('--cv-label-scale',String(Math.min(2.5,1/cam.z)));
root.querySelectorAll('.cv-name').forEach(n=>{const s=Math.min(2.5,1/cam.z);n.style.transform='scale('+s+')';n.style.maxWidth=(n.parentElement.offsetWidth/s)+'px'});const z=root.querySelector('[data-zoom]');if(z)z.textContent=Math.round(cam.z*100)+'%';};
const visible=el=>(el.dataset.page||'')===(page||'')||(!el.dataset.page&&!page);
function showPage(){world.querySelectorAll('[data-page]').forEach(el=>{el.style.display=visible(el)?'':'none'});
world.querySelectorAll('.cv-board').forEach(b=>{const f=b.querySelector('iframe');if(visible(b)&&!f.src)f.src=f.dataset.src});
const sel=root.querySelector('select');if(sel)sel.value=page;}
function bounds(){let x0=1/0,y0=1/0,x1=-1/0,y1=-1/0;world.querySelectorAll('.cv-item').forEach(el=>{if(el.style.display==='none')return;
const x=el.offsetLeft,y=el.offsetTop-(el.classList.contains('cv-board')?28:0);x0=Math.min(x0,x);y0=Math.min(y0,y);x1=Math.max(x1,x+el.offsetWidth);y1=Math.max(y1,el.offsetTop+el.offsetHeight)});
return x0===1/0?null:{x:x0,y:y0,w:x1-x0,h:y1-y0}}
function fit(box){box=box||bounds();const W=root.clientWidth,H=root.clientHeight,pad=thumb?24:64;if(!box){cam={x:W/2,y:H/2,z:1};return apply()}
const z=Math.min(2,Math.max(.02,Math.min((W-pad*2)/box.w,(H-pad*2)/box.h)));cam={z,x:(W-box.w*z)/2-box.x*z,y:(H-box.h*z)/2-box.y*z};apply()}
function zoomAt(f,px,py){const z=Math.min(8,Math.max(.02,cam.z*f));cam.x=px-(px-cam.x)*(z/cam.z);cam.y=py-(py-cam.y)*(z/cam.z);cam.z=z;apply()}
function go(){const h=decodeURIComponent(location.hash.slice(1));const pg=pages.find(p=>'page-'+p.id===h);if(pg)page=pg.id;
const b=h.startsWith('board-')?document.getElementById(h):null;if(b){page=b.dataset.page;showPage();fit({x:b.offsetLeft,y:b.offsetTop-28,w:b.offsetWidth,h:b.offsetHeight+28})}else{showPage();fit()}}
window.addEventListener('hashchange',go);go();window.addEventListener('resize',()=>{if(thumb)fit()});
document.fonts&&document.fonts.ready.then(()=>{if(!location.hash)fit()});
if(thumb)return;
let live=null;const setLive=b=>{if(live)live.removeAttribute('data-live');live=b;if(b)b.setAttribute('data-live','')};
root.addEventListener('wheel',e=>{e.preventDefault();if(e.ctrlKey||e.metaKey){const r=root.getBoundingClientRect();zoomAt(Math.exp(-e.deltaY*.01),e.clientX-r.left,e.clientY-r.top)}else{cam.x-=e.deltaX;cam.y-=e.deltaY;apply()}},{passive:false});
let drag=null;root.addEventListener('pointerdown',e=>{if(e.target.closest('.cv-ui'))return;const b=e.target.closest('.cv-board');if(b&&b===live)return;setLive(null);drag={x:e.clientX,y:e.clientY,cx:cam.x,cy:cam.y,moved:false};root.setPointerCapture(e.pointerId)});
root.addEventListener('pointermove',e=>{if(!drag)return;const dx=e.clientX-drag.x,dy=e.clientY-drag.y;if(Math.abs(dx)+Math.abs(dy)>3)drag.moved=true;cam.x=drag.cx+dx;cam.y=drag.cy+dy;apply();root.style.cursor='grabbing'});
root.addEventListener('pointerup',e=>{root.style.cursor='';if(drag&&!drag.moved){const b=e.target.closest('.cv-board');if(b)setLive(b)}drag=null});
root.addEventListener('dblclick',e=>{const b=e.target.closest('.cv-board');if(b){fit({x:b.offsetLeft,y:b.offsetTop-28,w:b.offsetWidth,h:b.offsetHeight+28});setLive(b)}});
document.addEventListener('keydown',e=>{if(e.key==='Escape')setLive(null);if((e.metaKey||e.ctrlKey)&&(e.key==='='||e.key==='+')){e.preventDefault();zoomAt(1.25,root.clientWidth/2,root.clientHeight/2)}
if((e.metaKey||e.ctrlKey)&&e.key==='-'){e.preventDefault();zoomAt(.8,root.clientWidth/2,root.clientHeight/2)}if((e.shiftKey&&e.key==='!')||((e.metaKey||e.ctrlKey)&&e.key==='0')){e.preventDefault();fit()}});
root.querySelectorAll('[data-act]').forEach(b=>b.addEventListener('click',()=>{const a=b.dataset.act;if(a==='in')zoomAt(1.25,root.clientWidth/2,root.clientHeight/2);if(a==='out')zoomAt(.8,root.clientWidth/2,root.clientHeight/2);if(a==='fit')fit()}));
const sel=root.querySelector('select');if(sel)sel.addEventListener('change',()=>{location.hash='page-'+sel.value});})();`;

const UI_CSS = `
.cv-ui{position:absolute;display:flex;align-items:center;gap:2px;padding:4px;background:var(--cv-card);border-radius:10px;box-shadow:0 0 0 1px var(--cv-line),0 4px 12px -4px rgba(0,0,0,.15);font-size:12px;z-index:2}
.cv-ui button,.cv-ui select{all:unset;cursor:pointer;height:26px;min-width:26px;padding:0 6px;border-radius:6px;text-align:center;color:var(--cv-ink);box-sizing:border-box}
.cv-ui select{padding:0 26px 0 8px;font-weight:500}
.cv-ui button:hover{background:color-mix(in oklab,var(--cv-muted) 14%,transparent)}
.cv-ui [data-zoom]{min-width:44px;text-align:center;color:var(--cv-muted);font-variant-numeric:tabular-nums}
`;

/** The served HTML page of a canvas. */
export function renderCanvasPage(doc: CanvasDoc, opts: { thumb?: boolean; now?: number } = {}): string {
  const now = opts.now ?? Date.now();
  const pages = doc.pages.length ? doc.pages : [];
  const launchPage = doc.launch?.view === 'canvas' ? doc.launch.page : undefined;
  const firstPage = launchPage && pages.some((p) => p.id === launchPage) ? launchPage : pages[0]?.id;
  const orderedPages = firstPage ? [pages.find((p) => p.id === firstPage)!, ...pages.filter((p) => p.id !== firstPage)] : pages;
  const pagePicker = pages.length > 1
    ? `<div class="cv-ui" style="left:12px;top:12px"><select aria-label="Page">${pages.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select><span aria-hidden="true" style="margin-left:-22px;pointer-events:none;color:var(--cv-muted)">▾</span></div>`
    : '';
  const controls = opts.thumb ? '' : `${pagePicker}<div class="cv-ui" style="right:12px;bottom:12px"><button data-act="out" aria-label="Zoom out">−</button><span data-zoom>100%</span><button data-act="in" aria-label="Zoom in">+</button><button data-act="fit" aria-label="Zoom to fit">Fit</button></div>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(doc.title)}</title>
<style>html,body{margin:0;height:100%}${CANVAS_CSS}${UI_CSS}.kx-canvas{position:fixed;inset:0}@media (prefers-color-scheme:dark){.kx-canvas{--cv-bg:#1b1b1a;--cv-ink:#ecebe7;--cv-muted:#9b9a94;--cv-line:#3a3a37;--cv-card:#262624}}</style>
</head><body><div class="kx-canvas" data-thumb="${opts.thumb ? '1' : '0'}" data-pages="${esc(JSON.stringify(orderedPages))}"><div class="cv-world">
${itemsHtml(doc, now)}
</div>${controls}</div><script>${SCRIPT}</script></body></html>
`;
}
