// Item/collection art. Static images can fall back to a sandboxed iframe, which allows scripts for Ord previews.
// Mock: preview "mock:<style>:<seed>" → deterministic inline SVG, no network.
import { h, s } from './dom.js';

function rng(seed) {
  let x = 2166136261;
  for (const c of String(seed)) x = Math.imul(x ^ c.charCodeAt(0), 16777619);
  return () => {
    x |= 0; x = (x + 0x6d2b79f5) | 0;
    let t = Math.imul(x ^ (x >>> 15), 1 | x);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PALS = {
  lynx: ['#1b1530', '#6c3bd1', '#c9b5ff', '#f79e6d', '#fff3e0'],
  golem: ['#14231d', '#2f9e79', '#9fe3c8', '#e8b04a', '#2a1a10'],
  moth: ['#1a1013', '#c54459', '#f79e6d', '#ffe08a', '#f4f5f6'],
  pilgrim: ['#101a2b', '#2f6ea8', '#8cc8ff', '#e5e7eb', '#e5484d'],
  owl: ['#201a10', '#8a5a2b', '#e8b04a', '#fff1c1', '#3b2b1a'],
  glyph: ['#0f0f12', '#c54459', '#f79e6d'],
  bitmap: ['#f7931a', '#ffb44d', '#ffd699', '#7a4a10'],
  dmt: ['#0b1020', '#42bb93', '#7af0c9', '#f79e6d', '#c54459'],
  ore: ['#1a0f08', '#e86a3a', '#ffe08a', '#6c3bd1'],
  tide: ['#06141c', '#1d6f8f', '#5fd1e0', '#e5e7eb'],
};

function pixel(r, pal, n = 10) {
  const g = s('g');
  const bg = pal[0];
  g.append(s('rect', { width: n, height: n, fill: bg }));
  const body = pal[1 + Math.floor(r() * (pal.length - 2))];
  const hi = pal[pal.length - 1];
  const half = Math.ceil(n / 2);
  for (let y = 1; y < n - 1; y++) {
    for (let x = 1; x < half; x++) {
      const d = Math.hypot(x - half + 0.5, y - n / 2 + 0.5);
      const p = r();
      if (p < 0.78 - d * 0.1) {
        const c = p < 0.12 ? hi : p < 0.22 ? pal[2] : body;
        g.append(s('rect', { x, y, width: 1.02, height: 1.02, fill: c }));
        g.append(s('rect', { x: n - 1 - x, y, width: 1.02, height: 1.02, fill: c }));
      }
    }
  }
  // eyes
  const ey = 3 + Math.floor(r() * 2);
  for (const ex of [3, n - 4]) {
    g.append(s('rect', { x: ex, y: ey, width: 1, height: 1, fill: '#fff' }));
    g.append(s('rect', { x: ex + (r() < 0.5 ? 0 : 0.5), y: ey + 0.5, width: 0.5, height: 0.5, fill: '#000' }));
  }
  return s('svg', { viewBox: `0 0 ${n} ${n}`, 'shape-rendering': 'crispEdges', preserveAspectRatio: 'xMidYMid slice' }, g);
}

function orbs(r, pal, id) {
  const defs = s('defs');
  const g = s('g');
  g.append(s('rect', { width: 100, height: 100, fill: pal[0] }));
  for (let i = 0; i < 5; i++) {
    const gid = `${id}g${i}`;
    defs.append(s('radialGradient', { id: gid, cx: '35%', cy: '30%' },
      s('stop', { offset: '0', 'stop-color': pal[(i % (pal.length - 1)) + 1] }),
      s('stop', { offset: '1', 'stop-color': pal[0], 'stop-opacity': '0' })));
    g.append(s('circle', { cx: 15 + r() * 70, cy: 15 + r() * 70, r: 18 + r() * 30, fill: `url(#${gid})` }));
  }
  g.append(s('circle', { cx: 50, cy: 52, r: 16 + r() * 6, fill: 'none', stroke: pal[pal.length - 1], 'stroke-width': 1.5, opacity: 0.8 }));
  return s('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'xMidYMid slice' }, defs, g);
}

function bitmap(r, pal) {
  const g = s('g');
  g.append(s('rect', { width: 100, height: 100, fill: '#111' }));
  const n = 6 + Math.floor(r() * 6);
  const cell = 100 / n;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    if (r() < 0.62) g.append(s('rect', { x: x * cell + 1, y: y * cell + 1, width: cell - 2, height: cell - 2, rx: 1, fill: pal[Math.floor(r() * 3)] }));
  }
  return s('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'xMidYMid slice' }, g);
}

function glyph(r, pal, label, id) {
  const defs = s('defs', s('linearGradient', { id: id + 'l', x1: 0, x2: 1, y1: 0, y2: 1 },
    s('stop', { offset: 0, 'stop-color': pal[1] }), s('stop', { offset: 1, 'stop-color': pal[2] })));
  return s('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'xMidYMid slice' }, defs,
    s('rect', { width: 100, height: 100, fill: pal[0] }),
    s('rect', { x: 8, y: 8, width: 84, height: 84, rx: 6, fill: 'none', stroke: `url(#${id}l)`, 'stroke-width': 1.2, opacity: 0.6 }),
    s('text', { x: 50, y: 58, 'text-anchor': 'middle', 'font-size': label.length > 6 ? 13 : 17, 'font-weight': 700, 'font-family': 'ui-monospace,Menlo,monospace', fill: `url(#${id}l)` }, label));
}

function dmt(r, pal, block) {
  const g = s('g');
  g.append(s('rect', { width: 100, height: 100, fill: pal[0] }));
  const rings = 4 + (block % 5);
  for (let i = rings; i > 0; i--) {
    const rad = (i / rings) * 44;
    g.append(s('circle', { cx: 50, cy: 50, r: rad, fill: 'none', stroke: pal[1 + (i % (pal.length - 1))], 'stroke-width': 1 + r() * 3, 'stroke-dasharray': `${1 + r() * 8} ${1 + r() * 4}`, opacity: 0.85 }));
  }
  const k = 3 + (block % 7);
  for (let i = 0; i < k; i++) {
    const a = (i / k) * Math.PI * 2 + r();
    g.append(s('line', { x1: 50, y1: 50, x2: 50 + Math.cos(a) * 44, y2: 50 + Math.sin(a) * 44, stroke: pal[2], 'stroke-width': 0.6, opacity: 0.5 }));
  }
  g.append(s('circle', { cx: 50, cy: 50, r: 4 + (block % 4), fill: pal[3] }));
  return s('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'xMidYMid slice' }, g);
}

function waves(r, pal) {
  const g = s('g');
  g.append(s('rect', { width: 100, height: 100, fill: pal[0] }));
  for (let i = 0; i < 9; i++) {
    const y = 12 + i * 10, a = 3 + r() * 8, f = 1 + r() * 2;
    let d = `M0 ${y}`;
    for (let x = 0; x <= 100; x += 5) d += ` L${x} ${(y + Math.sin((x / 100) * Math.PI * 2 * f + i) * a).toFixed(1)}`;
    g.append(s('path', { d, fill: 'none', stroke: pal[1 + (i % (pal.length - 1))], 'stroke-width': 2, 'stroke-linecap': 'round', opacity: 0.9 }));
  }
  return s('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'xMidYMid slice' }, g);
}

let uid = 0;
export function mockSvg(preview) {
  const [, style, seed = '0'] = preview.split(':');
  const r = rng(style + seed);
  const id = 'a' + (uid++);
  const num = parseInt(seed, 10) || 0;
  switch (style) {
    case 'lynx': case 'golem': case 'moth': case 'pilgrim': return pixel(r, PALS[style], style === 'pilgrim' ? 12 : 10);
    case 'owl': return orbs(r, PALS.owl, id);
    case 'bitmap': return bitmap(r, PALS.bitmap);
    case 'sub10k': return glyph(r, PALS.glyph, '#' + num.toLocaleString('en-US'), id);
    case 'dmt': return dmt(r, PALS.dmt, num);
    case 'ore': return dmt(r, PALS.ore, num);
    case 'tide': return waves(r, PALS.tide);
    default: return orbs(r, PALS.moth, id);
  }
}

// Rendered previews (DMT renders, HTML/SVG ordinals) draw at the frame's own size, so a small thumbnail frame showed
// a speck. They render in a fixed FRAME x FRAME page and are scaled to the box, the same picture at every size.
const FRAME = 400;
const scaler = typeof ResizeObserver === 'function' ? new ResizeObserver((entries) => {
  for (const e of entries) {
    const f = e.target.querySelector(':scope > iframe');
    if (f) f.style.transform = `scale(${e.contentRect.width / FRAME})`;
  }
}) : null;

// The card handles clicks on the art box.
// A preview from another site (UniSat, tapalytics, an ord server) runs as that site: recursive art reads that site's
// endpoints (/blocktime, /blockheight), which a sandboxed null origin cannot (no CORS there), so it drew half. It stays
// cut off from this page either way (other origin, no top navigation, no popups). Anything served from this page's own
// origin stays fully sandboxed: allow-same-origin there would hand it the market session.
function sandboxFor(src) {
  try { if (new URL(src, location.href).origin !== location.origin) return 'allow-scripts allow-same-origin'; } catch { /* fall through */ }
  return 'allow-scripts';
}

export function art(a, { cls = '', title = '' } = {}) {
  const box = h('div.art' + (cls ? '.' + cls : ''));
  if (!a || !a.preview) { box.classList.add('none'); return box; }
  // Same preview = same key: a redraw moves this box into the new card instead of loading it again (lib/dom.js keepArt).
  box.dataset.art = (a.type || '') + '|' + a.preview + '|' + (cls || '');
  if (a.preview.startsWith('mock:')) { box.append(mockSvg(a.preview)); return box; }
  const frame = (src) => {
    scaler?.observe(box);
    box.classList.add('framed');
    return h('iframe', { src, sandbox: sandboxFor(src), loading: 'lazy', referrerPolicy: 'no-referrer', title: title || 'Preview', tabIndex: -1, scrolling: 'no' });
  };
  if (a.type === 'image') {
    box.append(h('img', {
      alt: title, loading: 'lazy', referrerPolicy: 'no-referrer',
      onerror: () => {
        if (a.fallback) box.replaceChildren(frame(a.fallback));
        else { box.replaceChildren(); box.classList.add('none'); }
      },
      src: a.preview,
    }));
  } else {
    box.append(frame(a.preview));
  }
  return box;
}
