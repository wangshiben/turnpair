// SPDX-License-Identifier: MIT
// 导出主仓库和子模块固定提交的源码，排除工作区改动、凭据、构建产物及 Git 元数据。
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { prepareSourceDistribution } from './source-profile.mjs';

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], {
  encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
});

export async function exportSource(root = projectRoot, output) {
  root = path.resolve(root);
  const revision = git(root, 'rev-parse', 'HEAD').trim();
  const name = `rdp-forward-source-${revision.slice(0, 12)}`;
  output = path.resolve(output || path.join(root, '.local/releases', name + '.tar.gz'));
  await fs.mkdir(path.dirname(output), { recursive: true });
  const temporary = await fs.mkdtemp(path.join(path.dirname(output), '.source-export-'));
  const revisions = {};
  try {
    async function archive(repository, commit, relative = '') {
      const destination = path.join(temporary, name, relative);
      await fs.mkdir(destination, { recursive: true });
      const archiveFile = path.join(temporary, 'part.tar');
      git(repository, '-c', 'core.autocrlf=false', 'archive', '--format=tar', `--output=${archiveFile}`, commit);
      execFileSync('tar', ['-xf', archiveFile, '-C', destination]);
      revisions[relative || '.'] = commit;
      for (const entry of git(repository, 'ls-tree', '-rz', commit).split('\0')) {
        const submodule = entry.match(/^160000 commit ([a-f0-9]+)\t(.+)$/s);
        if (!submodule) continue;
        const [, pinned, directory] = submodule;
        const checkout = path.join(repository, directory);
        // 子模块未初始化时，Git 可能会向上找到父仓库。
        const top = git(checkout, 'rev-parse', '--show-toplevel').trim();
        if (path.resolve(top) !== path.resolve(checkout)) {
          throw new Error(`Initialize ${directory}: git submodule update --init --recursive`);
        }
        await archive(checkout, pinned, path.posix.join(relative, directory));
      }
    }
    await archive(root, revision);
    await prepareSourceDistribution(path.join(temporary, name));
    await fs.writeFile(path.join(temporary, name, 'SOURCE-REVISIONS.json'), JSON.stringify(revisions, null, 2) + '\n');
    execFileSync('tar', ['-czf', path.join(temporary, 'source.tar.gz'), '-C', temporary, name]);
    await fs.rename(path.join(temporary, 'source.tar.gz'), output);
    return { output, revisions };
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await exportSource(projectRoot, process.argv[2]), null, 2));
}
