// Tiny DOM helpers. h('div.card#x', {onclick, tip, style:{…}}, children…) → Element. No innerHTML with data.

const SVGNS = 'http://www.w3.org/2000/svg';

function apply(el, props) {
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'style') Object.assign(el.style, v);
    else if (k === 'class') el.classList.add(...String(v).split(/\s+/).filter(Boolean));
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'tip') el.dataset.tip = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'ref') v(el);
    else if (k in el && !(el instanceof SVGElement) && k !== 'list' && k !== 'form') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
}

function add(el, kids) {
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false || c === true) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

function parse(sel) {
  const m = sel.match(/^[a-z0-9-]*/i);
  const tag = m[0] || 'div';
  const cls = [...sel.matchAll(/\.([\w-]+)/g)].map((x) => x[1]);
  const id = (sel.match(/#([\w-]+)/) || [])[1];
  return { tag, cls, id };
}

export function h(sel, props, ...kids) {
  if (props instanceof Node || Array.isArray(props) || typeof props !== 'object' || props === null) { kids.unshift(props); props = null; }
  const { tag, cls, id } = parse(sel);
  const el = document.createElement(tag);
  if (cls.length) el.classList.add(...cls);
  if (id) el.id = id;
  apply(el, props);
  add(el, kids);
  return el;
}

export function s(sel, props, ...kids) {
  if (props instanceof Node || Array.isArray(props) || typeof props !== 'object' || props === null) { kids.unshift(props); props = null; }
  const { tag, cls, id } = parse(sel);
  const el = document.createElementNS(SVGNS, tag);
  if (cls.length) el.setAttribute('class', cls.join(' '));
  if (id) el.id = id;
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'style') Object.assign(el.style, v);
    else el.setAttribute(k, v);
  }
  add(el, kids);
  return el;
}

export function mount(el, ...kids) {
  el.replaceChildren();
  add(el, kids);
  return el;
}

// Previews (iframes, images) reload when they leave the page, which flickers on every redraw. Element.moveBefore
// (Chrome 133+) moves a node without that; both sides must be in the page. Moves every old preview that the new
// nodes show again (same data-art key) into the new nodes, then removes the old nodes.
const canMove = typeof Element !== 'undefined' && typeof Element.prototype.moveBefore === 'function';
export function keepArt(oldNodes, newNodes) {
  const moved = new Set();   // an old preview that was itself one of the old nodes now lives on: do not remove it
  if (canMove) {
    const pool = new Map();
    for (const n of oldNodes) {
      if (!(n instanceof Element) || !n.isConnected) continue;
      for (const a of n.matches('[data-art]') ? [n] : n.querySelectorAll('[data-art]')) {
        const list = pool.get(a.dataset.art) ?? [];
        list.push(a); pool.set(a.dataset.art, list);
      }
    }
    for (const n of newNodes) {
      if (!(n instanceof Element) || !n.isConnected) continue;
      for (const a of n.matches('[data-art]') ? [n] : n.querySelectorAll('[data-art]')) {
        const old = pool.get(a.dataset.art)?.shift();
        if (!old) continue;
        try { a.parentNode.moveBefore(old, a); a.remove(); moved.add(old); } catch { /* keep the fresh one */ }
      }
    }
  }
  for (const n of oldNodes) if (!moved.has(n)) n.remove();
}

/** Like mount, but previews that stay keep running (no reload, no flicker). */
export function remount(el, ...kids) {
  if (!canMove || !el.isConnected) return mount(el, ...kids);
  const old = [...el.childNodes];
  const frag = document.createDocumentFragment();
  add(frag, kids);
  const fresh = [...frag.childNodes];
  el.append(frag);
  keepArt(old, fresh);
  return el;
}

/** Replace one node by another, keeping its previews running. */
export function swap(old, fresh) {
  if (!canMove || !old.isConnected) { old.replaceWith(fresh); return fresh; }
  old.after(fresh);
  keepArt([old], [fresh]);
  return fresh;
}

// Stroke icons (24 grid, wallet kit style).
const P = {
  search: 'M11 4a7 7 0 1 0 0 14a7 7 0 0 0 0-14zM20 20l-3.5-3.5',
  wallet: 'M3 7h15a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7zm0 0V6a2 2 0 0 1 2-2h11M16 13.5h.01',
  cart: 'M3 4h2l2.2 10.5a2 2 0 0 0 2 1.5h7.6a2 2 0 0 0 2-1.6L20 8H6.2M10 20h.01M17 20h.01',
  grid: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12.5l4.5 4.5L19 7',
  settings: 'M12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3a1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5a1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8a1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1a1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5a1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  filter: 'M4 5h16l-6 7.5V19l-4-2v-4.5z',
  copy: 'M9 9h10v10H9zM5 15V5h10',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  arrowDown: 'M12 5v14M6 13l6 6l6-6',
  arrowUp: 'M12 19V5M6 11l6-6l6 6',
  arrowRight: 'M5 12h14M13 6l6 6l-6 6',
  back: 'M19 12H5M11 6l-6 6l6 6',
  chevron: 'M6 9l6 6l6-6',
  sort: 'M8 4v16M4 8l4-4l4 4M16 20V4M12 16l4 4l4-4',
  activity: 'M3 12h4l3-8l4 16l3-8h4',
  box: 'M21 8l-9-5l-9 5v8l9 5l9-5zM3 8l9 5l9-5M12 13v8',
  vault: 'M4 4h16v16H4zM12 9a3 3 0 1 0 0 6a3 3 0 0 0 0-6zM12 9V7M12 17v-2M9 12H7M17 12h-2',
  tag: 'M3 12V4h8l9 9l-8 8zM7.5 7.5h.01',
  out: 'M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 16l4-4l-4-4M14 12H4',
  in: 'M9 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h4M14 16l4-4l-4-4M18 12H8',
  bolt: 'M13 3L5 14h6l-1 7l8-11h-6z',
  shield: 'M12 3l8 3v6c0 4.5-3.4 8.3-8 9c-4.6-.7-8-4.5-8-9V6z',
  star: 'M12 3l2.7 5.6l6.1.9l-4.4 4.3l1 6.1L12 17l-5.4 2.9l1-6.1L3.2 9.5l6.1-.9z',
  rule: 'M5 4h14v16H5zM9 9h6M9 13h6M9 17h3',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  bell: 'M6 16V11a6 6 0 1 1 12 0v5l2 2H4zM10 21h4',
  sweep: 'M4 20l8-8M14 4l6 6l-6 6l-6-6zM4 14l6 6',
  sun: 'M12 8a4 4 0 1 0 0 8a4 4 0 0 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  info: 'M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18zM12 11v5M12 8h.01',
  clock: 'M12 3a9 9 0 1 0 0 18a9 9 0 0 0 0-18zM12 7v5l3 2',
  menu: 'M4 7h16M4 12h16M4 17h16',
  user: 'M12 4a4 4 0 1 0 0 8a4 4 0 0 0 0-8zM4 21a8 8 0 0 1 16 0',
  fuel: 'M4 21V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v16M3 21h12M14 10h2a2 2 0 0 1 2 2v4a1.5 1.5 0 0 0 3 0V9l-3-3M7 8h4',
};

export function icon(name, cls = '') {
  return s('svg.ic' + (cls ? '.' + cls.split(' ').join('.') : ''), { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, s('path', { d: P[name] || P.info }));
}
