// Long lists keep only the rows near the screen in the page. Cards that scroll far away are removed together with
// their previews (often iframes), so thousands of items cost about as much memory and GPU as one screenful. The next
// page loads when the end of the list comes near. Works for CSS grids (the column count comes from the grid) and for
// plain lists, with the page (or any parent) as the scroller.
import { h, swap, keepArt } from './dom.js';

const OVERSCAN = 3; // rows kept above and below the screen
const same = (x, y) => x === y || (x !== undefined && y !== undefined && JSON.stringify(x) === JSON.stringify(y));

/**
 * @param {HTMLElement} el the list or grid container; its children are managed here
 * @param {{render: (item: any, index: number) => HTMLElement, more?: (() => Promise<any[] | null>) | null}} options
 */
export function vlist(el, { render, more = null }) {
  let items = [];
  let done = !more;
  let loading = false;
  let rowH = 0, gap = 0, cols = 1;
  let a = 0, b = 0; // rendered item range [a, b)
  const nodes = new Map(); // index -> element
  const top = h('div.vpad', { 'aria-hidden': 'true' });
  const bottom = h('div.vpad', { 'aria-hidden': 'true' });
  let frame = 0, alive = true;

  function measure() {
    const cs = getComputedStyle(el);
    cols = cs.display.includes('grid') ? Math.max(1, cs.gridTemplateColumns.split(' ').filter(Boolean).length) : 1;
    gap = parseFloat(cs.rowGap) || 0;
    const first = nodes.get(a);
    if (first?.isConnected) rowH = first.offsetHeight + gap;
  }

  function show(from, to) {
    for (const [i, node] of nodes) if (i < from || i >= to) { node.remove(); nodes.delete(i); }
    const keptA = Math.max(from, a), keptB = Math.min(to, b);
    const kept = keptA < keptB && nodes.size;
    const before = document.createDocumentFragment(), after = document.createDocumentFragment();
    for (let i = from; i < to; i++) {
      if (nodes.has(i)) continue;
      const node = render(items[i], i);
      nodes.set(i, node);
      (kept && i < keptA ? before : after).append(node);
    }
    if (!top.isConnected) el.prepend(top);
    if (kept) nodes.get(keptA).before(before);
    if (after.childNodes.length) (bottom.isConnected ? bottom.before(after) : el.append(after));
    a = from; b = to;
  }

  function pad(node, rows) {
    // A spacer takes one grid row, and the grid adds a gap after it.
    const px = rows > 0 ? rows * rowH - gap : 0;
    node.hidden = px <= 0;
    node.style.height = px > 0 ? px + 'px' : '';
  }

  function update() {
    frame = 0;
    if (!alive || !el.isConnected) return;
    if (!items.length) { show(0, 0); top.remove(); bottom.remove(); if (!done && !loading) loadMore(); return; }
    if (!rowH) {
      show(0, Math.min(items.length, 1));
      measure();
      if (!rowH) return; // not laid out yet (hidden tab); the resize observer calls again
    }
    const rows = Math.ceil(items.length / cols);
    const rect = el.getBoundingClientRect();
    const view = window.innerHeight || document.documentElement.clientHeight;
    const r0 = Math.min(rows, Math.max(0, Math.floor(-rect.top / rowH) - OVERSCAN));
    const r1 = Math.min(rows, Math.max(r0 + 1, Math.ceil((view - rect.top) / rowH) + OVERSCAN));
    show(r0 * cols, Math.min(items.length, r1 * cols));
    pad(top, r0);
    if (r1 < rows) { if (!bottom.isConnected) el.append(bottom); pad(bottom, rows - r1); } else bottom.remove();
    // Card height follows the width (square previews): measure again and settle on the next frame.
    const before = rowH;
    measure();
    if (Math.abs(rowH - before) > 1) schedule();
    if (!done && !loading && r1 >= rows - OVERSCAN) loadMore();
  }

  async function loadMore() {
    loading = true;
    try {
      const next = await more();
      if (!alive) return;
      if (next?.length) items = items.concat(next); else done = true;
    } catch { done = true; } finally { loading = false; }
    schedule();
  }

  function schedule() { if (!frame && alive) frame = requestAnimationFrame(update); }
  const resize = new ResizeObserver(() => { measure(); schedule(); });
  resize.observe(el);
  window.addEventListener('scroll', schedule, { passive: true, capture: true });
  window.addEventListener('resize', schedule, { passive: true });

  return {
    /** Replaces the list. `more` pages continue after it until they return nothing. */
    set(list, { complete = !more } = {}) {
      const old = items;
      items = list.slice();
      done = complete;
      // Live updates (a heartbeat, a sale) re-send the whole list: keep the cards on screen, redraw only the ones whose
      // data changed, and keep their previews running (no reload = no flicker).
      if (!nodes.size || !el.isConnected) {
        for (const node of nodes.values()) node.remove();
        nodes.clear(); a = b = 0; rowH = 0;
        el.replaceChildren();
        update();
        return;
      }
      // One pass over all changed cards, so a preview that moved to another position (a sale shifts the rest) is
      // reused too.
      const gone = [], fresh = [];
      for (const [i, node] of nodes) {
        if (i >= items.length) { gone.push(node); nodes.delete(i); continue; }
        if (same(old[i], items[i])) continue;
        const n = render(items[i], i);
        node.after(n); nodes.set(i, n); gone.push(node); fresh.push(n);
      }
      keepArt(gone, fresh);
      schedule();
    },
    /** Renders the visible rows again (state such as "in cart" changed). */
    repaint() {
      for (const [i, node] of nodes) nodes.set(i, swap(node, render(items[i], i)));
    },
    items: () => items,
    destroy() {
      alive = false;
      if (frame) cancelAnimationFrame(frame);
      resize.disconnect();
      window.removeEventListener('scroll', schedule, { capture: true });
      window.removeEventListener('resize', schedule);
    },
  };
}
