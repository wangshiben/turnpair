// 将本 Linux 主机接入系统，由项目的进程管理器启停本机原生 Agent。
import fs from 'node:fs/promises';
import path from 'node:path';
import https from 'node:https';
import http from 'node:http';
import { createRequire } from 'node:module';
import { readConfig } from '../src/config.mjs';
import { MeshControl } from '../src/mesh.mjs';
import { cacheAgents } from './cache-agents.mjs';

if (process.platform !== 'linux' || process.arch !== 'x64') {
  throw new Error('Local enrollment currently supports Linux x86-64 only. Use MeshCentral to enroll other devices.');
}
if (process.getuid() !== 0) {
  throw new Error('Run local enrollment and npm start as root so MeshAgent can access the logged-in desktop.');
}
const config = readConfig();
const control = new MeshControl(config);
const directory = path.resolve('.local/local-desktop');
try {
  await cacheAgents();
  const groups = (await control.request('meshes')).meshes || [];
  const existing = groups.find(group => group.name === '本机桌面' && group.mtype === 2);
  const meshId = existing?._id || (await control.request('createmesh', { meshname: '本机桌面', meshtype: 2 })).meshid;
  if (!meshId) throw new Error('MeshCentral did not return a device group ID.');
  const url = new URL('meshsettings', config.meshUrl);
  url.searchParams.set('id', meshId.split('/')[2]);
  const settings = await new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).get(url, { ca: config.ca, timeout: 10_000 }, response => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error(`meshsettings: HTTP ${response.statusCode}`)); return; }
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        text += chunk;
        if (text.length > 65536) response.destroy(new Error('Agent settings exceed 64 KiB.'));
      });
      response.on('error', reject);
      response.on('end', () => resolve(text));
    });
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error('Agent settings download timed out.')));
  });
  if (!/^MeshID=.+$/m.test(settings) || !/^ServerID=.+$/m.test(settings) || !/^MeshServer=.+$/m.test(settings)) {
    throw new Error('MeshCentral returned invalid Agent settings.');
  }
  const server = new URL('agent.ashx', config.meshUrl);
  server.protocol = server.protocol === 'https:' ? 'wss:' : 'ws:';
  const meshPath = createRequire(import.meta.url).resolve('meshcentral');
  const manifest = JSON.parse(await fs.readFile(path.join(path.dirname(meshPath), 'agents/agent-defaults.json')));
  const release = manifest.releases.find(release => release.files.some(file => file.filename === 'meshagent_x86-64'));
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  // 通过重命名替换文件，使旧进程仍在运行时也能重新注册。
  const staged = path.join(directory, 'meshagent.next');
  await fs.copyFile(path.resolve('.local/meshcentral-data/agentbuilds', release.tag, 'meshagent_x86-64'), staged);
  await fs.chmod(staged, 0o700);
  await fs.rename(staged, path.join(directory, 'meshagent'));
  const mshFile = path.join(directory, 'meshagent.msh');
  await fs.writeFile(mshFile + '.next', settings.replace(/^MeshServer=.*$/m, `MeshServer=${server.href}`) + '\n', { mode: 0o600 });
  await fs.rename(mshFile + '.next', mshFile);
  console.log('Local desktop enrolled in 本机桌面. Restart npm start to bring it online.');
  console.log('The native Agent runs with the project; no system service is installed.');
} finally { control.close(); }
