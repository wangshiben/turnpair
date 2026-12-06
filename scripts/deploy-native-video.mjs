// SPDX-License-Identifier: MIT
// 仅供操作员在命令行使用，复用已鉴权的 Agent RPC 和文件隧道。
import fs from 'node:fs/promises';
import path from 'node:path';
import { readConfig } from '../src/config.mjs';
import { MeshControl } from '../src/mesh.mjs';
import { WindowsMaintenance, psString } from '../src/windows-maintenance.mjs';
import { buildNativeVideo } from '../native/desktop/scripts/build-native-video.mjs';

const config = readConfig();
const agentUrl = process.env.NATIVE_AGENT_URL;
if (!agentUrl) throw new Error('Set NATIVE_AGENT_URL to the HTTPS gateway origin, using wss://host:port/');
const url = new URL(agentUrl);
if (url.protocol !== 'wss:' || url.pathname !== '/' || url.username || url.password || url.search || url.hash) throw new Error('NATIVE_AGENT_URL must be a WSS origin');
const mesh = new MeshControl(config), maintenance = new WindowsMaintenance(config, mesh);
try {
  const devices = (await mesh.devices()).filter(d => d.online && /Windows/i.test(d.os));
  const target = process.argv[2] ? devices.find(d => d.id === process.argv[2]) : devices.length === 1 ? devices[0] : null;
  if (!target) throw new Error('Specify the nodeId of one online Windows device');
  const build = await buildNativeVideo(config.releaseDirectory);
  const filename = `capture-${build.sha256.slice(0, 16)}.exe`;
  const staged = `C:/ProgramData/SharedDesktopAgent/native-video/${filename}`;
  await maintenance.upload(target.id, build.output, staged);
  const result = await maintenance.powershell(target.id, `
    $dest=Join-Path $env:ProgramFiles 'SharedDesktopAgent\\native-video'
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    & "$env:SystemRoot\\System32\\icacls.exe" $dest '/inheritance:r' '/grant:r' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
    if($LASTEXITCODE -ne 0){throw 'Cannot protect native video directory'}
    $file=Join-Path $dest ${psString(filename)}
    if(!(Test-Path -LiteralPath $file)){Move-Item -LiteralPath ${psString(staged)} -Destination $file}
    if((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash.ToLowerInvariant() -ne ${psString(build.sha256)}){throw 'Installed capture hash mismatch'}
    @{installed=$true;bytes=(Get-Item -LiteralPath $file).Length} | ConvertTo-Json -Compress
  `);
  const file = config.nativeVideoFile;
  const previous = await fs.readFile(file, 'utf8').then(JSON.parse).catch(e => { if (e.code === 'ENOENT') return { devices: {} }; throw e; });
  const settings = { ...previous, agentUrl: url.href, devices: { ...previous.devices, [target.id]: { filename, sha256: build.sha256, profiles: previous.devices?.[target.id]?.profiles || {} } } };
  await fs.mkdir(path.dirname(file), { recursive: true });
  if (await fs.stat(file).catch(() => null)) await fs.copyFile(file, file + '.previous');
  await fs.writeFile(file + '.next', JSON.stringify(settings, null, 2), { mode: 0o600 }); await fs.rename(file + '.next', file);
  console.log(JSON.stringify({ nodeId: target.id, ...JSON.parse(result), configured: true, restartRequired: true }));
} finally { maintenance.close(); mesh.close(); }
