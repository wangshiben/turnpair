// 使用固定版本的上游二进制文件生成已配置的 Windows x64 Agent 安装包，打包过程无需在 Linux 上重新编译 MeshAgent 的 C/C++ 源码。
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { finished } from 'node:stream/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readConfig } from '../src/config.mjs';
import { MeshControl } from '../src/mesh.mjs';
import { cacheAgents } from './cache-agents.mjs';
import { buildWindowsProbe } from '../native/desktop/scripts/build-windows-probe.mjs';
import { buildGamepad } from '../native/desktop/scripts/build-gamepad.mjs';
import { buildNativeVideo } from '../native/desktop/scripts/build-native-video.mjs';

const require = createRequire(import.meta.url);
const exeHandler = require('meshcentral/exeHandler.js');
const policyGuid = 'b996015880544a19b7f7e9be44914c19';
const executable = 'SharedDesktopAgent.exe';
const releaseName = 'shared-desktop-windows-x64';
const serviceName = 'SharedDesktopAgent';
const hash = (bytes, algorithm = 'sha256') => createHash(algorithm).update(bytes).digest('hex');

export function normalizeAgentUrl(value) {
  const url = new URL(value);
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol !== 'wss:' || url.username || url.password || url.search || url.hash) {
    throw new Error('The Windows agent needs a WSS/HTTPS URL without credentials, query or fragment.');
  }
  if (url.hostname === 'localhost' || /^127\./.test(url.hostname) || ['[::1]', '0.0.0.0', '[::]'].includes(url.hostname)) {
    throw new Error('Use a server hostname/IP reachable from Windows, not a loopback or wildcard address.');
  }
  if (url.pathname.endsWith('/')) url.pathname += 'agent.ashx';
  if (!url.pathname.endsWith('/agent.ashx')) throw new Error('The agent URL must end in /agent.ashx or a base directory slash.');
  return url;
}

export function customizeAgentSettings(settings, serverUrl) {
  const url = normalizeAgentUrl(serverUrl);
  if (!/^MeshID=(?:0x)?[a-f0-9]{96}$/mi.test(settings) || !/^ServerID=[a-f0-9]{96}$/mi.test(settings) || !/^MeshType=2$/m.test(settings.replaceAll('\r', ''))) {
    throw new Error('MeshCentral did not return valid pinned Agent settings.');
  }
  const values = new Map(settings.trim().split(/\r?\n/).filter(Boolean).map(line => {
    const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)];
  }));
  values.set('MeshServer', url.href);
  values.set('meshServiceName', serviceName);
  values.set('displayName', 'Shared Desktop Agent');
  values.set('description', 'Shared desktop for the browser operator and model');
  values.set('fileName', 'SharedDesktopAgent');
  return [...values].map(([key, value]) => `${key}=${value}`).join('\r\n') + '\r\n';
}

export function embeddedAgentSettings(bytes) {
  if (bytes.length < 20 || bytes.subarray(-16).toString('hex') !== policyGuid) throw new Error('Agent executable has no embedded Mesh policy.');
  const length = bytes.readUInt32BE(bytes.length - 20);
  if (length < 1 || length > bytes.length - 20) throw new Error('Invalid embedded policy length.');
  return bytes.subarray(bytes.length - 20 - length, bytes.length - 20).toString('utf8');
}

async function downloadSettings(config, meshId) {
  const url = new URL('meshsettings', config.meshUrl);
  url.searchParams.set('id', meshId.split('/')[2]);
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).get(url, { ca: config.ca, timeout: 10_000 }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error(`Agent settings: HTTP ${response.statusCode}`)); return; }
      const chunks = []; let length = 0;
      response.on('data', chunk => {
        length += chunk.length;
        if (length > 65536) response.destroy(new Error('Agent settings exceed 64 KiB.')); else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error('Agent settings download timed out.')));
  });
}

