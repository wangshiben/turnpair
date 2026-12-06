import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { HttpError } from './errors.mjs';
import { log } from './logging.mjs';
import { GamepadTrace } from './gamepad-trace.mjs';
import { loadAgentScript } from './agent-scripts.mjs';

const startGamepad = loadAgentScript('gamepad-start');
const stopGamepad = loadAgentScript('gamepad-stop');

const prefix = 'SHARED_DESKTOP_GAMEPAD ';
const validId = (id) => /^[a-f0-9-]{36}$/.test(id);
// 合并模拟轴移动时须保留按键和扳机的按下状态。
const digitalState = (packet) =>
  packet.readUInt16LE(4) | (packet[6] > 30 ? 0x10000 : 0) | (packet[7] > 30 ? 0x20000 : 0);
const maxQueuedReports = 32,
  maxQueueAgeMs = 250;
const browserStopReasons = new Set([
  'browser-stop',
  'page-blur',
  'page-hidden',
  'controller-disconnected',
  'controller-missing',
  'control-lost',
  'manual-pause',
  'session-reset',
  'input-error',
]);
const nativeExitReasons = new Set([
  'stop-command',
  'input-pipe-closed',
  'invalid-packet',
  'submit-failed',
  'idle-timeout',
  'agent-watchdog',
  'process-exited',
  'unknown',
]);
const neutralReport = () => normalizeGamepad({ buttons: 0, triggers: [0, 0], sticks: [0, 0, 0, 0] });
export function normalizeGamepad(value) {
  if (
    !value ||
    !Number.isInteger(value.buttons) ||
    value.buttons < 0 ||
    value.buttons > 65535 ||
    value.buttons & 0x0800 ||
    !Array.isArray(value.triggers) ||
    value.triggers.length !== 2 ||
    value.triggers.some((n) => !Number.isInteger(n) || n < 0 || n > 255) ||
    !Array.isArray(value.sticks) ||
    value.sticks.length !== 4 ||
    value.sticks.some((n) => !Number.isInteger(n) || n < -32768 || n > 32767)
  ) {
    throw new HttpError(
      400,
      'invalid_gamepad',
      'Expected an Xbox button mask, two byte triggers and four signed 16-bit stick axes'
    );
  }
  const report = Buffer.alloc(16);
  report.set([0x47, 0x50, 1, 1]);
  report.writeUInt16LE(value.buttons, 4);
  report.set(value.triggers, 6);
  value.sticks.forEach((axis, i) => report.writeInt16LE(axis, 8 + i * 2));
  return report;
}

export function gamepadStartScript({ id, platform, files, cached = false }) {
  if (!validId(id) || !['win32', 'linux'].includes(platform)) throw new Error('Invalid gamepad target');
  const windows = platform === 'win32';
  const expected = windows
    ? ['SharedDesktopGamepad.exe', 'ViGEmClient.dll']
    : ['shared-desktop-gamepad-linux-x64'];
  if (
    files.length !== expected.length ||
    files.some((file, i) => file.name !== expected[i] || !Buffer.isBuffer(file.bytes))
  )
    throw new Error('Invalid gamepad assets');
  const hash = createHash('sha256')
    .update(Buffer.concat(files.map((file) => file.bytes)))
    .digest('hex')
    .slice(0, 16);
  const args = {
    id,
    platform,
    cached,
    hash,
    files: files.map((file) => ({
      name: file.name,
      sha256: createHash('sha256').update(file.bytes).digest('hex'),
      ...(cached ? {} : { base64: file.bytes.toString('base64') }),
    })),
  };
  return `${startGamepad}(${JSON.stringify(args)});`;
}

export function gamepadReportCommand(id, packet, trace) {
  if (!validId(id) || !Buffer.isBuffer(packet) || packet.length !== 16)
    throw new Error('Invalid gamepad packet');
  let metadata = '';
  if (
    trace &&
    Number.isSafeInteger(trace.sequence) &&
    trace.sequence >= 0 &&
    trace.sequence <= 0xffffffff &&
    Number.isInteger(trace.remaining) &&
    trace.remaining >= 0
  ) {
    const meta = Buffer.alloc(16);
    meta.set([0x47, 0x50, 1, 3]);
    meta.writeUInt32LE(trace.sequence, 4);
    meta.writeUInt32LE(Math.min(trace.remaining, 7200000), 8);
    metadata = meta.toString('hex');
  }
  return {
    action: 'msg',
    type: 'shared-desktop-gamepad',
    id,
    packet: metadata + packet.toString('hex'),
    ...(metadata ? { sequence: trace.sequence, tracing: trace.remaining > 0 } : {}),
  };
}
export function gamepadStopScript(id) {
  if (!validId(id)) throw new Error('Invalid gamepad ID');
  return `${stopGamepad}(${JSON.stringify(id)});`;
}

