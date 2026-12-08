// Shared UI pieces: tooltips, modal, drawer, toast, copy, price, badges.
import { h, icon, mount } from './dom.js';
import { btc, sats, seen, usd } from './fmt.js';

// ---------- tooltips: any element with data-tip (hover, focus, tap) ----------
let bubble, bubbleFor;
function showTip(el) {
  const text = el.dataset.tip;
  if (!text) return;
  if (!bubble) { bubble = h('div.bubble', { role: 'tooltip' }); document.body.append(bubble); }
  bubble.textContent = text;
  bubble.classList.add('on');
  bubbleFor = el;
  const r = el.getBoundingClientRect();
  const bw = bubble.offsetWidth, bh = bubble.offsetHeight, vw = document.documentElement.clientWidth;
  let x = r.left + r.width / 2 - bw / 2;
  x = Math.max(8, Math.min(vw - bw - 8, x));
  let y = r.top - bh - 8, below = false;
  if (y < 8) { y = r.bottom + 8; below = true; }
  bubble.style.left = x + 'px';
  bubble.style.top = y + 'px';
  bubble.classList.toggle('below', below);
  bubble.style.setProperty('--ax', Math.max(10, Math.min(bw - 10, r.left + r.width / 2 - x)) + 'px');
}
function hideTip() { bubble?.classList.remove('on'); bubbleFor = null; }

export function initTips() {
  const find = (t) => t instanceof Element ? t.closest('[data-tip]') : null;
  document.addEventListener('pointerover', (e) => { if (e.pointerType === 'mouse') { const el = find(e.target); if (el) showTip(el); } });
  document.addEventListener('pointerout', (e) => { if (e.pointerType === 'mouse' && find(e.target) && !find(e.relatedTarget)) hideTip(); });
  document.addEventListener('focusin', (e) => { const el = find(e.target); if (el) showTip(el); });
  document.addEventListener('focusout', hideTip);
  document.addEventListener('click', (e) => {
    const el = find(e.target);
    if (el && el.classList.contains('tip')) { e.preventDefault(); e.stopPropagation(); bubbleFor === el ? hideTip() : showTip(el); }
    else if (!el) hideTip();
  }, true);
  window.addEventListener('scroll', hideTip, true);
}

// The small "i" that carries extra detail.
export const tip = (text) => h('button.tip', { type: 'button', tip: text, 'aria-label': 'More info' }, 'i');

// ---------- price ----------
export function price(n, { cls = '', big = false } = {}) {
  const dollars = usd(n);
  return h('span.price' + (big ? '.big' : '') + (cls ? '.' + cls : ''), { tip: n != null ? sats(n) : null },
    btc(n), h('span.unit', ' BTC'), dollars ? h('span.usd', dollars) : null);
}

// ---------- seller presence ----------
export function presence(seller, { full = true } = {}) {
  if (!seller) return null;
  const on = seller.online;
  const label = on ? (seller.busy ? 'being bought' : 'online') : 'offline';
  const tipText = on
    ? (seller.busy ? 'Someone is buying this right now. It’s for sale again if their purchase doesn’t go through.' : 'Seller’s app is running, so you can buy now.')
    : 'Seller’s app is not running. You can buy once it’s back.';
  return h('span.presence.' + (on ? (seller.busy ? 'busy' : 'on') : 'off'), { tip: tipText },
    h('span.dot'), full ? `${label}${on && seller.seenSec != null ? ' · ' + seen(seller.seenSec) : ''}` : null);
}

// ---------- verified badge ----------
const BADGE = {
  onchain: ['shield', 'On-chain collection: items are children of the collection’s parent inscription.'],
  curated: ['star', 'Curated: listed by the market’s signed collection list.'],
  rule: ['rule', 'Rule collection: membership follows a simple rule, e.g. inscription number.'],
};
export function badge(v) {
  const b = BADGE[v];
  if (!b) return null;
  return h('span.vbadge.' + v, { tip: b[1], tabindex: 0 }, icon(b[0]));
}