export async function buildWindows(options = {}) {
  if (options.allowServicePackage !== true) throw new Error('Windows service package disabled by default. Pass --allow-service-package only for an authorized test distribution.');
  const config = readConfig(), agentUrl = normalizeAgentUrl(options.serverUrl);
  const webUrl = new URL(options.webUrl);
  if (!['http:', 'https:'].includes(webUrl.protocol) || webUrl.username || webUrl.password || webUrl.search || webUrl.hash) throw new Error('Invalid browser URL.');
  const output = path.resolve(options.outDir || '.local/releases');
  const groupName = options.groupName || 'Windows 测试';
  if (!groupName.trim() || /[\r\n=]/.test(groupName)) throw new Error('Invalid device group name.');
  const control = new MeshControl(config);
  let temporary;
  try {
    await cacheAgents();
    const frameProbeExecutable = await buildWindowsProbe(output);
    const gamepadExecutable = await buildGamepad(output);
    const capture = await buildNativeVideo(output);
    const groups = (await control.request('meshes')).meshes || [];
    const group = groups.find(group => group.name === groupName && group.mtype === 2);
    const meshId = group?._id || (await control.request('createmesh', { meshname: groupName, meshtype: 2 })).meshid;
    if (!meshId) throw new Error('MeshCentral did not return a device group ID.');
    const settings = customizeAgentSettings(await downloadSettings(config, meshId), agentUrl.href);
    const manifest = require('meshcentral/agents/agent-defaults.json');
    const upstream = manifest.releases.flatMap(release => release.files.map(file => ({ ...file, tag: release.tag }))).find(file => file.filename === 'MeshService64.exe');
    const source = path.resolve('.local/meshcentral-data/agentbuilds', upstream.tag, upstream.filename);
    const sourceBytes = await fs.readFile(source);
    if (sourceBytes.length !== upstream.size || hash(sourceBytes, 'sha384') !== upstream.sha384) throw new Error('Pinned Windows agent integrity check failed.');
    if (exeHandler.parseWindowsExecutable(source).format !== 'x64') throw new Error('The upstream Agent is not Windows x64.');
    await fs.mkdir(output, { recursive: true, mode: 0o700 });
    temporary = await fs.mkdtemp(path.join(output, '.windows-build-'));
    const bundle = path.join(temporary, releaseName);
    await fs.mkdir(bundle);
    const target = path.join(bundle, executable), stream = createWriteStream(target, { mode: 0o600 });
    const completed = finished(stream);
    exeHandler.streamExeWithMeshPolicy({ platform: 'win32', sourceFileName: source, destinationStream: stream, msh: settings });
    await completed;
    const bytes = await fs.readFile(target);
    if (embeddedAgentSettings(bytes) !== settings || exeHandler.parseWindowsExecutable(target).format !== 'x64') throw new Error('Packaged Windows Agent verification failed.');
    const info = { packageVersion: require('../package.json').version, builtAt: new Date().toISOString(), architecture: 'x64', enrollmentMode: 'windows-service-explicit-admin',
      agentUrl: agentUrl.href, webUrl: webUrl.href, serviceName, groupName,
      upstream: { repository: 'https://github.com/Ylianst/MeshAgent', tag: upstream.tag, filename: upstream.filename, sha384: upstream.sha384 },
      executable, executableBytes: bytes.length, executableSha256: hash(bytes),
      features: ['remote-desktop', 'browser-frame-meter', 'windows-dual-frame-test', 'xbox-gamepad-input', 'native-h264-wss-candidate'],
      nativeVideo: { filename: 'SharedDesktopCapture.exe', installedFilename: `capture-${capture.sha256.slice(0, 16)}.exe`,
        sha256: capture.sha256, bytes: capture.bytes, validation: 'Candidate; Windows runtime/hardware encoder validation pending. Gateway device registration is required.' },
      frameProbe: { filename: 'SharedDesktopFrameProbe.exe', bytes: (await fs.stat(frameProbeExecutable)).size,
        sha256: hash(await fs.readFile(frameProbeExecutable)) },
      gamepad: { filename: 'SharedDesktopGamepad.exe', bytes: (await fs.stat(gamepadExecutable)).size,
        driver: 'ViGEmBus 1.22.0 (optional separate installation)', vibration: true },
      buildMethod: 'Pinned upstream MeshAgent with embedded settings; FPS and gamepad helpers cross-compiled from this project.',
      windowsRuntimeValidation: 'See docs/validation.md for tested systems, FPS measurements and driver prerequisites; UAC compatibility is not certified.' };
    const templates = fileURLToPath(new URL('../packaging/windows/', import.meta.url));
    await fs.copyFile(frameProbeExecutable, path.join(bundle, 'SharedDesktopFrameProbe.exe'));
    await fs.copyFile(gamepadExecutable, path.join(bundle, 'SharedDesktopGamepad.exe'));
    await fs.copyFile(capture.output, path.join(bundle, 'SharedDesktopCapture.exe'));
    await fs.cp(fileURLToPath(new URL('../licenses/', import.meta.url)), path.join(bundle, 'licenses'), { recursive: true });
    await fs.copyFile(path.join(output, 'ViGEmClient.dll'), path.join(bundle, 'ViGEmClient.dll'));
    await fs.copyFile(path.join(templates, 'LICENSE-ViGEmClient.txt'), path.join(bundle, 'LICENSE-ViGEmClient.txt'));
    for (const file of ['install.cmd', 'uninstall.cmd', 'check-connection.cmd', 'manage.ps1', 'install-gamepad-driver.cmd', 'install-gamepad-driver.ps1']) {
      const text = (await fs.readFile(path.join(templates, file), 'utf8')).replace(/\r?\n/g, '\r\n');
      await fs.writeFile(path.join(bundle, file), text);
    }
    // A readable copy, not an active .msh sidecar: the executable retains its verified embedded policy.
    await fs.writeFile(path.join(bundle, 'enrollment-policy.txt'), settings, { mode: 0o600 });
    await fs.writeFile(path.join(bundle, 'build-info.json'), JSON.stringify(info, null, 2) + '\r\n');
    const readme = (await fs.readFile(path.join(templates, 'README.zh-CN.txt'), 'utf8'))
      .replaceAll('{{AGENT_URL}}', agentUrl.href).replaceAll('{{WEB_URL}}', webUrl.href).replaceAll('{{GROUP_NAME}}', groupName).replace(/\r?\n/g, '\r\n');
    await fs.writeFile(path.join(bundle, 'README.zh-CN.txt'), '\uFEFF' + readme);
    await fs.copyFile(require.resolve('meshcentral/LICENSE'), path.join(bundle, 'LICENSE-MeshAgent.txt'));
    await fs.copyFile(fileURLToPath(new URL('../THIRD_PARTY.md', import.meta.url)), path.join(bundle, 'THIRD_PARTY.md'));
    // 安装脚本属于主仓库；其许可不能只由原生 helper 的 MIT 声明代替。
    for (const file of ['LICENSE', 'LICENSE_SCOPE.md', 'NOTICE']) {
      await fs.copyFile(fileURLToPath(new URL('../' + file, import.meta.url)), path.join(bundle, file));
    }
    let sums = '';
    async function addSums(directory, prefix = '') {
      for (const file of (await fs.readdir(directory, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
        const relative = prefix + file.name;
        if (file.isDirectory()) await addSums(path.join(directory, file.name), relative + '/');
        else sums += `${hash(await fs.readFile(path.join(directory, file.name)))}  ${relative}\r\n`;
      }
    }
    await addSums(bundle);
    await fs.writeFile(path.join(bundle, 'SHA256SUMS.txt'), sums);
    const zipPath = path.join(temporary, `${releaseName}.zip`);
    const zip = spawnSync('zip', ['-q', '-9', '-r', zipPath, releaseName], { cwd: temporary, encoding: 'utf8', timeout: 30_000 });
    if (zip.error || zip.status !== 0) throw new Error(`ZIP creation failed (install the zip command): ${zip.error?.message || zip.stderr}`);
    // 构建完成后再替换产物，确保用户只能下载到完整文件。
    await fs.copyFile(target, path.join(temporary, `${releaseName}.exe`));
    await fs.writeFile(path.join(temporary, `${releaseName}.json`), JSON.stringify(info, null, 2) + '\n');
    const zipBytes = await fs.readFile(zipPath);
    await fs.writeFile(path.join(temporary, `${releaseName}.sha256`), `${hash(bytes)}  ${releaseName}.exe\n${hash(zipBytes)}  ${releaseName}.zip\n`);
    for (const extension of ['exe', 'zip', 'json', 'sha256']) {
      await fs.rename(path.join(temporary, `${releaseName}.${extension}`), path.join(output, `${releaseName}.${extension}`));
    }
    console.log(JSON.stringify({ executable: path.join(output, `${releaseName}.exe`), zip: path.join(output, `${releaseName}.zip`),
      executableBytes: bytes.length, zipBytes: zipBytes.length, agentUrl: agentUrl.href, serviceName, groupName }, null, 2));
    return info;
  } finally { control.close(); if (temporary) await fs.rm(temporary, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { 'server-url': { type: 'string' }, 'web-url': { type: 'string' }, 'out-dir': { type: 'string' }, 'group-name': { type: 'string' }, 'allow-service-package': { type: 'boolean', default: false } } });
  if (!values['server-url'] || !values['web-url']) throw new Error('Usage: node scripts/build-windows.mjs --allow-service-package --server-url https://SERVER:8443/ --web-url http://SERVER:3000/');
  await buildWindows({ serverUrl: values['server-url'], webUrl: values['web-url'], outDir: values['out-dir'], groupName: values['group-name'], allowServicePackage: values['allow-service-package'] });
}
