import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { meshEntry } from './mesh-entry.mjs';
import https from 'node:https';
import { loadEnv } from '../src/config.mjs';
import { enableVirtualDisplay } from './virtual-display.mjs';
import { log } from '../src/logging.mjs';
import { disableOptionalRemoteProtocols } from './commercial-profile.mjs';

loadEnv();
if (!fs.existsSync('.env') || !fs.existsSync('.local/meshcentral-data/config.json')) {
  console.error('Run npm run setup first.'); process.exit(1);
}
if (fs.existsSync('.commercial-profile.json')) {
  if (process.env.VIDEO_BACKEND && process.env.VIDEO_BACKEND !== 'native') throw new Error('The commercial distribution requires VIDEO_BACKEND=native');
  const file = '.local/meshcentral-data/config.json';
  const config = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify(disableOptionalRemoteProtocols(config), null, 2) + '\n', { mode: 0o600 });
}
const localAgent = path.resolve('.local/local-desktop/meshagent');
const hasLocalAgent = fs.existsSync(localAgent) && fs.existsSync(localAgent + '.msh');
if (hasLocalAgent && (process.platform !== 'linux' || process.arch !== 'x64' || process.getuid() !== 0)) {
  console.error('The enrolled local desktop requires Linux x86-64 and npm start running as root.'); process.exit(1);
}
const children = [];
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  log('stack_stopping', { code });
  for (const child of children) child.kill('SIGTERM');
  const timer = setTimeout(() => { for (const child of children) child.kill('SIGKILL'); process.exit(code); }, 4000);
  timer.unref();
  Promise.all(children.map(child => child.exitCode !== null ? Promise.resolve() : new Promise(resolve => child.once('exit', resolve)))).then(() => process.exit(code));
}
function launch(args, executable = process.execPath, options = {}) {
  const child = spawn(executable, args, { stdio: 'inherit', ...options });
  children.push(child);
  const name = executable === process.execPath ? path.basename(args[0]) : path.basename(executable);
  log('child_started', { child: name, childPid: child.pid });
  child.once('exit', (code, signal) => { log('child_exited', { child: name, childPid: child.pid, code, signal, expected: stopping }); if (!stopping) stop(code || 1); });
  child.on('error', error => { console.error(error.message); stop(1); });
  return child;
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop());
launch([await meshEntry(),
  `--datapath=${path.resolve('.local/meshcentral-data')}`, `--filespath=${path.resolve('.local/meshcentral-files')}`]);
async function ready() {
  const caPath = process.env.MESH_CA_FILE;
  if (caPath && !fs.existsSync(caPath)) return false;
  return new Promise(resolve => {
    const request = https.get(process.env.MESH_URL, { ca: caPath ? fs.readFileSync(caPath) : undefined, timeout: 1500 }, response => {
      response.resume(); resolve(response.statusCode < 500);
    });
    request.on('error', () => resolve(false));
    request.on('timeout', () => { request.destroy(); resolve(false); });
  });
}
let online = false;
for (let i = 0; i < 180 && !stopping; i++) {
  if (await ready()) { online = true; break; }
  await new Promise(resolve => setTimeout(resolve, 500));
}
if (!stopping) {
  if (online) {
    try {
      if (hasLocalAgent && process.env.LOCAL_VIRTUAL_DISPLAY === '1') await enableVirtualDisplay();
      if (!stopping) {
        if (hasLocalAgent) launch(['run'], localAgent, { cwd: path.dirname(localAgent) });
        launch(['src/main.mjs']);
      }
    } catch (error) { log('stack_start_failed', { message: error.message }); stop(1); }
  }
  else { console.error('MeshCentral did not become ready. Check the hostname, CA certificate and port configuration.'); stop(1); }
}
