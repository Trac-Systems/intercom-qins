import { join } from 'node:path';
import { readJson, writeJson } from './files.js';

export function readSettings(dataDir) {
  try { return readJson(join(dataDir, 'settings.json'), 4 << 20) ?? {}; }
  catch { return {}; }
}

export function updateSettings(dataDir, changes) {
  writeJson(join(dataDir, 'settings.json'), { ...readSettings(dataDir), ...changes });
}

export function homeRouterSetting(dataDir, enable) {
  const saved = readSettings(dataDir).homeRouter;
  if (enable !== undefined && enable !== saved) updateSettings(dataDir, { homeRouter: enable });
  return { homeRouter: (enable ?? saved) === true, appliesAfterRestart: true };
}
