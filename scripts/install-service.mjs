import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

if (process.platform !== 'linux' || process.getuid() !== 0) throw new Error('Installing the service requires Linux and root.');
if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Use Node.js 22+ to install the service.');
const root = fileURLToPath(new URL('../', import.meta.url));
const unitPath = '/etc/systemd/system/rdp-forward.service';
const marker = '# Managed by shared-agent-desktop';
if (fs.existsSync(unitPath) && !fs.readFileSync(unitPath, 'utf8').startsWith(marker)) {
  throw new Error('An unrelated rdp-forward.service already exists; it was not changed.');
}
const runtime = path.join(root, '.local/runtime/node');
fs.mkdirSync(path.dirname(runtime), { recursive: true, mode: 0o700 });
// 将已验证的运行时保存在 /tmp 之外，使用硬链接避免重复复制。
if (fs.realpathSync(process.execPath) !== (fs.existsSync(runtime) ? fs.realpathSync(runtime) : runtime)) {
  const temporary = runtime + '.next';
  if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  try { fs.linkSync(process.execPath, temporary); }
  catch (error) { if (error.code !== 'EXDEV') throw error; fs.copyFileSync(process.execPath, temporary); }
  fs.chmodSync(temporary, 0o755);
  fs.renameSync(temporary, runtime);
}
const quote = value => '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%') + '"';
if (/[\r\n\0]/.test(root)) throw new Error('The project path contains unsupported characters.');
fs.writeFileSync(unitPath, `${marker}
[Unit]
Description=Shared human and model desktop gateway
After=network.target display-manager.service
StartLimitIntervalSec=0

[Service]
Type=simple
User=root
WorkingDirectory=${root.replace(/%/g, '%%')}
ExecStart=${quote(runtime)} ${quote(path.join(root, 'scripts/start.mjs'))}
Restart=always
RestartSec=3
KillMode=control-group
TimeoutStopSec=15
UMask=0077
StandardOutput=journal
StandardError=journal
SyslogIdentifier=rdp-forward

[Install]
WantedBy=multi-user.target
`, { mode: 0o644 });
const verification = spawnSync('systemd-analyze', ['verify', unitPath], { stdio: 'inherit', timeout: 10_000 });
if (verification.error || verification.status !== 0) throw verification.error || new Error('Service unit validation failed.');
for (const args of [['daemon-reload'], ['enable', '--now', 'rdp-forward.service']]) {
  const result = spawnSync('systemctl', args, { stdio: 'inherit', timeout: 30_000 });
  if (result.error || result.status !== 0) throw result.error || new Error(`systemctl ${args.join(' ')} failed`);
}
console.log('Installed rdp-forward.service. Logs: journalctl -u rdp-forward -f');