// ---------- toast ----------
let toastBox;
export function toast(msg, kind = 'ok') {
  if (!toastBox) { toastBox = h('div.toasts'); document.body.append(toastBox); }
  const t = h('div.toast.' + kind, icon(kind === 'bad' ? 'info' : 'check'), h('span', msg));
  toastBox.append(t);
  setTimeout(() => t.classList.add('out'), 3200);
  setTimeout(() => t.remove(), 3600);
}

// ---------- overlay: modal (centered, sheet on phones) and drawer (right) ----------
const stack = [];
export function overlay({ kind = 'modal', title, body, foot, wide = false, onClose } = {}) {
  const close = () => {
    root.classList.add('out');
    setTimeout(() => root.remove(), 160);
    const i = stack.indexOf(api);
    if (i >= 0) stack.splice(i, 1);
    onClose?.();
  };
  const head = h('div.ov-head', h('h2', title), h('button.ib', { type: 'button', onclick: close, 'aria-label': 'Close' }, icon('close')));
  const bodyEl = h('div.ov-body', body);
  const footEl = h('div.ov-foot', foot);
  const panel = h(`div.${kind}${wide ? '.wide' : ''}`, { role: 'dialog', 'aria-modal': 'true', 'aria-label': typeof title === 'string' ? title : '' }, head, bodyEl, foot ? footEl : null);
  const root = h('div.ov', { onmousedown: (e) => { if (e.target === root) close(); } }, panel);
  document.body.append(root);
  const api = {
    close, root, panel,
    setBody: (...k) => mount(bodyEl, ...k.flat().filter(Boolean)),
    setFoot: (...k) => { mount(footEl, ...k.flat().filter(Boolean)); if (!footEl.parentNode) panel.append(footEl); },
    setTitle: (t) => mount(head.firstChild, t),
  };
  stack.push(api);
  requestAnimationFrame(() => root.classList.add('on'));
  return api;
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && stack.length) stack[stack.length - 1].close(); });

export function confirmBox({ title, text, ok = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    let done = false;
    const m = overlay({
      title, body: h('p.lead', text),
      foot: [
        h('button.btn.sec', { type: 'button', onclick: () => { done = true; m.close(); resolve(false); } }, 'Cancel'),
        h('button.btn' + (danger ? '.warn' : '.pri'), { type: 'button', onclick: () => { done = true; m.close(); resolve(true); } }, ok),
      ],
      onClose: () => { if (!done) resolve(false); },
    });
  });
}

// ---------- copy (AgentHub iframes have no Clipboard API) ----------
export async function copy(text) {
  try {
    if (navigator.clipboard && window.isSecureContext && window.top === window) { await navigator.clipboard.writeText(text); toast('Copied'); return true; }
  } catch { /* fall through */ }
  const inp = h('input.offscreen', { value: text, readOnly: true });
  document.body.append(inp);
  inp.select();
  inp.setSelectionRange(0, text.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  inp.remove();
  toast(ok ? 'Copied' : 'Select and copy the text', ok ? 'ok' : 'bad');
  return ok;
}

export function copyField(text, label) {
  const inp = h('input.mono', { value: text, readOnly: true, onfocus: (e) => e.target.select(), 'aria-label': label || 'Address' });
  return h('div.field.copyfield', inp, h('button.ib', { type: 'button', onclick: () => copy(text), 'aria-label': 'Copy', tip: 'Copy' }, icon('copy')));
}

export function seg(options, value, onChange, cls = '') {
  const el = h('div.seg' + (cls ? '.' + cls : ''), { role: 'tablist' });
  for (const [v, label] of options) {
    el.append(h('button' + (v === value ? '.on' : ''), { type: 'button', role: 'tab', 'aria-selected': String(v === value), onclick: () => { if (v !== value) onChange(v); } }, label));
  }
  return el;
}

export function sw(on, onChange, label) {
  const b = h('button.switch' + (on ? '.on' : ''), { type: 'button', role: 'switch', 'aria-checked': String(on), 'aria-label': label, onclick: () => onChange(!on) });
  return b;
}

export const spinner = () => h('span.spin', { 'aria-hidden': 'true' });

export function empty(text, action) { return h('div.empty', h('p', text), action || null); }

export function skeletonRows(n = 6, cls = 'sk-row') { return Array.from({ length: n }, () => h('div.' + cls)); }
