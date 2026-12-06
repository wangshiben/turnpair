// SPDX-License-Identifier: MIT
// 构建供审核的候选包，发布仍需单独审批。
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installPinnedAssetNotices, isolateMeshDistribution } from './commercial-profile.mjs';
import { auditLicenses } from './license-audit.mjs';
import { windowsEntryCopy } from './mesh-entry.mjs';
import { includeSourcePath, sourcePackageManifest } from './source-profile.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const parent = path.join(root, '.local');
await fs.mkdir(parent, { recursive: true });
const temporary = await fs.mkdtemp(path.join(parent, '.commercial-build-'));
const target = path.join(parent, 'commercial-candidate');
try {
  for (const item of ['src', 'public', 'scripts', 'native', 'packaging', 'examples', 'docs', 'licenses', 'LICENSE', 'LICENSE_SCOPE.md', 'NOTICE', 'README.md', 'THIRD_PARTY.md', '.env.example', 'package-lock.json']) {
    await fs.cp(path.join(root, item), path.join(temporary, item), { recursive: true,
      filter: source => includeSourcePath(path.relative(root, source)) });
  }
  const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json')));
  await fs.writeFile(path.join(temporary, 'package.json'), JSON.stringify(sourcePackageManifest(pkg), null, 2) + '\n');
  const lock = JSON.parse(await fs.readFile(path.join(root, 'package-lock.json')));
  // 只复制已安装的生产依赖树。排除 .local、凭据、日志、Agent 身份信息、开发工具、旧媒体组件和 GPL 补丁。
  for (const [relative, entry] of Object.entries(lock.packages)) {
    if (!relative || entry.dev) continue;
    const source = path.join(root, relative);
    if (!await fs.stat(source).catch(() => null)) { if (entry.optional) continue; throw new Error(`Run npm ci first: ${relative}`); }
    await fs.cp(source, path.join(temporary, relative), { recursive: true,
      filter: file => file === source || (path.basename(file) !== 'node_modules' && !path.basename(file).startsWith(windowsEntryCopy)) });
  }
  const isolation = await isolateMeshDistribution(path.join(temporary, 'node_modules/meshcentral'));
  const assetNotices = await installPinnedAssetNotices(path.join(temporary, 'node_modules/meshcentral'), root);
  const audit = await auditLicenses(temporary, path.join(temporary, 'third-party-notices'));
  await fs.writeFile(path.join(temporary, 'license-audit.json'), JSON.stringify(audit, null, 2) + '\n');
  await fs.writeFile(path.join(temporary, '.commercial-profile.json'), JSON.stringify({ isolation, assetNotices, releaseEligible: audit.releaseEligible }, null, 2));
  if (audit.blockers.length) throw new Error(`Distribution contains license blockers: ${audit.blockers.join('; ')}`);
  const previous = target + '.previous';
  await fs.rm(previous, { recursive: true, force: true });
  if (await fs.stat(target).catch(() => null)) await fs.rename(target, previous);
  await fs.rename(temporary, target);
  console.log(JSON.stringify({ directory: target, packages: audit.packages.length, excluded: isolation.excluded, releaseEligible: audit.releaseEligible,
    installedAssetNotices: assetNotices, pendingReleaseReviews: audit.releaseReviews, note: 'Candidate only; do not npm ci in this directory, which would restore excluded upstream modules.' }, null, 2));
} finally { await fs.rm(temporary, { recursive: true, force: true }); }
