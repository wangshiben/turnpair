import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { normalizeAgentUrl, customizeAgentSettings, embeddedAgentSettings } from '../scripts/build-windows.mjs';
import { createGateway } from '../src/server.mjs';

test('Windows enrollment uses an externally reachable WSS endpoint and preserves the pinned server identity', () => {
  assert.equal(normalizeAgentUrl('https://192.168.1.12:8443/').href, 'wss://192.168.1.12:8443/agent.ashx');
  assert.equal(normalizeAgentUrl('wss://desktop.example/tenant/agent.ashx').href, 'wss://desktop.example/tenant/agent.ashx');
  for (const url of ['https://127.0.0.1:8443/', 'https://localhost/', 'https://[::1]/', 'https://0.0.0.0/', 'ws://desktop.example/',
    'wss://user:password@desktop.example/', 'wss://desktop.example/?token=secret', 'wss://desktop.example/#secret']) {
    assert.throws(() => normalizeAgentUrl(url), Error, url);
  }
  const meshId = '1'.repeat(96), serverId = '2'.repeat(96);
  const original = `MeshName=Windows\r\nMeshType=2\r\nMeshID=0x${meshId}\r\nServerID=${serverId}\r\nMeshServer=wss://127.0.0.1:8443/agent.ashx\r\n`;
  const settings = customizeAgentSettings(original, 'wss://192.168.1.12:8443/agent.ashx');
  assert.ok(settings.includes(`MeshID=0x${meshId}\r\nServerID=${serverId}\r\n`));
  assert.ok(settings.includes('MeshServer=wss://192.168.1.12:8443/agent.ashx\r\n'));
  assert.ok(settings.includes('meshServiceName=SharedDesktopAgent\r\n'));
  assert.ok(!settings.includes('127.0.0.1'));
  assert.throws(() => customizeAgentSettings(original.replace('MeshType=2', 'MeshType=1'), 'https://desktop.example/'));
  assert.throws(() => customizeAgentSettings(original.replace(serverId, 'invalid'), 'https://desktop.example/'));
});

test('Windows agent policy verification rejects absent or truncated settings', () => {
  const policy = Buffer.from('MeshServer=wss://desktop.example/agent.ashx\r\n');
  const size = Buffer.alloc(4); size.writeUInt32BE(policy.length);
  const bytes = Buffer.concat([Buffer.from('MZ'), policy, size, Buffer.from('b996015880544a19b7f7e9be44914c19', 'hex')]);
  assert.equal(embeddedAgentSettings(bytes), policy.toString());
  assert.throws(() => embeddedAgentSettings(bytes.subarray(0, -1)));
  bytes.writeUInt32BE(bytes.length, bytes.length - 20);
  assert.throws(() => embeddedAgentSettings(bytes));
});

test('Windows package downloads require a human login and serve exact files with attachment headers', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-download-test-'));
  const bytes = Buffer.from('synthetic-windows-package');
  await fs.writeFile(path.join(directory, 'shared-desktop-windows-x64.zip'), bytes);
  const app = createGateway({ meshUrl: new URL('https://mesh.example/'), appToken: 'human-secret', modelToken: 'model-secret',
    releaseDirectory: directory, streamFps: 5 }, { mesh: { close() {} } });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  t.after(async () => { await app.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.server.address().port}/api/downloads/`;
  assert.equal((await fetch(base + 'windows-x64.zip')).status, 401);
  assert.equal((await fetch(base + 'windows-x64.zip', { headers: { Authorization: 'Bearer model-secret' } })).status, 403);
  const login = await fetch(base.replace('downloads/', 'login'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'human-secret' }) });
  const headers = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  const download = await fetch(base + 'windows-x64.zip', { headers });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'application/zip');
  assert.equal(Number(download.headers.get('content-length')), bytes.length);
  assert.match(download.headers.get('content-disposition'), /attachment; filename="shared-desktop-windows-x64.zip"/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  const missing = await fetch(base + 'windows-x64.exe', { headers });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, 'package_not_built');
  assert.equal((await fetch(base + 'other.zip', { headers })).status, 404);
});
