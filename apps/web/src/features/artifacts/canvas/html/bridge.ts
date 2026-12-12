/**
 * The script the design editor puts first in an artboard's page while a person
 * edits it. The page runs sandboxed (no same origin with the app), so the
 * editor and the page talk only by postMessage on one channel id:
 *
 *   page → editor  ready · hover {tid} · select {tid} · text {tid, html} ·
 *                  info {tid, tag, kind, rect, computed} · key {key, mod, shift} ·
 *                  move {tid, parent, before}
 *   editor → page  select {tid} · style {tid, prop, value} · rootVar {name, value} ·
 *                  editText {tid}
 *
 * In the page it draws the hover and selection outlines, stops the page's
 * own clicks (a design click selects, it does not follow a link), turns a
 * double-clicked text element into an editable one until Escape or a click away,
 * and lets a person drag an element to another place in the page: a line shows
 * where it lands (before or after a neighbour, along its container's direction,
 * or inside an empty box).
 */

export const BRIDGE_STYLE_PROPS = [
  'display', 'flex-direction', 'flex-wrap', 'justify-content', 'align-items', 'gap', 'grid-template-columns',
  'width', 'height', 'min-height', 'max-width',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'color', 'text-align',
  'background-color', 'border-radius', 'border-top-width', 'border-top-style', 'border-top-color',
  'opacity', 'box-shadow', 'object-fit', 'font-style', 'position', 'stroke', 'left', 'top',
] as const;

export type BridgeIn =
  | { type: 'ready' }
  | { type: 'hover'; tid: number | null }
  | { type: 'select'; tid: number | null }
  | { type: 'text'; tid: number; html: string }
  | { type: 'info'; tid: number; tag: string; rect: { x: number; y: number; w: number; h: number }; computed: Record<string, string>; editing: boolean }
  | { type: 'key'; key: string; mod: boolean; shift: boolean; alt?: boolean }
  /** A dragged element dropped: into `parent`, before `before` (null: last). */
  | { type: 'move'; tid: number; parent: number; before: number | null }
  /** A dragged element placed with `position: absolute`: its new `left` and `top`, in px. */
  | { type: 'place'; tid: number; left: number; top: number }
  /** A drag started or ended: the editor's toolbar steps aside meanwhile, so it never takes the pointer. */
  | { type: 'dragging'; on: boolean }
  /** The words being typed went out (a `text` before it when there were any): the editor may save. */
  | { type: 'committed' }
  /** The corner handle dropped: the element's new CSS width (and height, unless it holds words), in px. */
  | { type: 'resize'; tid: number; width: number; height: number | null };

export type BridgeOut =
  | { type: 'select'; tid: number | null }
  | { type: 'style'; tid: number; prop: string; value: string }
  | { type: 'rootVar'; name: string; value: string }
  | { type: 'editText'; tid: number }
  /** Commit any words being typed, then answer `committed`. */
  | { type: 'commit' };