export class GamepadBridge extends EventEmitter {
  constructor(config, mesh) {
    super();
    this.config = config;
    this.mesh = mesh;
    this.active = new Map();
    this.trace = new GamepadTrace(
      config.gamepadTraceDirectory ||
        path.join(config.releaseDirectory || '.local/releases', '..', 'gamepad-trace')
    );
    this.listener = (message) => this.receive(message);
    this.disconnected = () => {
      for (const active of this.active.values())
        if (active.live) this.stop(active.sessionId, '控制通道断开，手柄已释放', 'mesh-disconnected');
    };
    mesh.on?.('agentConsole', this.listener);
    mesh.on?.('disconnected', this.disconnected);
    this.timer = setInterval(() => this.flush(), 16);
    this.timer.unref();
  }
  status(session, viewer) {
    const activeGamepad = this.active.get(session.id);
    return {
      available: session.desktop.platform === 'linux',
      platform: session.desktop.platform,
      state: activeGamepad?.state || 'idle',
      id: activeGamepad?.id,
      message: activeGamepad?.message,
      code: activeGamepad?.code,
      reports: activeGamepad?.reports || 0,
      suspended: Boolean(activeGamepad?.suspended),
      suspendReason: activeGamepad?.suspendReason,
      diagnostics: activeGamepad?.state === 'running' ? activeGamepad.diagnostics || null : null,
      trace: this.trace.status(),
      ...(viewer ? { attached: activeGamepad?.viewer === viewer && Boolean(activeGamepad?.live) } : {}),
    };
  }
  changed(active) {
    this.emit('state', { sessionId: active.sessionId, status: this.status(active.session) });
  }
  async start(session, actor, generation, viewer) {
    session.check(actor, generation);
    if (actor.role !== 'human') throw new HttpError(403, 'human_required', '手柄转发需人工控制');
    if (session.desktop.platform === 'win32')
      throw new HttpError(
        409,
        'gamepad_staging_unsupported',
        'Windows 手柄暂不可用：需要经过验证的安全安装路径。'
      );
    if (session.desktop.platform !== 'linux')
      throw new HttpError(409, 'gamepad_unsupported', '当前平台不支持虚拟手柄');
    if (
      [...this.active.values()].some(
        (activeGamepad) => activeGamepad.nodeId === session.desktop.nodeId && activeGamepad.live
      )
    )
      throw new HttpError(409, 'gamepad_busy', '此设备已有手柄连接，请先停止');
    const active = {
      id: randomUUID(),
      nodeId: session.desktop.nodeId,
      sessionId: session.id,
      session,
      viewer,
      generation,
      state: 'starting',
      live: true,
      reports: 0,
      pending: [],
      lastInput: Date.now(),
      sequence: -1,
    };
    this.trace.activate();
    this.active.set(session.id, active);
    this.changed(active);
    this.trace.record('start', {
      id: active.id,
      session: session.id,
      nodeId: active.nodeId,
      generation,
    });
    try {
      const names = ['shared-desktop-gamepad-linux-x64'];
      const files = await Promise.all(
        names.map(async (name) => ({
          name,
          bytes: await fs.readFile(path.join(this.config.releaseDirectory || '.local/releases', name)),
        }))
      );
      if (files.some((file) => file.bytes.length > 512 * 1024 || file.bytes.length < 64))
        throw new Error('Invalid bundled gamepad helper');
      await this.mesh.connect();
      session.check(actor, generation);
      if (!active.live) return this.status(session);
      active.sent = true;
      active.files = files;
      await this.launch(active, true);
      log('gamepad_started', { session: session.id, platform: session.desktop.platform });
    } catch (error) {
      this.fail(
        active,
        error.code === 'ENOENT'
          ? '手柄组件尚未构建，请运行 npm run build:gamepad'
          : '无法启动远程手柄，请重试',
        'launch_failed'
      );
    }
    return this.status(session);
  }
  async launch(active, cached) {
    const attempt = (active.launchAttempt || 0) + 1;
    active.launchAttempt = attempt;
    clearTimeout(active.readyTimer);
    await this.mesh.agentConsole(
      active.nodeId,
      gamepadStartScript({
        ...active,
        platform: active.session.desktop.platform,
        files: active.files,
        cached,
      })
    );
    if (active.state === 'starting' && active.launchAttempt === attempt) {
      active.readyTimer = setTimeout(
        () => this.fail(active, '启动手柄超时，请检查被控端驱动', 'start_timeout'),
        cached ? 12000 : 30000
      );
      active.readyTimer.unref();
    }
  }
  report(session, actor, generation, viewer, value) {
    session.check(actor, generation);
    const activeGamepad = this.active.get(session.id);
    if (
      !activeGamepad ||
      activeGamepad.viewer !== viewer ||
      activeGamepad.generation !== generation ||
      activeGamepad.state !== 'running' ||
      value.id !== activeGamepad.id
    )
      throw new HttpError(409, 'gamepad_not_attached', '请先启用手柄转发');
    if (
      !Number.isSafeInteger(value.sequence) ||
      value.sequence < 0 ||
      value.sequence <= activeGamepad.sequence
    )
      throw new HttpError(400, 'invalid_gamepad_sequence', 'Invalid gamepad sequence');
    const packet = normalizeGamepad(value);
    const now = Date.now(),
      digital = digitalState(packet);
    if (activeGamepad.suspended) {
      // 恢复时只丢弃服务端生成的中立心跳。以手柄的下一份完整快照为准，避免重放旧的按键。
      activeGamepad.pending = activeGamepad.pending.filter((p) => p.edge);
      activeGamepad.suspended = false;
      activeGamepad.suspendReason = undefined;
      log('gamepad_resumed', {
        session: activeGamepad.sessionId,
        platform: activeGamepad.session.desktop.platform,
      });
      this.changed(activeGamepad);
    }
    activeGamepad.sequence = value.sequence;
    activeGamepad.lastInput = now;
    this.trace.record('gateway-receive', {
      id: activeGamepad.id,
      sequence: value.sequence,
      packet: packet.toString('hex'),
      queue: activeGamepad.pending.length,
    });
    const tail = activeGamepad.pending.at(-1);
    if (activeGamepad.pending.length && tail?.digital === digital) {
      this.trace.record('gateway-coalesce', {
        id: activeGamepad.id,
        replaced: tail.sequence,
        sequence: value.sequence,
      });
      tail.packet = packet;
      tail.sequence = value.sequence;
      tail.source = undefined;
    } else {
      if (activeGamepad.pending.length >= maxQueuedReports) {
        this.fail(activeGamepad, '手柄输入积压，已释放并等待自动重连', 'input_backlog');
        return;
      }
      activeGamepad.pending.push({ packet, digital, at: now, sequence: value.sequence });
    }
  }
  suspend(session, actor, generation, viewer, value) {
    session.check(actor, generation);
    const activeGamepad = this.active.get(session.id);
    if (
      !activeGamepad ||
      activeGamepad.viewer !== viewer ||
      activeGamepad.generation !== generation ||
      activeGamepad.state !== 'running' ||
      value.id !== activeGamepad.id
    )
      throw new HttpError(409, 'gamepad_not_attached', '手柄连接已改变');
    const reason = browserStopReasons.has(value.reason) ? value.reason : 'browser-stop';
    this.suspendActive(activeGamepad, reason);
  }
  suspendActive(activeGamepad, reason) {
    if (activeGamepad.suspended) return;
    activeGamepad.suspended = true;
    activeGamepad.suspendReason = reason;
    activeGamepad.pending.length = 0;
    activeGamepad.pending.push({
      packet: neutralReport(),
      digital: 0,
      at: Date.now(),
      sequence: 0,
      source: 'neutral',
      edge: true,
    });
    log('gamepad_suspended', {
      session: activeGamepad.sessionId,
      platform: activeGamepad.session.desktop.platform,
      reason,
      inputIdleMs: Date.now() - activeGamepad.lastInput,
    });
    this.trace.record('suspend', { id: activeGamepad.id, reason });
    this.changed(activeGamepad);
  }
  flush() {
    for (const activeGamepad of this.active.values()) {
      if (activeGamepad.state !== 'running') continue;
      if (Date.now() - activeGamepad.lastInput > 1500) this.suspendActive(activeGamepad, 'input-timeout');
      if (
        activeGamepad.suspended &&
        !activeGamepad.pending.length &&
        Date.now() - (activeGamepad.lastForwardedAt || 0) >= 250
      ) {
        activeGamepad.pending.push({
          packet: neutralReport(),
          digital: 0,
          at: Date.now(),
          sequence: 0,
          source: 'neutral',
        });
      }
      if (!activeGamepad.pending.length || activeGamepad.sending) continue;
      if (Date.now() - activeGamepad.pending[0].at > maxQueueAgeMs) {
        this.fail(activeGamepad, '手柄输入积压，已释放并等待自动重连', 'input_backlog');
        continue;
      }
      const { packet, sequence, at, source } = activeGamepad.pending.shift();
      activeGamepad.sending = true;
      activeGamepad.lastForwardedAt = Date.now();
      const capture = this.trace.status();
      this.trace.record('gateway-send', {
        id: activeGamepad.id,
        sequence,
        source: source || 'browser',
        queue: activeGamepad.pending.length,
        queuedMs: Date.now() - at,
        packet: packet.toString('hex'),
      });
      const tracing = capture.active || activeGamepad.tracing;
      activeGamepad.tracing = capture.active;
      try {
        this.mesh.send({
          ...gamepadReportCommand(
            activeGamepad.id,
            packet,
            tracing
              ? {
                  sequence,
                  remaining: capture.active ? Math.max(0, capture.until - Date.now()) : 0,
                }
              : null
          ),
          nodeid: activeGamepad.nodeId,
        });
        activeGamepad.reports++;
      } catch {
        this.fail(activeGamepad, '手柄传输中断', 'transport_failed');
      } finally {
        activeGamepad.sending = false;
      }
    }
  }
  receive(message) {
    if (typeof message.value !== 'string' || !message.value.startsWith(prefix)) return;
    let data;
    try {
      data = JSON.parse(message.value.slice(prefix.length));
    } catch {
      return;
    }
    const activeGamepad = [...this.active.values()].find(
      (candidate) => candidate.id === data.id && candidate.nodeId === message.nodeid
    );
    if (!activeGamepad) return;
    if (data.type === 'trace') {
      if (Array.isArray(data.events) && data.events.length <= 256)
        this.trace.record('native-batch', {
          id: activeGamepad.id,
          events: data.events,
          agentReceived: data.agentReceived,
          agentWall: data.agentWall,
          batch: data.batch,
          dropped: data.dropped,
        });
      return;
    }
    this.trace.record('remote-' + data.type, { id: activeGamepad.id, data });
    if (data.type === 'closed') {
      activeGamepad.live = false;
      clearTimeout(activeGamepad.readyTimer);
      if (['running', 'starting'].includes(activeGamepad.state)) {
        activeGamepad.state = 'stopped';
        activeGamepad.message = '远程手柄已断开';
      }
      const nativeReason = nativeExitReasons.has(data.reason) ? data.reason : 'unknown';
      log('gamepad_closed', {
        session: activeGamepad.sessionId,
        platform: activeGamepad.session.desktop.platform,
        exitCode: data.exitCode,
        reason: activeGamepad.stopReason || nativeReason,
        nativeReason,
        inputIdleMs: Date.now() - activeGamepad.lastInput,
        reports: activeGamepad.reports,
      });
      this.changed(activeGamepad);
      return;
    }
    if (!['starting', 'running'].includes(activeGamepad.state)) return;
    if (data.type === 'rumble' && activeGamepad.state === 'running') {
      const byte = (value) => Number.isInteger(value) && value >= 0 && value <= 255;
      if (!byte(data.large) || !byte(data.small) || !Number.isInteger(data.durationMs)) return;
      const durationMs = Math.max(1, Math.min(2000, data.durationMs));
      const now = Date.now();
      // 游戏可能重复发送相同的振动报告。保持浏览器手柄持续振动，同时控制观看端 WebSocket 的消息量。
      if (
        activeGamepad.lastRumble &&
        now - activeGamepad.lastRumble.at < 16 &&
        activeGamepad.lastRumble.large === data.large &&
        activeGamepad.lastRumble.small === data.small
      )
        return;
      activeGamepad.lastRumble = { at: now, large: data.large, small: data.small };
      this.emit('rumble', {
        sessionId: activeGamepad.sessionId,
        viewer: activeGamepad.viewer,
        large: data.large,
        small: data.small,
        durationMs,
      });
      return;
    }
    if (data.type === 'assets-needed' && activeGamepad.state === 'starting' && !activeGamepad.installing) {
      activeGamepad.installing = true;
      log('gamepad_installing', {
        session: activeGamepad.sessionId,
        platform: activeGamepad.session.desktop.platform,
      });
      void this.launch(activeGamepad, false).catch(() =>
        this.fail(activeGamepad, '无法更新远程手柄组件，请重试', 'launch_failed')
      );
      return;
    }
    if (data.type === 'idle') {
      if (Number.isSafeInteger(data.idleMs) && data.idleMs >= 0)
        log('gamepad_input_idle', {
          session: activeGamepad.sessionId,
          platform: activeGamepad.session.desktop.platform,
          nativeIdleMs: data.idleMs,
          gatewayInputIdleMs: Date.now() - activeGamepad.lastInput,
          reports: activeGamepad.reports,
        });
      return;
    }
    if (data.type === 'sample' && activeGamepad.state === 'running') {
      const mask = (n) => Number.isInteger(n) && n >= 0 && n <= 65535;
      const triggers = (v) =>
        Array.isArray(v) && v.length === 2 && v.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
      if (
        !mask(data.receivedButtons) ||
        !triggers(data.receivedTriggers) ||
        !Number.isSafeInteger(data.reports) ||
        data.reports < 0
      )
        return;
      activeGamepad.diagnostics = {
        receivedButtons: data.receivedButtons,
        receivedTriggers: data.receivedTriggers,
        reports: data.reports,
        sampledAt: Date.now(),
        ...(mask(data.xinputButtons) &&
        triggers(data.xinputTriggers) &&
        Number.isInteger(data.xinputIndex) &&
        data.xinputIndex >= 0 &&
        data.xinputIndex < 4
          ? {
              xinputButtons: data.xinputButtons,
              xinputTriggers: data.xinputTriggers,
              xinputIndex: data.xinputIndex,
            }
          : {}),
      };
      this.changed(activeGamepad);
      return;
    }
    if (data.type === 'error') {
      const messages = {
        driver_missing: 'Windows 缺少 ViGEmBus 驱动，请在被控端运行包内 install-gamepad-driver.cmd',
        uinput_missing: 'Linux 需要启用 uinput，并允许 Agent 访问 /dev/uinput',
        already_attached: '被控端仍有手柄连接未释放，稍后自动重试',
        client_missing: '被控端无法加载 ViGEmClient.dll，请检查手柄组件',
        target_failed: 'ViGEmBus 无法创建虚拟 Xbox 手柄，请检查驱动和已有手柄',
        launch_failed: '被控端手柄组件启动失败，详情见服务端手柄日志',
        process_exited: '被控端手柄进程异常退出，稍后自动重试',
      };
      log('gamepad_remote_error', {
        session: activeGamepad.sessionId,
        platform: activeGamepad.session.desktop.platform,
        code: String(data.code || 'remote_error').slice(0, 64),
        detail: String(data.message || '').slice(0, 300),
        exitCode: data.exitCode,
      });
      this.fail(
        activeGamepad,
        messages[data.code] || '远程虚拟手柄启动失败，请检查被控端组件',
        String(data.code || 'remote_error')
      );
      return;
    }
    if (data.type === 'ready' && activeGamepad.state === 'starting') {
      clearTimeout(activeGamepad.readyTimer);
      delete activeGamepad.files;
      activeGamepad.state = 'running';
      activeGamepad.lastInput = Date.now();
      this.changed(activeGamepad);
      log('gamepad_ready', {
        session: activeGamepad.sessionId,
        platform: activeGamepad.session.desktop.platform,
      });
    }
  }
  fail(activeGamepad, message, code) {
    if (this.active.get(activeGamepad.sessionId) !== activeGamepad) return;
    this.stop(activeGamepad.sessionId, message, code);
    activeGamepad.live = false;
    activeGamepad.state = 'error';
    activeGamepad.message = message;
    activeGamepad.code = code;
    this.changed(activeGamepad);
    log('gamepad_failed', {
      session: activeGamepad.sessionId,
      platform: activeGamepad.session.desktop.platform,
      code,
    });
  }
  stop(id, message = '手柄转发已停止', reason = 'requested') {
    const activeGamepad = this.active.get(id);
    if (!activeGamepad || activeGamepad.stopping) return;
    activeGamepad.stopping = true;
    activeGamepad.stopReason = reason;
    log('gamepad_stopping', {
      session: activeGamepad.sessionId,
      platform: activeGamepad.session.desktop.platform,
      reason,
      inputIdleMs: Date.now() - activeGamepad.lastInput,
      reports: activeGamepad.reports,
      queued: activeGamepad.pending.length,
    });
    this.trace.record('stop', {
      id: activeGamepad.id,
      message,
      reason,
      pending: activeGamepad.pending.map((p) => p.sequence),
    });
    clearTimeout(activeGamepad.readyTimer);
    activeGamepad.pending.length = 0;
    if (!activeGamepad.sent) activeGamepad.live = false;
    else if (activeGamepad.live)
      void this.mesh
        .agentConsole(activeGamepad.nodeId, gamepadStopScript(activeGamepad.id))
        .catch(() => {});
    if (activeGamepad.state !== 'error') {
      activeGamepad.state = 'stopped';
      activeGamepad.message = message;
    }
    this.changed(activeGamepad);
  }
  sessionChanged(session) {
    const activeGamepad = this.active.get(session.id);
    if (
      activeGamepad?.live &&
      (session.closed ||
        session.desktop.state !== 'connected' ||
        session.owner !== 'human' ||
        session.generation !== activeGamepad.generation)
    ) {
      const reason = session.closed
        ? 'session-closed'
        : session.desktop.state !== 'connected'
          ? 'desktop-disconnected'
          : 'control-changed';
      this.stop(session.id, undefined, reason);
    }
  }
  viewerClosed(viewer) {
    for (const activeGamepad of this.active.values())
      if (activeGamepad.viewer === viewer && activeGamepad.live)
        this.stop(activeGamepad.sessionId, undefined, 'viewer-closed');
  }
  stopForViewer(sessionId, viewer, reason) {
    if (this.active.get(sessionId)?.viewer === viewer)
      this.stop(sessionId, undefined, browserStopReasons.has(reason) ? reason : 'browser-stop');
  }
  releaseSession(sessionId) {
    this.stop(sessionId, undefined, 'session-released');
    this.active.delete(sessionId);
  }
  browserTrace(session, actor, generation, viewer, value) {
    session.check(actor, generation);
    const capture = this.trace.status(),
      activeGamepad = this.active.get(session.id);
    if (
      actor.role !== 'human' ||
      !capture.active ||
      value.capture !== capture.id ||
      (activeGamepad?.live && activeGamepad.viewer !== viewer)
    )
      return;
    const now = Date.now();
    if (
      now - (viewer.gamepadTraceAt || 0) < 100 ||
      !Array.isArray(value.events) ||
      value.events.length > 256 ||
      JSON.stringify(value).length > 120000
    )
      return;
    viewer.gamepadTraceAt = now;
    return this.trace.record('browser-batch', {
      id: value.id,
      session: session.id,
      browserWall: value.browserWall,
      browserMono: value.browserMono,
      timeOrigin: value.timeOrigin,
      ticks: value.ticks,
      maxGap: value.maxGap,
      dropped: value.dropped,
      events: value.events,
    });
  }
  close() {
    clearInterval(this.timer);
    for (const activeGamepad of this.active.values())
      if (activeGamepad.live) this.stop(activeGamepad.sessionId, undefined, 'gateway-close');
    this.mesh.off?.('agentConsole', this.listener);
    this.mesh.off?.('disconnected', this.disconnected);
    this.trace.close();
  }
}
