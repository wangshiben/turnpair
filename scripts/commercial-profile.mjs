// SPDX-License-Identifier: MIT
// 仅处理分发副本，避免修改运行中的 node_modules。
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pinWindowsServiceModule } from './mesh-entry.mjs';

export const excludedMeshPaths = ['rdp', 'public/mstsc', 'public/novnc'];
const pinnedAssetNotices = [{
  asset: 'public/scripts/xterm-addon-image.js',
  // MeshCentral 1.3.2 随包提供 npm 的 0.9.0 版本，使用 LF 换行。
  sha256: '1f28c132c9c43e7d649d49e5acddad63660291296855bed59511e60a0558b61e',
  attachment: 'public/scripts/addon-image.js.LICENSE.txt',
  source: 'xterm-addon-image-0.9.0-MIT.txt'
}];

export async function installPinnedAssetNotices(directory, repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')) {
  const installed = [];
  for (const item of pinnedAssetNotices) {
    const assetPath = path.join(directory, item.asset);
    const bytes = await fs.readFile(assetPath).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (!bytes) continue;
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== item.sha256) throw new Error(`Bundled browser asset changed; review its license before distribution: ${item.asset}`);
    const attachmentPath = path.join(directory, item.attachment);
    const notice = await fs.readFile(path.join(repositoryRoot, 'licenses', item.source));
    const existing = await fs.readFile(attachmentPath).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
    if (existing && !existing.equals(notice)) throw new Error(`Conflicting bundled browser license notice: ${item.attachment}`);
    if (!existing) await fs.writeFile(attachmentPath, notice, { flag: 'wx' });
    installed.push({ asset: item.asset, assetSha256: actual, attachment: item.attachment,
      noticeSha256: createHash('sha256').update(notice).digest('hex'), source: item.source, upstream: '@xterm/addon-image@0.9.0' });
  }
  return installed;
}
export function disableOptionalRemoteProtocols(config) {
  config.settings ||= {};
  config.settings.selfUpdate = false;
  for (const domain of Object.values(config.domains || {})) {
    domain.mstsc = false;
    domain.novnc = false;
  }
  return config;
}
async function files(directory) {
  const output = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) output.push(...await files(file));
    else if (entry.isFile()) output.push(file);
  }
  return output;
}
export async function isolateMeshDistribution(directory) {
  const pkg = JSON.parse(await fs.readFile(path.join(directory, 'package.json')));
  if (pkg.name !== 'meshcentral' || pkg.version !== '1.3.2') throw new Error('Re-audit the MeshCentral profile before changing its pinned version');
  for (const item of excludedMeshPaths) await fs.rm(path.join(directory, item), { recursive: true, force: true });
  const changed = [];
  for (const file of await files(path.join(directory, 'views'))) {
    if (!file.endsWith('.handlebars')) continue;
    if (/^(mstsc|novnc)(?:[-_.]|$)/.test(path.basename(file))) {
      await fs.rm(file); changed.push(path.relative(directory, file) + ' (removed)'); continue;
    }
    const original = await fs.readFile(file, 'utf8');
    const updated = original.replace(/<script\b[^>]*\bsrc\s*=\s*["'][^"']*(?:mstsc|novnc)\/[^"']*["'][^>]*>\s*<\/script>/gi, '');
    if (updated !== original) {
      await fs.writeFile(file, '<!-- 共享桌面已移除可选的 RDP/VNC 脚本引用。 -->\n' + updated);
      changed.push(path.relative(directory, file));
    }
  }
  const main = path.join(directory, 'meshcentral.js');
  const original = await fs.readFile(main, 'utf8');
  const pattern = /var mstsc = true;\s*try \{ require\('\.\/rdp'\) \} catch \(ex\) \{ mstsc = false; \}/;
  if (!pattern.test(original)) throw new Error('MeshCentral RDP feature detection changed; re-audit required');
  const installer = /function InstallModuleEx\(modulenames, args, func\) \{[\s\S]*?\r?\n\}(?=\r?\n\r?\n\/\/ Detect CTRL-C)/;
  if (!installer.test(original)) throw new Error('MeshCentral runtime installer changed; re-audit required');
  const isolated = original.replace(pattern, '// 共享桌面已排除使用 GPL 许可的 RDP 模块。\n        var mstsc = false;')
    .replace(installer, `// 共享桌面候选包中的依赖已锁定版本。
function InstallModuleEx(modulenames) {
    throw new Error('Missing candidate dependencies: ' + modulenames.join(', ') + '. Rebuild and audit the distribution.');
}`);
  await fs.writeFile(main, pinWindowsServiceModule(isolated));
  changed.push('meshcentral.js');
  const report = { upstream: `${pkg.name}@${pkg.version}`, excluded: excludedMeshPaths, modified: changed,
    reason: 'Shared Desktop uses Apache-2.0 MeshAgent KVM, not the optional GPL RDP or MPL noVNC implementations.' };
  await fs.writeFile(path.join(directory, 'SHARED-DESKTOP-MODIFICATIONS.json'), JSON.stringify(report, null, 2) + '\n');
  return report;
}
