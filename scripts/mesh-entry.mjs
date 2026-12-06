// SPDX-License-Identifier: MIT
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

export const windowsEntryCopy = 'shared-desktop-entry.cjs';
const require = createRequire(import.meta.url);
const upstreamPin = "modules.push('node-windows@0.1.14')";
const lockedVersion = require('../package.json').dependencies['node-windows'];
const lockedPin = `modules.push('node-windows@${lockedVersion}')`;

export function pinWindowsServiceModule(source) {
  if (source.includes(lockedPin)) return source;
  if (!source.includes(upstreamPin)) throw new Error('MeshCentral Windows dependency check changed; review the startup profile.');
  return source.replace(upstreamPin, lockedPin + ' /* 共享桌面安全更新 */');
}

// MeshCentral 相对入口定位资源，并用 argv[1] 重新启动。保留上游文件原样，让父子进程使用同一固定版本。
export async function meshEntry() {
  const entry = require.resolve('meshcentral');
  if (process.platform !== 'win32') return entry;
  const original = await fs.readFile(entry, 'utf8');
  const updated = pinWindowsServiceModule(original);
  if (original === updated) return entry;
  const copy = path.join(path.dirname(entry), windowsEntryCopy);
  const existing = await fs.readFile(copy, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (existing === updated) return copy;
  const temporary = copy + '.' + randomUUID();
  try {
    await fs.writeFile(temporary, updated, { flag: 'wx' });
    await fs.rename(temporary, copy);
  } finally { await fs.rm(temporary, { force: true }); }
  return copy;
}
