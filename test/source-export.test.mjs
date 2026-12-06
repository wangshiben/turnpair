import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { exportSource } from '../scripts/export-source.mjs';
import { includeSourcePath } from '../scripts/source-profile.mjs';

test('source export contains pinned component code, excludes worktree changes and records revisions', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'source-export-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const git = (directory, ...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
  const init = directory => {
    git(directory, 'init', '-q');
    git(directory, 'config', 'user.name', 'Export test');
    git(directory, 'config', 'user.email', 'test@example.invalid');
    git(directory, 'config', 'core.autocrlf', 'true');
  };
  init(root);
  const component = path.join(root, 'native/component');
  await fs.mkdir(component, { recursive: true });
  init(component);
  await fs.writeFile(path.join(component, 'source.c'), 'pinned code\n');
  await fs.writeFile(path.join(component, 'LICENSE'), 'component MIT notice\n');
  git(component, 'add', 'source.c', 'LICENSE');
  git(component, 'commit', '-qm', 'Pinned source');
  const pinned = git(component, 'rev-parse', 'HEAD');
  await fs.writeFile(path.join(root, 'app.js'), '// 网关\n');
  for (const file of ['patches/moonlight-web/old.patch', 'packaging/moonlight/old.txt',
    'scripts/prepare-video.mjs', 'scripts/pair-windows-video.mjs']) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), 'historical fixture\n');
  }
  await fs.writeFile(path.join(root, 'LICENSE'), 'original Apache notice\n');
  await fs.writeFile(path.join(root, 'NOTICE'), 'project attribution\n');
  await fs.writeFile(path.join(root, 'LICENSE_SCOPE.md'), 'MIT exceptions and third-party boundaries\n');
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: {
    start: 'node app.js', 'video:prepare:legacy': 'node scripts/prepare-video.mjs',
    'video:pair': 'node scripts/pair-windows-video.mjs',
  } }));
  git(root, 'add', 'app.js', 'LICENSE', 'NOTICE', 'LICENSE_SCOPE.md', 'package.json', 'patches', 'packaging', 'scripts');
  git(root, 'update-index', '--add', '--cacheinfo', `160000,${pinned},native/component`);
  git(root, 'commit', '-qm', 'Pin component');
  await fs.writeFile(path.join(root, '.env'), 'PRIVATE_MARKER');
  await fs.writeFile(path.join(component, 'source.c'), 'newer code\n');
  git(component, 'commit', '-qam', 'Unpinned change');

  const result = await exportSource(root);
  const unpacked = path.join(root, 'unpacked');
  await fs.mkdir(unpacked);
  execFileSync('tar', ['-xzf', result.output, '-C', unpacked]);
  const [folder] = await fs.readdir(unpacked);
  const source = path.join(unpacked, folder);
  assert.equal(await fs.readFile(path.join(source, 'native/component/source.c'), 'utf8'), 'pinned code\n');
  assert.equal(await fs.readFile(path.join(source, 'app.js'), 'utf8'), '// 网关\n');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(source, 'SOURCE-REVISIONS.json'))), result.revisions);
  assert.equal(result.revisions['native/component'], pinned);
  assert.equal(await fs.readFile(path.join(source, 'native/component/LICENSE'), 'utf8'), 'component MIT notice\n');
  assert.equal(await fs.readFile(path.join(source, 'LICENSE'), 'utf8'), 'original Apache notice\n');
  assert.equal(await fs.readFile(path.join(source, 'NOTICE'), 'utf8'), 'project attribution\n');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(source, 'package.json'))).scripts, { start: 'node app.js' });
  assert.equal(JSON.parse(await fs.readFile(path.join(source, 'SOURCE-DISTRIBUTION.json'))).dependenciesBundled, false);
  for (const file of ['.env', '.git', 'native/component/.git', 'patches', 'packaging/moonlight',
    'scripts/prepare-video.mjs', 'scripts/pair-windows-video.mjs']) {
    await assert.rejects(fs.stat(path.join(source, file)), { code: 'ENOENT' });
  }
  await fs.access(path.join(root, 'patches/moonlight-web/old.patch'));
  await fs.rm(component, { recursive: true });
  await fs.mkdir(component);
  await assert.rejects(exportSource(root), /git submodule update --init --recursive/);
});

test('distribution copy filters work with Windows and POSIX paths and preserve component notices', () => {
  for (const file of ['patches/moonlight-web/old.patch', 'packaging/moonlight/old.txt',
    'scripts/deploy-windows-video.mjs', 'native/rtc/.git', 'native/rtc/.local/runtime/media-rtc',
    'native/rtc/node_modules/fixture/index.js']) {
    assert.equal(includeSourcePath(file), false, file);
    assert.equal(includeSourcePath(file.replaceAll('/', '\\')), false, file);
  }
  for (const file of ['LICENSE', 'NOTICE', 'licenses/source/canvas-mpl/fixture.crate',
    'native/rtc/LICENSE', 'native/rtc/licenses/fixture__LICENSE.txt', 'scripts/deploy-native-video.mjs']) {
    assert.equal(includeSourcePath(file), true, file);
    assert.equal(includeSourcePath(file.replaceAll('/', '\\')), true, file);
  }
});
