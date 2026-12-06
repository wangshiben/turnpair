// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { auditLicenses, auditNativeSbom, verifyMplSourceArchives } from '../scripts/license-audit.mjs';

test('RTC notices retain their manifest hashes when packaged on Windows', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rtc-notices-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'native/rtc/licenses');
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(root, 'package-lock.json'), JSON.stringify({ packages: {} }));
  const file = path.join(directory, 'upstream__LICENSE.txt');
  const upstream = 'fixture notice\n';
  const notice = { File: path.basename(file), SHA256: createHash('sha256').update(upstream).digest('hex') };
  await fs.writeFile(path.join(directory, 'components.json'), JSON.stringify([{ Module: 'fixture', Notices: [notice] }]));
  await fs.writeFile(file, upstream);
  assert.deepEqual((await auditLicenses(root)).rtcNotices, { components: 1, verifiedFiles: 1 });
  await fs.writeFile(file, 'fixture notice\r\n');
  assert.match((await auditLicenses(root)).blockers.join('\n'), /mismatched RTC notice/);
});

async function nativeFixture(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'native-license-audit-'));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  const binary = Buffer.from('fixture native binary, not executable');
  await fs.writeFile(path.join(folder, 'test.node'), binary);
  return { folder, component: { type: 'file', name: 'test.node', hashes: [{ alg: 'SHA-256', content: createHash('sha256').update(binary).digest('hex') }] } };
}

test('native audit ties SBOM to installed bytes and rejects changed or unhashed binaries', async t => {
  const { folder, component } = await nativeFixture(t);
  const sbom = { components: [component] };
  const verified = await auditNativeSbom(folder, sbom);
  assert.equal(verified.binaries[0].verified, true);
  assert.equal(verified.blockers.length, 0);
  assert.equal(verified.missingLicenseMetadata.length, 0, 'file evidence has no software license declaration');
  await fs.appendFile(path.join(folder, 'test.node'), 'tampered');
  assert.match((await auditNativeSbom(folder, sbom)).blockers[0], /SHA-256 mismatch/);
  assert.equal((await auditNativeSbom(folder, { components: [] })).binaries[0].expectedSha256, null);
  assert.equal((await auditNativeSbom(folder, { components: [] })).blockers.length, 1);
});

test('native audit separates MPL source, LGPL linkage, missing metadata and GPL policy findings', async t => {
  const { folder, component } = await nativeFixture(t);
  const software = (name, id) => ({ type: 'library', name, version: '1.0', licenses: id ? [{ license: { id } }] : [] });
  const result = await auditNativeSbom(folder, { components: [component,
    software('covered', 'MPL-2.0'), software('linkage', 'LGPL-2.1-only'), software('unknown'),
    software('policy', 'GPL-3.0-only'), software('permissive', 'MIT')] });
  assert.deepEqual(result.mpl.map(c => c.name), ['covered']);
  assert.deepEqual(result.lgpl.map(c => c.name), ['linkage']);
  assert.deepEqual(result.missingLicenseMetadata.map(c => c.name), ['unknown']);
  assert.equal(result.blockers.length, 1);
  assert.match(result.blockers[0], /policy@1.0/);
});

test('MPL source delivery requires the exact SBOM-pinned archive and license text', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mpl-source-audit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = Buffer.from('exact source archive fixture');
  const component = { name: 'covered-crate', version: '1.2.3', licenses: [{ expression: 'MPL-2.0' }],
    hashes: [{ alg: 'SHA-256', content: createHash('sha256').update(source).digest('hex') }] };
  const archive = path.join(root, 'licenses/source/canvas-mpl/covered-crate-1.2.3.crate');
  await fs.mkdir(path.dirname(archive), { recursive: true });
  await fs.mkdir(path.join(root, 'licenses'), { recursive: true });
  await fs.writeFile(path.join(root, 'licenses/MPL-2.0.txt'), 'Mozilla Public License Version 2.0');
  await fs.writeFile(archive, source);
  const valid = await verifyMplSourceArchives(root, [component]);
  assert.equal(valid.verified, true);
  await fs.appendFile(archive, 'changed');
  const changed = await verifyMplSourceArchives(root, [component]);
  assert.equal(changed.verified, false);
  assert.equal(changed.sources[0].verified, false);
});

test('package MIT alone cannot clear missing bundled browser notices', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bundled-license-audit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'node_modules/meshcentral');
  await fs.mkdir(path.join(folder, 'public/scripts'), { recursive: true });
  await fs.writeFile(path.join(root, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/meshcentral': {} } }));
  await fs.writeFile(path.join(folder, 'package.json'), JSON.stringify({ name: 'meshcentral', version: '1.3.1', license: 'Apache-2.0' }));
  await fs.writeFile(path.join(folder, 'SHARED-DESKTOP-MODIFICATIONS.json'), '{}');
  await fs.writeFile(path.join(folder, 'public/scripts/image.js'), '/*! For license information please see addon-image.js.LICENSE.txt */');
  const before = await auditLicenses(root);
  assert.equal(before.packageAndNativePolicyChecksPassed, true);
  assert.equal(before.releaseEligible, false);
  assert.equal(before.bundledAssets[0].assets.length, 1);
  assert.equal(before.bundledAssets[0].missingLicenseAttachments.length, 1);
  assert(before.releaseReviews.some(r => r.includes('[LIC-04] Missing referenced')));
  await fs.writeFile(path.join(folder, 'public/scripts/addon-image.js.LICENSE.txt'), 'fixture notice');
  const after = await auditLicenses(root);
  assert.equal(after.bundledAssets[0].missingLicenseAttachments.length, 0);
  assert.equal(after.releaseEligible, false, 'adding one attachment does not complete manual asset/license review');
});
