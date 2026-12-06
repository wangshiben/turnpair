// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { installPinnedAssetNotices, isolateMeshDistribution, disableOptionalRemoteProtocols } from '../scripts/commercial-profile.mjs';

test('distribution profile removes GPL runtime and every translated script include without touching upstream installation', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mesh-license-profile-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const require = createRequire(import.meta.url), upstream = path.dirname(require.resolve('meshcentral'));
  for (const file of ['package.json', 'meshcentral.js', 'views']) await fs.cp(path.join(upstream, file), path.join(directory, file), { recursive: true });
  for (const file of ['rdp', 'public/mstsc', 'public/novnc']) await fs.mkdir(path.join(directory, file), { recursive: true });
  const report = await isolateMeshDistribution(directory);
  assert(report.modified.length > 30, 'includes translated/minified management views');
  for (const file of report.excluded) await assert.rejects(fs.access(path.join(directory, file)));
  const entry = await fs.readFile(path.join(directory, 'meshcentral.js'), 'utf8');
  assert(!/try \{ require\('\.\/rdp'\)/.test(entry));
  const pinnedVersion = require('../package.json').dependencies['node-windows'];
  assert(entry.includes(`modules.push('node-windows@${pinnedVersion}')`));
  assert(entry.includes("throw new Error('Missing candidate dependencies:"));
  for (const file of report.modified.filter(f => f.endsWith('.handlebars'))) {
    const content = await fs.readFile(path.join(directory, file), 'utf8');
    assert(!/<script\b[^>]*\bsrc\s*=\s*["'][^"']*(?:mstsc|novnc)\//i.test(content), file);
  }
  await fs.access(path.join(upstream, 'rdp/index.js'));
  await fs.mkdir(path.join(directory, 'public/scripts'), { recursive: true });
  await fs.copyFile(path.join(upstream, 'public/scripts/xterm-addon-image.js'), path.join(directory, 'public/scripts/xterm-addon-image.js'));
  const notices = await installPinnedAssetNotices(directory);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].upstream, '@xterm/addon-image@0.9.0');
  await fs.access(path.join(directory, 'public/scripts/addon-image.js.LICENSE.txt'));
  await fs.appendFile(path.join(directory, 'public/scripts/xterm-addon-image.js'), '\nchanged');
  await assert.rejects(installPinnedAssetNotices(directory), /asset changed; review its license/);
  const config = { settings: { selfUpdate: true }, domains: { '': { mstsc: true }, tenant: { novnc: true } } };
  disableOptionalRemoteProtocols(config);
  assert.equal(config.settings.selfUpdate, false);
  for (const d of Object.values(config.domains)) { assert.equal(d.mstsc, false); assert.equal(d.novnc, false); }
});
