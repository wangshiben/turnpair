// 可选的真实 Agent 集成测试，需要 Linux Docker 和已通过 npm start 启动的服务。
import fs from 'node:fs/promises';
import path from 'node:path';
import https from 'node:https';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { readConfig } from '../src/config.mjs';
import { MeshControl } from '../src/mesh.mjs';

const config = readConfig();
const control = new MeshControl(config);
const name = `rdp-forward-test-${randomBytes(4).toString('hex')}`;
const directory = path.resolve('.local', name);
const image = process.env.LIVE_IMAGE || 'rdp-forward-desktop-test:local';
const base = `${config.tls ? 'https' : 'http'}://127.0.0.1:${config.port}`;
let groupId, sessionId, passed = false;
function docker(args) {
  const result = spawnSync('docker', args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout.trim();
}
async function api(endpoint, data, role = 'human', method = data ? 'POST' : 'GET') {
  const response = await fetch(base + '/api' + endpoint, {
    method, headers: { Authorization: `Bearer ${role === 'human' ? config.appToken : config.modelToken}`, 'Content-Type': 'application/json' },
    body: data ? JSON.stringify(data) : undefined,
  });
  const value = await response.json();
  if (!response.ok) throw new Error(JSON.stringify(value));
  return value;
}
try {
  docker(['image', 'inspect', image]);
  const group = await control.request('createmesh', { meshname: name, meshtype: 2 });
  groupId = group.meshid;
  const url = new URL('meshsettings', config.meshUrl); url.searchParams.set('id', groupId.split('/')[2]);
  const msh = await new Promise((resolve, reject) => {
    https.get(url, { ca: config.ca }, response => {
      let result = ''; response.setEncoding('utf8'); response.on('data', chunk => { result += chunk; });
      response.on('end', () => response.statusCode === 200 ? resolve(result) : reject(new Error(`meshsettings: ${response.statusCode}`)));
    }).on('error', reject);
  });
  await fs.mkdir(directory, { recursive: true });
  const manifest = JSON.parse(await fs.readFile('node_modules/meshcentral/agents/agent-defaults.json'));
  const release = manifest.releases.find(r => r.files.some(f => f.filename === 'meshagent_x86-64'));
  await fs.copyFile(`.local/meshcentral-data/agentbuilds/${release.tag}/meshagent_x86-64`, path.join(directory, 'meshagent'));
  const server = new URL('agent.ashx', config.meshUrl); server.protocol = 'wss:';
  if (['127.0.0.1', 'localhost', '[::1]'].includes(server.hostname)) server.hostname = 'host.docker.internal';
  await fs.writeFile(path.join(directory, 'meshagent.msh'), msh.replace(/^MeshServer=.*$/m, `MeshServer=${server.href}`) + '\n', { mode: 0o600 });
  docker(['run', '-d', '--name', name, '--add-host', 'host.docker.internal:host-gateway', '-v', `${directory}:/work`, image]);
  let device;
  for (let i = 0; i < 120; i++) {
    if (docker(['inspect', '-f', '{{.State.Running}}', name]) !== 'true') throw new Error('Linux fixture exited: ' + docker(['logs', name]));
    device = (await control.devices()).find(d => d.meshId === groupId && d.online);
    if (device) break;
    await delay(500);
  }
  if (!device) throw new Error('Linux test agent did not connect: ' + docker(['logs', name]));
  console.log('Real Linux MeshAgent connected.');
  let session = await api('/sessions', { nodeId: device.id }); sessionId = session.id;
  let screenshot;
  for (let i = 0; i < 60; i++) {
    const response = await fetch(base + `/api/sessions/${sessionId}/screenshot`, { headers: { Authorization: `Bearer ${config.modelToken}` } });
    if (response.ok) { screenshot = Buffer.from(await response.arrayBuffer()); break; }
    await delay(500);
  }
  if (!screenshot) throw new Error('No desktop image: ' + JSON.stringify(await api(`/sessions/${sessionId}`)) + '\n' + docker(['logs', name]));
  await fs.writeFile('.local/live-linux.png', screenshot);
  session = await api(`/sessions/${sessionId}/control`, { owner: 'model', generation: session.generation });
  await api(`/sessions/${sessionId}/actions`, { generation: session.generation, action: { type: 'move', x: 700, y: 500 } }, 'model');
  await delay(100);
  const location = docker(['exec', '-e', 'DISPLAY=:0', '-e', 'XAUTHORITY=/root/.Xauthority', name, 'xdotool', 'getmouselocation', '--shell']);
  assert.match(location, /X=700/); assert.match(location, /Y=500/);
  console.log('Real desktop screenshot and model mouse injection: OK (1024×768, x=700 y=500).');
  console.log('Screenshot saved to .local/live-linux.png');
  passed = true;
} finally {
  if (!passed && process.env.KEEP_LIVE_FIXTURE === '1') {
    console.log('Fixture retained for inspection:', JSON.stringify({ name, groupId, sessionId }));
  } else {
  try { if (sessionId) await api(`/sessions/${sessionId}`, null, 'human', 'DELETE'); } catch {}
  try { docker(['rm', '-f', name]); } catch {}
  try { if (groupId) await control.request('deletemesh', { meshid: groupId }); } catch {}
  }
  control.close();
}
