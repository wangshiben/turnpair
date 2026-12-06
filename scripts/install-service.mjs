import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const service = 'rdp-forward.service';
const marker = '# Managed by shared-agent-desktop (user unit)';
const legacyUnit = '/etc/systemd/system/rdp-forward.service';

function literalPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || /[\x00-\x1f\x7f]/.test(value))
    throw new Error('Expected an absolute Linux path without control characters');
  return value.replaceAll('%', '%%');
}

export function isUnprivilegedLinux(platform, uid, effectiveUid) {
  return platform === 'linux' && Number.isInteger(uid) && uid > 0 && uid === effectiveUid;
}

export function renderUserUnit({ root, node }) {
  const quote = value => '"' + literalPath(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';
  const start = root.replace(/\/+$/, '') + '/scripts/start.mjs';
  // Leading colon disables systemd variable expansion; percent specifiers are escaped separately.
  return `${marker}
[Unit]
Description=Shared human and model desktop gateway (user service)

[Service]
Type=simple
WorkingDirectory=${literalPath(root)}
ExecStart=:${quote(node)} ${quote(start)}
Restart=on-failure
RestartSec=3
KillMode=control-group
TimeoutStopSec=15
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
`;
}

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit', timeout: 30_000 });
  if (result.error || result.status !== 0)
    throw result.error || new Error(`${command} ${args.join(' ')} failed`);
}

function main(args) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  if (args.length === 1 && args[0] === '--print-unit') {
    if (process.platform !== 'linux') throw new Error('The systemd user unit is for Linux');
    process.stdout.write(renderUserUnit({ root, node: fs.realpathSync(process.execPath) }));
    return;
  }
  if (args.length) throw new Error('Usage: node scripts/install-service.mjs [--print-unit]');
  if (!isUnprivilegedLinux(process.platform, process.getuid?.(), process.geteuid?.()))
    throw new Error('Install the systemd user service as a non-root Linux user, without sudo.');
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Use Node.js 22+ to install the service.');
  if (fs.existsSync(legacyUnit))
    throw new Error('The old system-wide gateway unit still exists. Migrate it separately before installing the user service.');
  const node = fs.realpathSync(process.execPath);
  if (node.startsWith('/tmp/') || node.startsWith('/var/tmp/'))
    throw new Error('Use a persistent Node.js installation instead of a temporary runtime.');
  if (fs.existsSync(path.join(root, '.local/local-desktop/meshagent')) ||
      fs.existsSync(path.join(root, '.local/local-desktop/meshagent.msh')))
    throw new Error('This workspace contains a legacy privileged local Agent. Use a separate, authorized desktop Agent.');
  run('systemctl', ['--user', 'show', '--property=Version', '--value']);
  const directory = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user');
  const target = path.join(directory, service);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || !fs.readFileSync(target, 'utf8').startsWith(marker + '\n')))
    throw new Error('An unrelated systemd user unit already exists; it was not changed.');
  const working = fs.mkdtempSync(path.join(directory, '.rdp-forward-'));
  const candidate = path.join(working, service);
  try {
    fs.writeFileSync(candidate, renderUserUnit({ root, node }), { mode: 0o600, flag: 'wx' });
    run('systemd-analyze', ['--user', 'verify', candidate]);
    fs.renameSync(candidate, target);
  } finally {
    fs.rmSync(candidate, { force: true });
    fs.rmdirSync(working);
  }
  run('systemctl', ['--user', 'daemon-reload']);
  run('systemctl', ['--user', 'enable', '--now', service]);
  console.log('Installed the user service. Logs: journalctl --user -u rdp-forward -f');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
