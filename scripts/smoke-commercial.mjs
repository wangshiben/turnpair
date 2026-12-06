// SPDX-License-Identifier: MIT
// 用新数据库、凭据和 TCP 端口启动隔离依赖副本，避免复用现网数据库或重启现网服务。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import https from 'node:https';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { MeshControl } from '../src/mesh.mjs';

const candidate = path.resolve(process.argv[2] || '.local/commercial-candidate');
const marker = JSON.parse(await fs.readFile(path.join(candidate, '.commercial-profile.json')));
assert(marker.isolation.excluded.includes('rdp'));
const manifests = ['package.json', 'package-lock.json', 'node_modules/meshcentral/meshcentral.js',
  'node_modules/meshcentral/SHARED-DESKTOP-MODIFICATIONS.json'];
const before = await Promise.all(manifests.map(file => fs.readFile(path.join(candidate, file))));
const temporary = await fs.mkdtemp(path.resolve('.local/.commercial-smoke-'));
const data = path.join(temporary, 'data');
await fs.mkdir(data);
const reserved = net.createServer(); reserved.listen(0, '127.0.0.1'); await once(reserved, 'listening');
const port = reserved.address().port; await new Promise(r => reserved.close(r));
const config = { settings: { cert: '127.0.0.1', bind: '127.0.0.1', port, exactPorts: true, redirPort: 0, mpsPort: 0,
  WANonly: true, selfUpdate: false, agentDownloads: { enabled: false }, autoBackup: { backupIntervalHours: -1 } },
  domains: { '': { title: 'Isolated candidate validation', newAccounts: false, minify: false, mstsc: false, novnc: false } } };
await fs.writeFile(path.join(data, 'config.json'), JSON.stringify(config), { mode: 0o600 });
const entry = path.join(candidate, 'node_modules/meshcentral/meshcentral.js');
const args = [`--datapath=${data}`, `--filespath=${path.join(temporary, 'files')}`];
const username = 'candidate-test', password = randomBytes(24).toString('hex');
let child, control, output = '';
try {
  for (const action of [[`--createaccount=${username}`, `--pass=${password}`], [`--adminaccount=${username}`]]) {
    const result = spawnSync(process.execPath, [entry, ...args, ...action], { encoding: 'utf8', timeout: 30000, cwd: candidate });
    if (result.error || result.status !== 0 || !/Done\./.test(result.stdout)) throw new Error('Isolated MeshCentral account creation failed');
  }
  child = spawn(process.execPath, [entry, ...args], { cwd: candidate, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', d => { output = (output + d).slice(-32000); });
  child.stderr.on('data', d => { output = (output + d).slice(-32000); });
  const base = `https://127.0.0.1:${port}/`;
  const get = (url, ca) => new Promise((resolve, reject) => {
    const req = https.get(url, { ca, timeout: 1000 }, res => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() })); res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('readiness timeout'))); req.on('error', reject);
  });
  let ca, response;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error('Isolated MeshCentral exited before readiness');
    try { ca = await fs.readFile(path.join(data, 'root-cert-public.crt')); response = await get(base, ca); if (response.status === 200) break; } catch {}
    await new Promise(r => setTimeout(r, 300));
  }
  assert.equal(response?.status, 200, 'isolated MeshCentral readiness');
  assert(!/src=["'][^"']*(?:mstsc|novnc)\//i.test(response.body));
  control = new MeshControl({ meshUrl: new URL(base), meshUsername: username, meshPassword: password, ca });
  assert.deepEqual(await control.devices(), []);
  const cookie = await control.request('authcookie'); assert(cookie.cookie && cookie.rcookie);
  for (const file of ['rdp', 'public/mstsc', 'public/novnc']) assert.equal(await fs.stat(path.join(candidate, 'node_modules/meshcentral', file)).catch(() => null), null);
  for (const [i, file] of manifests.entries()) assert.deepEqual(await fs.readFile(path.join(candidate, file)), before[i], file);
  console.log(JSON.stringify({ ok: true, isolatedStartup: true, certificateValidation: true, controlAuthentication: true,
    excludedModules: marker.isolation.excluded, releaseEligible: marker.releaseEligible }));
} catch (error) {
  // 诊断信息仅保存在私有的 .local 目录，避免打印随机凭据。
  await fs.writeFile('.local/commercial-smoke-error.log', output, { mode: 0o600 }); throw error;
} finally {
  control?.close();
  if (child && child.exitCode === null) {
    const exited = once(child, 'exit'); child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000); await exited; clearTimeout(timer);
  }
  await fs.rm(temporary, { recursive: true, force: true });
}
