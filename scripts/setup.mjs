import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { meshEntry } from './mesh-entry.mjs';
import { loadEnv } from '../src/config.mjs';
import { cacheAgents } from './cache-agents.mjs';
import { disableOptionalRemoteProtocols } from './commercial-profile.mjs';

loadEnv();
const secret = () => randomBytes(24).toString('hex');
const dataPath = path.resolve('.local/meshcentral-data');
fs.mkdirSync(dataPath, { recursive: true });
fs.mkdirSync('.local/meshcentral-files', { recursive: true });
if (!fs.existsSync('.env')) {
  const host = process.env.MESH_PUBLIC_HOST || '127.0.0.1';
  const port = process.env.MESH_PORT || '8443';
  const meshHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const env = {
    HOST: '127.0.0.1', PORT: '3000', APP_TOKEN: secret(), MODEL_TOKEN: secret(),
    MESH_URL: `https://${meshHost}:${port}/`, MESH_USERNAME: 'operator', MESH_PASSWORD: secret(),
    MESH_CA_FILE: '.local/meshcentral-data/root-cert-public.crt',
    MESH_PUBLIC_HOST: host, MESH_PORT: port, STREAM_FPS: '5', JPEG_QUALITY: '70', MAX_SESSIONS: '4',
  };
  fs.writeFileSync('.env', Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600 });
  loadEnv();
}
const configFile = path.join(dataPath, 'config.json');
if (!fs.existsSync(configFile)) {
  fs.writeFileSync(configFile, JSON.stringify({
    settings: {
      cert: process.env.MESH_PUBLIC_HOST || '127.0.0.1', port: Number(process.env.MESH_PORT || 8443),
      redirPort: 0, mpsPort: 0, exactPorts: true, WANonly: true,
      sessionKey: secret(), selfUpdate: false, allowLoginToken: false,
      autoBackup: { backupIntervalHours: -1 },
    },
    domains: { '': { title: 'Shared Agent Desktop', newAccounts: false, minify: false } },
  }, null, 2) + '\n', { mode: 0o600 });
}
const meshPath = await meshEntry();
// 上游会合并自定义清单，因此禁用批量下载，并仅预缓存 x64 文件。
const meshConfig = disableOptionalRemoteProtocols(JSON.parse(fs.readFileSync(configFile)));
meshConfig.settings.agentDownloads = { enabled: false };
fs.writeFileSync(configFile, JSON.stringify(meshConfig, null, 2) + '\n', { mode: 0o600 });
await cacheAgents();
function run(args) {
  const result = spawnSync(process.execPath, [meshPath, `--datapath=${dataPath}`, ...args], { encoding: 'utf8' });
  if (result.status !== 0 || !/Done\.|already exists/.test(result.stdout)) {
    throw new Error(`MeshCentral setup failed: ${result.stdout}\n${result.stderr}`);
  }
}
const marker = path.join(dataPath, '.account-created');
if (!fs.existsSync(marker)) {
  run([`--createaccount=${process.env.MESH_USERNAME}`, `--pass=${process.env.MESH_PASSWORD}`]);
  run([`--adminaccount=${process.env.MESH_USERNAME}`]);
  fs.writeFileSync(marker, 'created\n', { mode: 0o600 });
}
console.log('Setup complete. Credentials are in .env (excluded from Git).');
console.log('Run npm start; use APP_TOKEN to sign in to the shared desktop.');
console.log(`MeshCentral: ${process.env.MESH_URL} — use MESH_USERNAME / MESH_PASSWORD to enroll devices.`);
