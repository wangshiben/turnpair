// 通过强制启用 Linux DRM 连接器复用已有的 GNOME/X11 会话，无需额外启动 X 服务、桌面会话或内核模块。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../src/config.mjs';

function target() {
  if (process.platform !== 'linux' || process.getuid() !== 0) throw new Error('Virtual display setup requires Linux and root.');
  const connector = process.env.VIRTUAL_DRM_CONNECTOR || '';
  const output = process.env.VIRTUAL_XRANDR_OUTPUT || '';
  const match = connector.match(/^card(\d+)-([A-Za-z0-9-]+)$/);
  if (!match || !/^[A-Za-z0-9-]+$/.test(output)) {
    throw new Error('Set VIRTUAL_DRM_CONNECTOR and VIRTUAL_XRANDR_OUTPUT to the matching DRM/XRandR connector names.');
  }
  const status = `/sys/class/drm/${connector}/status`;
  if (!fs.existsSync(status)) throw new Error(`DRM connector does not exist: ${connector}`);
  return { connector, output, status, hotplug: `/sys/kernel/debug/dri/${match[1]}/${match[2]}/trigger_hotplug` };
}

export function displayEnvironment() {
  if (process.env.VIRTUAL_X11_DISPLAY && process.env.VIRTUAL_XAUTHORITY) {
    return { ...process.env, DISPLAY: process.env.VIRTUAL_X11_DISPLAY, XAUTHORITY: process.env.VIRTUAL_XAUTHORITY };
  }
  const processes = spawnSync('ps', ['-C', 'gnome-shell', '-o', 'pid='], { encoding: 'utf8', timeout: 5000 });
  const candidates = [];
  for (const pid of (processes.stdout || '').trim().split(/\s+/).filter(Boolean)) {
    try {
      const env = Object.fromEntries(fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean).map(line => {
        const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)];
      }));
      if (env.XDG_SESSION_TYPE === 'x11' && env.DISPLAY && env.XAUTHORITY) {
        candidates.push({ ...process.env, DISPLAY: env.DISPLAY, XAUTHORITY: env.XAUTHORITY });
      }
    } catch { /* 图形会话可能已经退出。 */ }
  }
  if (candidates.length !== 1) throw new Error('Log into one GNOME X11 session, or set VIRTUAL_X11_DISPLAY and VIRTUAL_XAUTHORITY explicitly.');
  return candidates[0];
}

function xrandr(env, args, allowExisting = false) {
  const result = spawnSync('xrandr', args, { env, encoding: 'utf8', timeout: 10_000 });
  if (result.error) throw result.error;
  if (result.status !== 0 && !(allowExisting && /BadName/.test(result.stderr))) {
    throw new Error(`xrandr ${args[0]} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

function hotplug(display) {
  // AMD 提供显式热插拔触发器，其他驱动可能会在查询时更新。
  if (fs.existsSync(display.hotplug)) fs.writeFileSync(display.hotplug, '1\n');
}

export async function enableVirtualDisplay() {
  const display = target();
  const env = displayEnvironment();
  let query = xrandr(env, ['--query']);
  if (!query.split('\n').some(line => line.startsWith(`${display.output} `))) {
    throw new Error(`XRandR output not found: ${display.output}`);
  }
  // 检查指定的名称是否指向同一硬件连接器。
  const properties = xrandr(env, ['--prop']);
  const block = properties.split(/\n(?=\S)/).find(block => block.startsWith(`${display.output} `));
  const connectorId = fs.readFileSync(`/sys/class/drm/${display.connector}/connector_id`, 'utf8').trim();
  if (block?.match(/\bCONNECTOR_ID:\s*(\d+)/)?.[1] !== connectorId) {
    throw new Error('The configured DRM connector and XRandR output do not match.');
  }
  const forced = fs.readFileSync(display.status, 'utf8').trim() === 'disconnected';
  try {
    if (forced) { fs.writeFileSync(display.status, 'on\n'); hotplug(display); }
    for (let attempt = 0; attempt < 20; attempt++) {
      query = xrandr(env, ['--query']);
      if (query.split('\n').some(line => line.startsWith(`${display.output} connected`))) break;
      if (attempt === 19) throw new Error('The GPU driver did not activate the forced connector.');
      await delay(250);
    }
    const mode = 'rdp-forward-1280x720';
    // 使用标准 720p、60 Hz 时序。上次配置若中途停止，模式可能已存在。
    xrandr(env, ['--newmode', mode, '74.25', '1280', '1390', '1430', '1650', '720', '725', '730', '750', '+HSync', '+VSync'], true);
    xrandr(env, ['--addmode', display.output, mode]);
    xrandr(env, ['--output', display.output, '--mode', mode, '--primary']);
    const active = xrandr(env, ['--current']).split('\n').find(line => line.startsWith(`${display.output} connected`));
    if (!active?.includes('1280x720+')) throw new Error('The requested virtual display mode did not become active.');
    console.log(`Virtual display: ${display.output}, 1280x720, existing GNOME session ${env.DISPLAY}`);
  } catch (error) {
    if (forced) {
      try { fs.writeFileSync(display.status, 'detect\n'); hotplug(display); } catch { /* 保留最初的配置错误。 */ }
    }
    throw error;
  }
}

export function disableVirtualDisplay() {
  const display = target();
  fs.writeFileSync(display.status, 'detect\n'); hotplug(display);
  console.log('Connector returned to automatic detection. Set LOCAL_VIRTUAL_DISPLAY=0 to disable startup restoration.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  loadEnv();
  if (process.argv.includes('--disable')) disableVirtualDisplay();
  else await enableVirtualDisplay();
}
