import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { displayEnvironment } from '../scripts/virtual-display.mjs';
import { HttpError } from './errors.mjs';
import { log } from './logging.mjs';
import { WindowsFrameProbe } from './windows-frame-probe.mjs';

const helper = fileURLToPath(new URL('../scripts/frame-probe.py', import.meta.url));
export class FrameProbe {
  constructor(config, mesh) { this.config = config; this.current = null; this.windows = mesh ? new WindowsFrameProbe(config, mesh) : null; }
  status(session) {
    if (session.desktop.platform === 'win32' && this.windows) return this.windows.status(session);
    const available = process.platform === 'linux' && Boolean(this.config.localDesktopNodeId) && session.desktop.nodeId === this.config.localDesktopNodeId;
    const active = this.current?.sessionId === session.id ? this.current : null;
    return { available, reason: available ? null : '双端测试支持 Windows Agent 和已配置的本机 GNOME/X11；浏览器帧率检测仍可使用。',
      ...(active ? { id: active.id, state: active.state, sourceFps: active.sourceFps, sourceAverageFps: active.sourceAverageFps,
        totalFrames: active.totalFrames, marker: active.marker, screenRefreshHz: active.screenRefreshHz,
        startedAt: active.startedAt, durationSeconds: active.durationSeconds,
        remainingSeconds: Math.max(0, active.durationSeconds - (Date.now() - Date.parse(active.startedAt)) / 1000),
        message: active.message } : { state: 'idle' }) };
  }
  start(session) {
    if (session.desktop.platform === 'win32' && this.windows) return this.windows.start(session);
    if (!this.status(session).available) throw new HttpError(409, 'probe_unavailable', this.status(session).reason);
    if (session.owner !== 'human' || session.desktop.state !== 'connected') throw new HttpError(409, 'probe_requires_human', '请先人工接管并连接桌面，再运行双端检测。');
    if (this.current?.child) throw new HttpError(409, 'probe_busy', '已有双端检测正在运行，请先停止。');
    let env;
    try { env = displayEnvironment(); }
    catch { throw new HttpError(409, 'probe_display_unavailable', '未找到唯一的 GNOME/X11 会话，请配置本机 X11 显示。'); }
    const xrandr = spawnSync('xrandr', ['--current'], { env, encoding: 'utf8', timeout: 3000 });
    const refresh = Number(xrandr.stdout?.match(/\b(\d+(?:\.\d+)?)\*/)?.[1]);
    const active = this.current = { id: randomUUID(), sessionId: session.id, state: 'starting', sourceFps: null,
      sourceAverageFps: null, totalFrames: 0, marker: null, startedAt: new Date().toISOString(), durationSeconds: 15,
      screenRefreshHz: refresh || null, message: null };
    const child = active.child = spawn('python3', [helper], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ seconds: active.durationSeconds, targetFps: Math.min(refresh || 60, 120),
      expectedWidth: session.desktop.frame.canvas.width, expectedHeight: session.desktop.frame.canvas.height }));
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      try {
        const data = JSON.parse(line);
        if (data.type === 'ready' && active.state === 'starting') {
          active.marker = data.marker; active.state = 'running'; active.startedAt = new Date().toISOString();
        }
        if (data.type === 'sample' || data.type === 'complete') {
          active.sourceFps = data.fps; active.sourceAverageFps = data.averageFps; active.totalFrames = data.frames;
        }
      } catch { /* 只读取随包组件输出的结构化样本。 */ }
    });
    child.stderr.on('data', () => {});
    const failed = () => { active.state = 'error'; active.message = '桌面检测未能启动；请检查 GNOME/X11 会话、Python 3 和 libX11。'; };
    child.on('error', failed);
    child.once('close', code => {
      clearTimeout(active.timer); clearTimeout(active.killTimer); active.child = null;
      if (active.state !== 'stopped') {
        if (code === 0) active.state = 'complete'; else failed();
      }
      lines.close();
      log('frame_probe_closed', { session: session.id, state: active.state, sourceAverageFps: active.sourceAverageFps });
    });
    active.timer = setTimeout(() => this.stop(session.id), (active.durationSeconds + 3) * 1000);
    active.timer.unref();
    log('frame_probe_started', { session: session.id, durationSeconds: active.durationSeconds });
    return this.status(session);
  }
  stop(sessionId) {
    this.windows?.stop(sessionId);
    if (this.current?.sessionId !== sessionId || !this.current.child) return;
    const active = this.current;
    active.state = 'stopped'; clearTimeout(active.timer);
    active.child.kill('SIGTERM');
    if (!active.killTimer) {
      active.killTimer = setTimeout(() => active.child?.kill('SIGKILL'), 2000);
      active.killTimer.unref();
    }
  }
  sessionChanged(session) {
    const active = this.windows?.current;
    if (active?.sessionId === session.id && active.live &&
      (session.desktop.frame.canvas.width !== active.width || session.desktop.frame.canvas.height !== active.height)) {
      this.windows.stop(session.id);
    }
  }
  close() { if (this.current) this.stop(this.current.sessionId); this.windows?.close(); }
}
