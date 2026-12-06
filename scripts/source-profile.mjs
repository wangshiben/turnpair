// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs/promises';
import path from 'node:path';

// 源码包与安装候选共用排除规则，避免 Windows 路径分隔符使历史内容漏入发布包。
export const excludedLegacyPaths = Object.freeze([
  'patches',
  'packaging/moonlight',
  'scripts/prepare-video.mjs',
  'scripts/deploy-windows-video.mjs',
  'scripts/pair-windows-video.mjs',
  'scripts/install-video-service.mjs',
  'scripts/diagnose-video.mjs',
]);

export function includeSourcePath(relative) {
  const normalized = relative.replaceAll('\\', '/');
  const parts = normalized.split('/');
  if (parts.some((part) => ['.git', '.local', 'node_modules'].includes(part))) return false;
  return !excludedLegacyPaths.some((item) => normalized === item || normalized.startsWith(item + '/'));
}

export function sourcePackageManifest(pkg) {
  const scripts = Object.fromEntries(
    Object.entries(pkg.scripts || {}).filter(
      ([name, command]) =>
        !name.includes('legacy') && !excludedLegacyPaths.some((item) => command.includes(item))
    )
  );
  return { ...pkg, scripts };
}

export async function prepareSourceDistribution(directory) {
  for (const relative of excludedLegacyPaths) {
    await fs.rm(path.join(directory, relative), { recursive: true, force: true });
  }
  const manifest = path.join(directory, 'package.json');
  const content = await fs.readFile(manifest, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (content !== null) {
    await fs.writeFile(
      manifest,
      JSON.stringify(sourcePackageManifest(JSON.parse(content)), null, 2) + '\n'
    );
  }
  await fs.writeFile(
    path.join(directory, 'SOURCE-DISTRIBUTION.json'),
    JSON.stringify(
      {
        profile: 'source-only',
        excluded: excludedLegacyPaths,
        dependenciesBundled: false,
        licenseScope:
          'Original source only; preserve file-specific and component licenses. See LICENSE_SCOPE.md.',
      },
      null,
      2
    ) + '\n'
  );
}