export function bridgeScript(channel: string, accent = '#2f6fdf'): string {
  const props = JSON.stringify(BRIDGE_STYLE_PROPS);
  // Plain ES5-ish code: it runs in any page, before the page's own scripts.
  return `(function(){
var CH=${JSON.stringify(channel)},ACC=${JSON.stringify(accent)},PROPS=${props};
var sel=null,hov=null,editing=null,ui=null,lastInfo='',drag=null,justDragged=false;
function send(m){m.kx=CH;parent.postMessage(m,'*');}
function svgRoot(el){if(el&&el.ownerSVGElement){var s=el.ownerSVGElement;while(s.ownerSVGElement)s=s.ownerSVGElement;return s;}return el;}
// Words inside a block (a card's label, a bold word) belong to the block: a click selects it and a drag moves it whole.
// A span drawn as a thing of its own (a chip, a badge: its own fill, border or padding) stays selectable.
var INLINE=/^(span|a|b|strong|i|em|u|s|small|br|sub|sup|mark|abbr|time|code)$/;
function ownBox(el){var cs=getComputedStyle(el);if(/^inline-(block|flex|grid)$/.test(cs.display))return true;if(cs.backgroundColor&&cs.backgroundColor!=='rgba(0, 0, 0, 0)'&&cs.backgroundColor!=='transparent')return true;if(cs.backgroundImage&&cs.backgroundImage!=='none')return true;if(parseFloat(cs.borderTopWidth)>0||parseFloat(cs.borderBottomWidth)>0)return true;return parseFloat(cs.paddingLeft)+parseFloat(cs.paddingTop)>2;}
function blockOf(el){
// An icon in a button, a link or a label is part of it.
if(el&&el.tagName&&el.tagName.toLowerCase()==='svg'&&el.parentElement&&/^(a|button|label|summary)$/i.test(el.parentElement.tagName))el=el.parentElement;
while(el&&el.nodeType===1&&INLINE.test(el.tagName.toLowerCase())&&!ownBox(el)&&el.parentElement&&!/^(body|html)$/i.test(el.parentElement.tagName))el=el.parentElement;
if(el&&el.tagName&&el.tagName.toLowerCase()==='svg'&&el.parentElement&&/^(a|button|label|summary)$/i.test(el.parentElement.tagName))el=el.parentElement;
return el;}
function tidOf(el){el=blockOf(svgRoot(el));while(el&&el.nodeType===1){if(el.hasAttribute&&el.hasAttribute('data-kx-tid')){var t=el.tagName.toLowerCase();if(t!=='html'&&t!=='body'&&t!=='head')return el;return null;}el=el.parentNode;}return null;}
function byTid(t){return t==null?null:document.querySelector('[data-kx-tid="'+t+'"]');}
function box(color,width,chip){var d=document.createElement('div');d.setAttribute('data-kx-ui','');d.style.cssText='position:fixed;pointer-events:none;z-index:2147483647;box-sizing:border-box;display:none;border:'+width+'px solid '+color+';';if(chip){var c=document.createElement('div');c.style.cssText='position:absolute;left:-'+width+'px;bottom:100%;margin-bottom:2px;background:'+color+';color:#fff;font:600 10px/16px ui-sans-serif,system-ui,sans-serif;padding:0 5px;border-radius:3px;white-space:nowrap;';d.appendChild(c);}return d;}
function mount(){if(ui||!document.body)return;
// A drawn arrow is a thin line in a small svg: its whole box takes the pointer here, so it is easy to pick.
var st=document.createElement('style');st.setAttribute('data-kx-ui','');st.textContent='svg{pointer-events:bounding-box}';(document.head||document.body).appendChild(st);
ui={hov:box(ACC,1,false),sel:box(ACC,2,true),line:box(ACC,0,false)};ui.line.style.background=ACC;ui.line.style.borderRadius='2px';
// The corner handle: drag it to resize the selection.
ui.grip=document.createElement('div');ui.grip.setAttribute('data-kx-ui','');ui.grip.setAttribute('data-kx-grip','');ui.grip.style.cssText='position:fixed;z-index:2147483647;width:10px;height:10px;box-sizing:border-box;background:#fff;border:2px solid '+ACC+';border-radius:2px;cursor:nwse-resize;display:none;';
document.documentElement.appendChild(ui.hov);document.documentElement.appendChild(ui.sel);document.documentElement.appendChild(ui.line);document.documentElement.appendChild(ui.grip);}
function anyTid(el){el=blockOf(svgRoot(el));while(el&&el.nodeType===1){if(el.hasAttribute('data-kx-tid')&&!el.hasAttribute('data-kx-ui'))return el;el=el.parentNode;}return null;}
var BOXES=/^(div|section|main|header|footer|nav|article|aside|figure|ul|ol|form|li|td)$/;
function dropAt(x,y){var hit=document.elementFromPoint(x,y);var t=anyTid(hit);var d=drag.el;if(!t||t===d||d.contains(t)||t.tagName==='HTML')return null;
// Over something inside a sibling, the sibling is the target: a card reorders beside the other cards, never into one.
var a=t;while(a&&a.parentElement&&a.parentElement!==d.parentElement)a=a.parentElement;if(a&&a!==d&&a.parentElement===d.parentElement)t=a;
if(t.tagName==='BODY'){var last=null;for(var i=t.children.length-1;i>=0;i--){var c=t.children[i];if(c.hasAttribute('data-kx-tid')&&c.tagName!=='SCRIPT'&&c!==d){last=c;break;}}var lr=(last||t).getBoundingClientRect();return {parent:t,before:null,line:{x:lr.left,y:(last?lr.bottom:lr.top)+2,w:lr.width,h:3}};}
var r=t.getBoundingClientRect();
if(BOXES.test(t.tagName.toLowerCase())&&t.children.length===0)return {parent:t,before:null,line:{x:r.left+4,y:r.top+r.height/2-1,w:Math.max(8,r.width-8),h:3}};
var P=t.parentElement;if(!P||!P.hasAttribute('data-kx-tid')||P.tagName==='HTML')return null;
var cs=getComputedStyle(P),side=(/flex/.test(cs.display)&&/^row/.test(cs.flexDirection))||/grid/.test(cs.display);
var after=side?x>r.left+r.width/2:y>r.top+r.height/2;var before=t;if(after){before=t.nextElementSibling;while(before&&(before===d||before.hasAttribute('data-kx-ui')))before=before.nextElementSibling;}
return {parent:P,before:before,line:side?{x:(after?r.right:r.left)-1,y:r.top,w:3,h:r.height}:{x:r.left,y:(after?r.bottom:r.top)-1,w:r.width,h:3}};}
function showLine(l){if(!ui)return;if(!l){ui.line.style.display='none';return;}var s=ui.line.style;s.display='block';s.left=l.x+'px';s.top=l.y+'px';s.width=l.w+'px';s.height=l.h+'px';}
function place(d,el){if(!el||!el.isConnected){d.style.display='none';return;}var r=el.getBoundingClientRect();d.style.display='block';d.style.left=r.left+'px';d.style.top=r.top+'px';d.style.width=r.width+'px';d.style.height=r.height+'px';}
function info(){if(!sel)return;var el=byTid(sel);if(!el)return;var cs=getComputedStyle(el),c={};for(var i=0;i<PROPS.length;i++)c[PROPS[i]]=cs.getPropertyValue(PROPS[i]);var r=el.getBoundingClientRect();var m={type:'info',tid:+sel,tag:el.tagName.toLowerCase(),rect:{x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height)},computed:c,editing:editing===el};var k=JSON.stringify(m);if(k===lastInfo)return;lastInfo=k;send(m);}
function draw(){mount();if(!ui)return;var s=byTid(sel);place(ui.sel,s);if(s&&ui.sel.firstChild)ui.sel.firstChild.textContent=s.tagName.toLowerCase();place(ui.hov,hov&&hov!==s?hov:null);
if(s&&!editing&&!drag&&s.isConnected){var r=s.getBoundingClientRect();ui.grip.style.display='block';ui.grip.style.left=(r.right-5)+'px';ui.grip.style.top=(r.bottom-5)+'px';}else ui.grip.style.display='none';}
function select(t,notify){sel=t==null?null:String(t);lastInfo='';draw();if(notify)send({type:'select',tid:t==null?null:+t});info();}
function stopEdit(){if(!editing)return;var el=editing;editing=null;el.removeAttribute('contenteditable');el.style.outline='';var t=+el.getAttribute('data-kx-tid');var clone=el.cloneNode(true);var tagged=clone.querySelectorAll('[data-kx-tid]');for(var i=0;i<tagged.length;i++)tagged[i].removeAttribute('data-kx-tid');send({type:'text',tid:t,html:clone.innerHTML});info();}
function startEdit(el){if(editing===el)return;stopEdit();editing=el;el.setAttribute('contenteditable','true');el.focus();try{var r=document.createRange();
// With an icon beside the words, select only the words, so typing keeps the icon.
var icon=el.querySelector('svg,img');if(icon){var w=document.createTreeWalker(el,NodeFilter.SHOW_TEXT,null),n,best=null;while((n=w.nextNode()))if(n.data.trim()&&(!best||n.data.trim().length>best.data.trim().length))best=n;if(best){var a=best.data.length-best.data.replace(/^\s+/,'').length,b=best.data.replace(/\s+$/,'').length;r.setStart(best,a);r.setEnd(best,b);}else r.selectNodeContents(el);}else r.selectNodeContents(el);
var s=getSelection();s.removeAllRanges();s.addRange(r);}catch(e){}info();}
function isText(el){var t=el.tagName.toLowerCase();if(/^(img|video|svg|canvas|iframe|input|textarea|select|hr|br|picture)$/.test(t))return false;var words=(el.textContent||'').trim().length>0;for(var i=0;i<el.children.length;i++){var c=el.children[i].tagName.toLowerCase();if(/^(svg|img)$/.test(c)&&words)continue;if(!/^(b|strong|i|em|u|s|span|a|code|small|sup|sub|br|mark|abbr|time)$/.test(c))return false;}return words||/^(h[1-6]|p|span|a|button|li|label)$/.test(t);}
function swallow(e){if(editing&&editing.contains(e.target))return true;e.preventDefault();e.stopPropagation();if(e.stopImmediatePropagation)e.stopImmediatePropagation();return false;}
document.addEventListener('mousemove',function(e){var el=tidOf(e.target);if(el!==hov){hov=el;draw();send({type:'hover',tid:el?+el.getAttribute('data-kx-tid'):null});}},true);
document.addEventListener('mouseleave',function(){hov=null;draw();send({type:'hover',tid:null});},true);
['mousedown','mouseup','pointerdown','pointerup','submit','auxclick'].forEach(function(n){document.addEventListener(n,function(e){if(!(editing&&editing.contains(e.target))){e.preventDefault();e.stopPropagation();
// Cancelling the press keeps focus where it was (the app around the frame): take it, so keys reach this page.
if(n==='pointerdown'||n==='mousedown'){try{window.focus();if(document.activeElement&&document.activeElement!==document.body&&document.activeElement.blur)document.activeElement.blur();}catch(x){}}}},true);});
var sizing=null;
document.addEventListener('pointerdown',function(e){if(e.button!==0||!ui||e.target!==ui.grip)return;var el=byTid(sel);if(!el)return;e.preventDefault();e.stopImmediatePropagation();var cs=getComputedStyle(el);
sizing={el:el,x:e.clientX,y:e.clientY,w:parseFloat(cs.width)||el.getBoundingClientRect().width,h:parseFloat(cs.height)||el.getBoundingClientRect().height,words:/^(h[1-6]|p|span|a|li|label|blockquote|figcaption|td|th|dt|dd|button|caption|legend)$/i.test(el.tagName)&&!el.style.height,to:null};send({type:'dragging',on:true});},true);
document.addEventListener('pointermove',function(e){if(!sizing)return;e.stopImmediatePropagation();var w=Math.max(8,Math.round(sizing.w+e.clientX-sizing.x)),h=Math.max(8,Math.round(sizing.h+e.clientY-sizing.y));sizing.el.style.width=w+'px';if(!sizing.words)sizing.el.style.height=h+'px';sizing.to={w:w,h:sizing.words?null:h};draw();},true);
document.addEventListener('pointerup',function(e){if(!sizing)return;e.stopImmediatePropagation();var z=sizing;sizing=null;send({type:'dragging',on:false});justDragged=true;setTimeout(function(){justDragged=false;},0);if(z.to)send({type:'resize',tid:+z.el.getAttribute('data-kx-tid'),width:z.to.w,height:z.to.h});draw();},true);
document.addEventListener('pointerdown',function(e){if(e.button!==0||(editing&&editing.contains(e.target)))return;var el=tidOf(e.target);
// Inside the selection, a drag moves the selection (a selected card drags by its heading too), as in a design tool.
var s=byTid(sel);if(el&&s&&s!==el&&s.contains(el)&&!/^(body|html)$/i.test(s.tagName))el=s;
drag=el?{el:el,x:e.clientX,y:e.clientY,on:false,drop:null}:null;},true);
document.addEventListener('pointermove',function(e){if(!drag)return;if(!(e.buttons&1)){if(drag.on){send({type:'dragging',on:false});document.documentElement.style.cursor='';}drag=null;showLine(null);return;}
if(!drag.on){if(Math.abs(e.clientX-drag.x)+Math.abs(e.clientY-drag.y)<6)return;drag.on=true;if(editing)stopEdit();select(drag.el.getAttribute('data-kx-tid'),true);document.documentElement.style.cursor='grabbing';send({type:'dragging',on:true});
// A placed element (a diagram's card or arrow) moves freely: it follows the pointer and keeps its place in the file.
var cs=getComputedStyle(drag.el);if(cs.position==='absolute'){var L=parseFloat(cs.left),T=parseFloat(cs.top);drag.free={left:isFinite(L)?L:drag.el.offsetLeft-(parseFloat(cs.marginLeft)||0),top:isFinite(T)?T:drag.el.offsetTop-(parseFloat(cs.marginTop)||0)};drag.el.style.right='auto';drag.el.style.bottom='auto';}}
if(drag.free){var nl=Math.round(drag.free.left+e.clientX-drag.x),nt=Math.round(drag.free.top+e.clientY-drag.y);drag.el.style.left=nl+'px';drag.el.style.top=nt+'px';drag.to={left:nl,top:nt};draw();return;}
drag.drop=dropAt(e.clientX,e.clientY);showLine(drag.drop&&drag.drop.line);},true);
document.addEventListener('pointerup',function(){if(!drag)return;var d=drag;drag=null;showLine(null);document.documentElement.style.cursor='';if(!d.on)return;send({type:'dragging',on:false});justDragged=true;setTimeout(function(){justDragged=false;},0);
if(d.free){if(d.to)send({type:'place',tid:+d.el.getAttribute('data-kx-tid'),left:d.to.left,top:d.to.top});return;}
if(d.drop)send({type:'move',tid:+d.el.getAttribute('data-kx-tid'),parent:+d.drop.parent.getAttribute('data-kx-tid'),before:d.drop.before?+d.drop.before.getAttribute('data-kx-tid'):null});},true);
document.addEventListener('click',function(e){if(justDragged){e.preventDefault();e.stopPropagation();return;}if(swallow(e))return;var el=tidOf(e.target);if(editing&&el!==editing)stopEdit();select(el?el.getAttribute('data-kx-tid'):null,true);},true);
document.addEventListener('dblclick',function(e){if(swallow(e))return;var el=tidOf(e.target);if(!el)return;select(el.getAttribute('data-kx-tid'),true);if(isText(el))startEdit(el);},true);
document.addEventListener('keydown',function(e){if(editing){if(e.key==='Escape'||(e.key==='Enter'&&!e.shiftKey)){e.preventDefault();stopEdit();return;}
// Shift+Enter is a line break, never a new block inside a heading or a button.
if(e.key==='Enter'&&e.shiftKey){e.preventDefault();try{document.execCommand('insertLineBreak');}catch(x){}}return;}
var mod=e.metaKey||e.ctrlKey;if(e.key==='Enter'&&sel){var el=byTid(sel);if(el&&isText(el)){e.preventDefault();startEdit(el);return;}}
if(['Escape','Delete','Backspace','z','Z','y','d','ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].indexOf(e.key)>=0||mod){e.preventDefault();send({type:'key',key:e.key,mod:mod,shift:e.shiftKey,alt:e.altKey});}},true);
// Pasted words come in as plain text: no styles or markup from another page.
document.addEventListener('paste',function(e){if(!editing||!editing.contains(e.target))return;e.preventDefault();var t=(e.clipboardData||window.clipboardData).getData('text/plain')||'';try{document.execCommand('insertText',false,t);}catch(x){}},true);
// Leaving the page (Done, a toolbar button) commits the words being typed.
addEventListener('blur',function(){stopEdit();});
document.addEventListener('focusout',function(e){if(editing&&e.target===editing)stopEdit();},true);
addEventListener('scroll',draw,true);addEventListener('resize',function(){draw();info();});
addEventListener('message',function(e){var m=e.data;if(!m||m.kx!==CH||e.source!==parent)return;
if(m.type==='select'){if(editing&&String(m.tid)!==editing.getAttribute('data-kx-tid'))stopEdit();select(m.tid,false);}
else if(m.type==='style'){var el=byTid(m.tid);if(el){if(m.value)el.style.setProperty(m.prop,m.value);else el.style.removeProperty(m.prop);draw();info();}}
else if(m.type==='rootVar'){document.documentElement.style.setProperty(m.name,m.value);draw();info();}
else if(m.type==='editText'){var t=byTid(m.tid);if(t){select(m.tid,false);startEdit(t);}}
// The editor is about to save and close: words being typed go first, then the answer.
else if(m.type==='commit'){stopEdit();send({type:'committed'});}});
function boot(){mount();draw();send({type:'ready'});var n=0;(function tick(){draw();if(++n%10===0)info();requestAnimationFrame(tick);})();}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',boot);else boot();
})();`;
}
