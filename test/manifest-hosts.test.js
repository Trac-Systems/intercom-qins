import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// AgentHub reviews fail on any host the app contacts but does not declare (0.1.0 missed inscriber.trac.network).
const root = new URL('..', import.meta.url).pathname;
const files = dir => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path) : path.endsWith('.js') ? [path] : [];
});

test('every host in the app source is declared in agenthub.json permissions.network', () => {
  const declared = new Set(JSON.parse(readFileSync(join(root, 'agenthub.json'), 'utf8')).permissions.network);
  const dirs = ['src', 'bin', ...readdirSync(join(root, 'packages')).map(p => join('packages', p, 'src'))];
  const missing = new Set();
  for (const dir of dirs) for (const file of files(join(root, dir))) {
    for (const [, host] of readFileSync(file, 'utf8').matchAll(/https?:\/\/([a-zA-Z0-9.-]+)/gu)) {
      if (host === '127.0.0.1' || host === 'localhost') continue;
      const wild = [...declared].some(d => d.startsWith('*.') && host.endsWith(d.slice(1)) && host.split('.').length === d.split('.').length);
      if (!declared.has(host) && !wild) missing.add(host + ' (' + file.slice(root.length) + ')');
    }
  }
  assert.deepEqual([...missing], []);
});
