// Local app API (docs/API.md). Same-origin only. ?mock=1 swaps in the in-browser fake (mock.js).

export const params = new URLSearchParams(location.search);
export const isMock = params.get('mock') === '1';

let mock = null;
async function getMock() {
  if (!mock) mock = await import('./mock.js');
  return mock;
}

export class ApiError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

async function post(path, body) {
  const r = await fetch(path, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
  });
  let j;
  try { j = await r.json(); } catch { throw new ApiError('http_' + r.status, `The app answered ${r.status}`); }
  if (!j.ok) {
    if (j.error?.code === 'unauthorized') window.dispatchEvent(new CustomEvent('qord:unauthorized'));
    throw new ApiError(j.error?.code || 'error', j.error?.message);
  }
  return j.data;
}

export async function tool(name, args = {}) {
  if (isMock) return (await getMock()).tool(name, args);
  return post(`/api/v1/tools/${encodeURIComponent(name)}`, args);
}

export async function status() {
  if (isMock) return (await getMock()).tool('status', {});
  const r = await fetch('/api/v1/status', { credentials: 'same-origin' });
  const j = await r.json();
  if (!j.ok) {
    if (j.error?.code === 'unauthorized') window.dispatchEvent(new CustomEvent('qord:unauthorized'));
    throw new ApiError(j.error?.code, j.error?.message);
  }
  return j.data;
}

// onChange({areas, revision}); onState(connected:boolean). Returns stop().
export function events(onChange, onState = () => {}) {
  if (isMock) {
    let off = () => {};
    getMock().then((m) => { off = m.subscribe(onChange); onState(true); });
    return () => off();
  }
  let es, retry, stopped = false;
  const open = () => {
    es = new EventSource('/api/v1/events', { withCredentials: true });
    es.addEventListener('open', () => onState(true));
    es.addEventListener('change', (e) => { try { onChange(JSON.parse(e.data)); } catch { /* ignore */ } });
    es.addEventListener('error', () => {
      onState(false);
      es.close();
      if (!stopped) retry = setTimeout(open, 3000);
    });
  };
  open();
  return () => { stopped = true; clearTimeout(retry); es?.close(); };
}

// The page is opened as /#ticket=<t>: trade it for a session cookie, then drop the hash.
export async function ticketLogin() {
  const m = location.hash.match(/ticket=([^&]+)/);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search + '#/');
  if (isMock) return;
  await post('/api/v1/session', { ticket: decodeURIComponent(m[1]) });
}

// AgentHub frame → open the same origin in a real tab with a fresh one-time ticket.
export async function openInTab() {
  let url;
  if (isMock) url = location.origin + location.pathname + '?mock=1' + location.hash;
  else {
    // src/server.js mints tickets at /api/v1/ticket (the brief said /api/v1/session/ticket)
    try { url = (await post('/api/v1/ticket', {})).url; } catch (e) { if (e.code !== 'not_found') throw e; url = (await post('/api/v1/session/ticket', {})).url; }
  }
  window.open(url, '_blank', 'noopener');
}
