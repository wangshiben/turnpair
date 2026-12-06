// SPDX-License-Identifier: MIT
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const allowed = new Set(['MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'BlueOak-1.0.0', 'Unlicense']);
const exists = file => fs.access(file).then(() => true, () => false);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export async function verifyMplSourceArchives(root, components) {
  const licenseText = path.join(root, 'licenses/MPL-2.0.txt');
  const hasLicenseText = await exists(licenseText) && /Mozilla Public License Version 2\.0/.test(await fs.readFile(licenseText, 'utf8'));
  const unique = new Map();
  for (const component of components) {
    if (!/MPL-2\.0/.test(JSON.stringify(component.licenses || []))) continue;
    unique.set(`${component.name}@${component.version || 'unknown'}`, component);
  }
  const sources = [];
  for (const component of unique.values()) {
    const relative = `licenses/source/canvas-mpl/${component.name}-${component.version}.crate`;
    const file = path.join(root, relative);
    const expected = component.hashes?.find(hash => hash.alg === 'SHA-256')?.content?.toLowerCase() || null;
    const bytes = await fs.readFile(file).catch(() => null);
    const actual = bytes ? sha256(bytes) : null;
    sources.push({ name: component.name, version: component.version, path: relative, expectedSha256: expected,
      sha256: actual, verified: !!expected && actual === expected });
  }
  return { licenseText: hasLicenseText, sources, verified: hasLicenseText && sources.length > 0 && sources.every(source => source.verified) };
}
async function inventory(directory, relative = '') {
  const result = [];
  for (const entry of (await fs.readdir(path.join(directory, relative), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.posix.join(relative, entry.name);
    if (entry.isDirectory()) result.push(...await inventory(directory, file));
    else if (entry.isFile()) {
      const bytes = await fs.readFile(path.join(directory, file));
      result.push({ path: file, bytes: bytes.length, sha256: sha256(bytes) });
    }
  }
  return result;
}

// SBOM 的许可证声明供审核时核对，发布仍需单独确认。
export async function auditNativeSbom(folder, sbom) {
  const components = (sbom.components || []).map(c => ({ type: c.type, name: c.name, version: c.version,
    purl: c.purl, licenses: c.licenses || [], hashes: c.hashes || [] }));
  const binaries = [], blockers = [];
  for (const file of (await fs.readdir(folder)).filter(f => f.endsWith('.node')).sort()) {
    const bytes = await fs.readFile(path.join(folder, file));
    const expected = components.find(c => c.type === 'file' && c.name === file)?.hashes.find(h => h.alg === 'SHA-256')?.content;
    const actual = sha256(bytes), verified = !!expected && actual === expected.toLowerCase();
    binaries.push({ file, bytes: bytes.length, sha256: actual, expectedSha256: expected || null, verified });
    if (!verified) blockers.push(`Native binary/SBOM SHA-256 mismatch or missing hash: ${file}`);
  }
  if (!binaries.length) blockers.push('Native package contains no .node binary to match against its SBOM');
  const software = components.filter(c => c.type !== 'file');
  const missingLicenseMetadata = software.filter(c => !c.licenses.length);
  const mpl = software.filter(c => /MPL-2\.0/.test(JSON.stringify(c.licenses)));
  const lgpl = software.filter(c => /LGPL/.test(JSON.stringify(c.licenses)));
  for (const c of software) if (/AGPL|(?<!L)GPL/.test(JSON.stringify(c.licenses))) {
    blockers.push(`Unreviewed GPL/AGPL native dependency: ${c.name}@${c.version || 'unknown'}: ${JSON.stringify(c.licenses)}`);
  }
  return { components, binaries, missingLicenseMetadata, mpl, lgpl, blockers };
}

export async function auditLicenses(root = process.cwd(), noticeDirectory) {
  root = path.resolve(root);
  const lock = JSON.parse(await fs.readFile(path.join(root, 'package-lock.json')));
  const packages = [], blockers = [], reviews = [], native = [], bundledAssets = [];
  const rtcDirectory = path.join(root, 'native/rtc');
  let rtcNotices = null;
  if (await exists(rtcDirectory)) {
    const directory = path.join(rtcDirectory, 'licenses');
    const components = JSON.parse(await fs.readFile(path.join(directory, 'components.json'), 'utf8'));
    if (!components.length) blockers.push('RTC notice manifest contains no components');
    let verifiedFiles = 0;
    for (const { Module, Notices } of components) {
      if (!Notices?.length) blockers.push(`RTC component has no notices: ${Module}`);
      for (const { File, SHA256 } of Notices || []) {
        if (!/^[a-z0-9._-]+\.txt$/i.test(File)) throw new Error('Invalid RTC notice filename');
        const file = path.join(directory, File);
        if (await exists(file) && sha256(await fs.readFile(file)) === SHA256) verifiedFiles++;
        else blockers.push(`Missing or mismatched RTC notice: ${File}`);
      }
    }
    rtcNotices = { components: components.length, verifiedFiles };
  }
  if (noticeDirectory) await fs.mkdir(noticeDirectory, { recursive: true });
  for (const [relative, entry] of Object.entries(lock.packages)) {
    if (!relative || entry.dev) continue;
    const folder = path.join(root, relative), manifest = path.join(folder, 'package.json');
    if (!await exists(manifest)) {
      if (!entry.optional) blockers.push(`Missing production dependency: ${relative}`);
      continue;
    }
    const pkg = JSON.parse(await fs.readFile(manifest));
    let selected = pkg.license, evidence = 'package.json';
    if (pkg.name === 'node-windows') reviews.push('Verify WinSW and Sudowin binary/source correspondence and redistribute their MIT/BSD notices.');
    if (pkg.name === 'node-forge' && pkg.license === '(BSD-3-Clause OR GPL-2.0)') selected = 'BSD-3-Clause';
    if (pkg.name === '@seald-io/binary-search-tree' && !selected) {
      const license = await fs.readFile(path.join(folder, 'LICENSE.md'), 'utf8');
      if (/Permission is hereby granted, free of charge/.test(license)) { selected = 'MIT'; evidence = 'LICENSE.md (package metadata omits license)'; }
    }
    if (!allowed.has(selected)) blockers.push(`Unapproved license: ${pkg.name}@${pkg.version}: ${selected || 'missing'}`);
    const record = { name: pkg.name, version: pkg.version, path: relative, declared: pkg.license || null, selected: selected || null, evidence };
    packages.push(record);
    const noticeFiles = (await fs.readdir(folder)).filter(f => /^(?:licen[sc]e|copying|notice|copyright)(?:[.-]|$)/i.test(f));
    if (noticeDirectory) {
      const dest = path.join(noticeDirectory, relative.replaceAll('/', '__'));
      await fs.mkdir(dest, { recursive: true });
      await fs.writeFile(path.join(dest, 'component.json'), JSON.stringify(record, null, 2));
      for (const file of noticeFiles) if ((await fs.stat(path.join(folder, file))).isFile()) await fs.copyFile(path.join(folder, file), path.join(dest, file));
    }
    if (pkg.name === 'meshcentral') {
      for (const excluded of ['rdp', 'public/mstsc', 'public/novnc']) if (await exists(path.join(folder, excluded))) blockers.push(`Excluded MeshCentral module is still present: ${excluded}`);
      if (!await exists(path.join(folder, 'SHARED-DESKTOP-MODIFICATIONS.json'))) blockers.push('MeshCentral distribution profile has not been applied');
      const publicFolder = path.join(folder, 'public');
      const assets = await exists(publicFolder) ? await inventory(publicFolder) : [];
      const missingLicenseAttachments = [];
      for (const asset of assets.filter(a => a.path.endsWith('.js'))) {
        const head = (await fs.readFile(path.join(publicFolder, asset.path), 'utf8')).slice(0, 4096);
        for (const match of head.matchAll(/For license information please see\s+([\w.-]+\.LICENSE\.txt)/g)) {
          const attachment = path.posix.join(path.posix.dirname(asset.path), match[1]);
          if (!await exists(path.join(publicFolder, attachment))) missingLicenseAttachments.push({ asset: asset.path, attachment });
        }
      }
      bundledAssets.push({ package: pkg.name, version: pkg.version, assets, missingLicenseAttachments });
      reviews.push('[LIC-04] MeshCentral bundled scripts, styles, images and embedded WASM require a notice/version review beyond the npm graph. See docs/license-review-checklist.md.');
      if (missingLicenseAttachments.length) reviews.push(`[LIC-04] Missing referenced browser license attachments: ${missingLicenseAttachments.map(a => `${a.asset} -> ${a.attachment}`).join('; ')}`);
    }
    if (pkg.name.startsWith('@napi-rs/canvas-')) {
      const sbomFile = path.join(folder, 'sbom.cdx.json');
      if (!await exists(sbomFile)) { reviews.push(`[LIC-03] ${pkg.name}: missing native dependency SBOM`); continue; }
      const sbom = JSON.parse(await fs.readFile(sbomFile));
      const audit = await auditNativeSbom(folder, sbom);
      const mplSources = await verifyMplSourceArchives(root, audit.mpl);
      native.push({ package: pkg.name, version: pkg.version, sbomSha256: sha256(await fs.readFile(sbomFile)), ...audit, mplSources });
      blockers.push(...audit.blockers.map(b => `${pkg.name}: ${b}`));
      if (audit.missingLicenseMetadata.length) reviews.push(`[LIC-03] ${pkg.name}: ${audit.missingLicenseMetadata.length} software components omit license metadata: ${audit.missingLicenseMetadata.map(c => `${c.name}@${c.version || 'unknown'}`).join(', ')}. SBOM membership alone does not establish runtime inclusion or license permission.`);
      if (audit.mpl.length && !mplSources.verified) reviews.push(`[LIC-03] ${pkg.name}: MPL source archives or license text are missing/mismatched: ${mplSources.sources.filter(source => !source.verified).map(source => `${source.name}@${source.version}`).join(', ') || 'MPL-2.0.txt'}.`);
      if (audit.lgpl.length) reviews.push(`[LIC-03] ${pkg.name}: LGPL linkage/source/relinking conditions require review: ${audit.lgpl.map(c => c.name).join(', ')}.`);
      if (noticeDirectory) await fs.copyFile(sbomFile, path.join(noticeDirectory, `${pkg.name.replaceAll('/', '__')}-sbom.cdx.json`));
      reviews.push(`[LIC-03] ${pkg.name}: verify exact Skia, Rust, codec and font notices and build/source correspondence. Package-level MIT is insufficient.`);
    }
  }
  reviews.push('[LIC-05] Prebuilt MeshAgent hashes pin provenance, not a complete inventory of statically bundled dependencies; exact binary/source/notice mapping needs review.');
  reviews.push('[LIC-06] Verify ViGEmClient binary/source/notice correspondence and separately installed ViGEmBus distribution conditions.');
  reviews.push('[LIC-07] Match Windows helpers to the actual GCC/MinGW runtime archives, exception eligibility and toolchain notices.');
  return { profile: 'proprietary-business-code-candidate', generatedAt: new Date().toISOString(),
    checklist: 'docs/license-review-checklist.md', coverage: 'Installed production npm packages, native Canvas SBOM/binary hashes, RTC notice hashes and MeshCentral public asset inventory. Manual release reviews remain mandatory.',
    packages, native, rtcNotices, bundledAssets, blockers, releaseReviews: reviews,
    packageAndNativePolicyChecksPassed: blockers.length === 0,
    releaseEligible: blockers.length === 0 && reviews.length === 0 };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await auditLicenses(process.argv[2] || process.cwd());
  console.log(JSON.stringify(report, null, 2));
  if (!report.releaseEligible) process.exitCode = 1;
}
