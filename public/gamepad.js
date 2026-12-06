// 将 W3C 标准手柄布局映射到 Xbox/XInput，XInput 的 Y 轴正方向向上。
export function xboxState(pad, deadzone = 0.12) {
  if (!pad || pad.mapping !== 'standard' || pad.axes.length < 4 || pad.buttons.length < 16) return null;
  const pressed = index => pad.buttons[index]?.pressed || pad.buttons[index]?.value > 0.5;
  const masks = [0x1000, 0x2000, 0x4000, 0x8000, 0x100, 0x200, 0, 0, 0x20, 0x10, 0x40, 0x80, 1, 2, 4, 8, 0x400];
  let buttons = 0; masks.forEach((mask, index) => { if (pressed(index)) buttons |= mask; });
  const triggers = [6, 7].map(index => Math.round(Math.max(0, Math.min(1, pad.buttons[index]?.value || 0)) * 255));
  const sticks = pad.axes.slice(0, 4).map((value, index) => {
    value = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
    const magnitude = Math.abs(value);
    value = magnitude <= deadzone ? 0 : Math.sign(value) * (magnitude - deadzone) / (1 - deadzone);
    if (index % 2) value = -value;
    return Math.round(value * (value < 0 ? 32768 : 32767));
  });
  return { buttons, triggers, sticks };
}

const digitalState = state => state.buttons | (state.triggers[0] > 30 ? 0x10000 : 0) | (state.triggers[1] > 30 ? 0x20000 : 0);
export function pressedButtons(mask, triggers = []) {
  const names = [[0x1000,'A'],[0x2000,'B'],[0x4000,'X'],[0x8000,'Y'],[0x100,'LB'],[0x200,'RB'],
    [0x20,'Back'],[0x10,'Start'],[0x40,'LS'],[0x80,'RS'],[1,'↑'],[2,'↓'],[4,'←'],[8,'→'],[0x400,'Guide']];
  const pressed = names.filter(([bit]) => mask & bit).map(([,name]) => name);
  if (triggers[0] > 30) pressed.push('LT'); if (triggers[1] > 30) pressed.push('RT');
  return pressed.join(' + ') || '无';
}

export class BrowserGamepad {
  constructor({ canControl, getSocket, getGeneration, element = id => document.getElementById(id), runtime = globalThis }) {
    this.canControl = canControl; this.getSocket = getSocket; this.getGeneration = getGeneration; this.element = element;
    this.runtime = runtime; this.enabled = true; this.rumbleEnabled = true; this.retryAt = 0;
    this.remote = { state: 'idle' }; this.sequence = 0; this.lastAt = 0; this.lastState = ''; this.lastDigital = null; this.pending = false;
    this.rumbleState = 'unknown'; this.rumblePad = null; this.rumbleTimer = null; this.rumbleToken = 0;
    this.traceEvents = []; this.traceAt = 0; this.traceTicks = 0; this.traceMaxGap = 0;
    element('gamepad-toggle').onclick = () => this.toggle();
    const rumbleToggle = element('gamepad-rumble-toggle');
    if (rumbleToggle) {
      rumbleToggle.checked = true;
      rumbleToggle.onchange = () => this.setRumbleEnabled(rumbleToggle.checked);
    }
    this.poll = now => {
      this.tick(now);
      this.timer = this.remote.state === 'running' && this.remote.attached !== false
        ? runtime.requestAnimationFrame(this.poll) : runtime.setTimeout(() => this.poll(), 500);
    };
    this.poll();
    runtime.addEventListener('blur', () => { this.traceEvent('blur'); this.flushTrace(true); this.suspend(undefined, 'page-blur'); });
    runtime.addEventListener('focus', () => this.tick());
    runtime.document.addEventListener('visibilitychange', () => { if (runtime.document.hidden) this.suspend(undefined, 'page-hidden'); else this.tick(); });
    runtime.addEventListener('gamepadconnected', () => { this.retryAt = 0; this.tick(); });
    runtime.addEventListener('gamepaddisconnected', () => { this.stopRumble(); this.suspend(undefined, 'controller-disconnected'); this.tick(); });
    this.update();
  }
  send(value) {
    const ws = this.getSocket();
    if (ws?.readyState !== 1 || ws.bufferedAmount > 65536) return false;
    ws.send(JSON.stringify({ ...value, generation: this.getGeneration() })); return true;
  }
  traceEvent(event, data = {}) {
    if (!this.remote.trace?.active || Date.now() >= this.remote.trace.until) return;
    if (this.traceEvents.length < 256) this.traceEvents.push({ event, t: this.runtime.performance.now(), ...data });
    else this.traceDropped = (this.traceDropped || 0) + 1;
  }
  flushTrace(force = false) {
    const now = this.runtime.performance.now();
    if (!this.traceEvents.length || (!force && now - this.traceAt < 250)) return;
    const ws = this.getSocket();
    if (ws?.readyState !== 1 || ws.bufferedAmount > 65536) return;
    let events = this.traceEvents.slice();
    // 复用现有的 64 KiB 观看端套接字，并保持连接。
    while (new TextEncoder().encode(JSON.stringify(events)).length > 48000 && events.length > 1) events = events.slice(0, Math.floor(events.length / 2));
    if (new TextEncoder().encode(JSON.stringify(events)).length > 48000) {
      this.traceEvents.shift(); this.traceDropped = (this.traceDropped || 0) + 1; return;
    }
    if (this.send({ type: 'gamepad-trace', capture: this.remote.trace.id, id: this.remote.id,
      browserWall: Date.now(), browserMono: now, timeOrigin: this.runtime.performance.timeOrigin,
      ticks: this.traceTicks, maxGap: this.traceMaxGap, dropped: this.traceDropped || 0, events })) {
      this.traceEvents.splice(0, events.length); this.traceAt = now; this.traceTicks = 0; this.traceMaxGap = 0; this.traceDropped = 0;
    }
  }
  setRemote(status) {
    const changed = status?.state !== this.remote.state || status?.id !== this.remote.id || status?.code !== this.remote.code;
    if (changed && (this.remote.state === 'running' || this.remote.state === 'starting') && (!status || status.id !== this.remote.id || !['running', 'starting'].includes(status.state))) this.stopRumble();
    this.remote = status || { state: 'idle' }; this.pending = false;
    if (changed && this.remote.state === 'error') {
      this.retryAt = this.runtime.performance.now() + 30000;
    }
    if (this.remote.id !== this.remoteId) { this.sequence = 0; this.lastAt = 0; this.lastState = ''; this.lastDigital = null; this.suspendedId = null; this.remoteId = this.remote.id; }
    this.update();
  }
  readPads() {
    // 只复制一次状态。手柄对象可能随时更新，再次调用 getGamepads() 也可能得到新状态，转发和诊断必须使用同一份样本。
    try { return [...this.runtime.navigator.getGamepads()].filter(Boolean).map(pad => ({
      index: pad.index, id: pad.id, connected: pad.connected, mapping: pad.mapping, timestamp: pad.timestamp,
      buttons: Array.from(pad.buttons, button => ({ pressed: button.pressed, value: button.value })), axes: [...pad.axes],
    })); } catch { return []; }
  }
  pad(pads = this.readPads()) {
    return pads.find(pad => pad.connected && pad.mapping === 'standard' && xboxState(pad)) || null;
  }
  rawPad() {
    try {
      return [...this.runtime.navigator.getGamepads()].find(pad => pad?.connected && pad.mapping === 'standard' && xboxState(pad)) || null;
    } catch { return null; }
  }
  stopRumble() {
    this.rumbleToken++;
    clearTimeout(this.rumbleTimer); this.rumbleTimer = null;
    const pad = this.rumblePad; this.rumblePad = null;
    const actuator = pad?.vibrationActuator || pad?.hapticActuators?.[0];
    try {
      if (actuator?.reset) void actuator.reset();
      else if (actuator?.pulse) void actuator.pulse(0, 1);
    } catch { /* 实体手柄可能已被拔出。 */ }
    if (pad) this.rumbleState = 'ready';
    this.update();
  }
  rumble(value = {}) {
    if (!this.rumbleEnabled) { this.stopRumble(); this.rumbleState = 'disabled'; this.update(); return false; }
    const large = Number.isInteger(value.large) ? Math.max(0, Math.min(255, value.large)) : null;
    const small = Number.isInteger(value.small) ? Math.max(0, Math.min(255, value.small)) : null;
    const durationMs = Number.isInteger(value.durationMs) ? Math.max(1, Math.min(2000, value.durationMs)) : null;
    if (large === null || small === null || durationMs === null) return false;
    const pad = this.rawPad();
    if (!pad) { this.stopRumble(); this.rumbleState = 'no-controller'; this.update(); return false; }
    const actuator = pad.vibrationActuator || pad.hapticActuators?.[0];
    if (!actuator) { this.rumbleState = 'unsupported'; this.update(pad); return false; }
    const token = ++this.rumbleToken; this.rumblePad = pad; this.rumbleState = 'ready'; this.update(pad);
    const effect = { startDelay: 0, duration: durationMs, strongMagnitude: large / 255, weakMagnitude: small / 255 };
    let operation;
    try {
      operation = actuator.playEffect ? actuator.playEffect('dual-rumble', effect) : actuator.pulse?.((large + small) / 510, durationMs);
    } catch { operation = null; }
    if (!operation) { this.rumbleState = 'unsupported'; this.update(pad); return false; }
    Promise.resolve(operation).catch(() => { if (token === this.rumbleToken) { this.rumbleState = 'unsupported'; this.update(); } });
    clearTimeout(this.rumbleTimer);
    this.rumbleTimer = this.runtime.setTimeout(() => { if (token === this.rumbleToken) { this.rumblePad = null; this.rumbleTimer = null; this.rumbleState = 'ready'; this.update(); } }, durationMs + 100);
    return true;
  }
  update(pad) {
    const button = this.element('gamepad-toggle'), supported = this.runtime.isSecureContext && typeof this.runtime.navigator.getGamepads === 'function';
    if (pad === undefined) pad = supported ? this.pad() : null;
    const running = ['starting', 'running'].includes(this.remote.state);
    this.element('gamepad-name').textContent = pad?.id || (supported ? '连接手柄并按任意按键以识别' : '读取手柄需要 HTTPS，请切换到 HTTPS 工作台');
    const rumble = this.element('gamepad-rumble');
    if (rumble) rumble.textContent = !this.rumbleEnabled ? '振动：已关闭' : !pad ? '振动：未检测到本地手柄' : this.rumbleState === 'unsupported' ? '振动：浏览器或手柄不支持' : '振动：已自动启用';
    this.element('gamepad-status').textContent = !this.enabled ? '自动转发已暂停'
      : this.remote.state === 'error' ? this.remote.message || '远程手柄暂不可用，稍后自动重试'
      : !supported ? '等待安全连接' : !pad ? '自动检测中 · 识别后自动转发'
      : !this.canControl() ? '已识别 · 等待当前页面持有控制权'
      : this.runtime.document.hidden || !this.runtime.document.hasFocus() ? '已识别 · 回到当前页面后自动转发'
      : this.remote.available === false ? '被控端暂不支持虚拟手柄'
      : running && this.remote.attached === false ? '另一个观看页面正在转发手柄'
      : this.remote.suspended ? '输入暂停 · 虚拟手柄保持连接，等待自动恢复'
      : ({ starting: '正在自动连接虚拟手柄…', running: '自动转发中 · 支持组合按键' }[this.remote.state] || '已识别 · 正在自动连接');
    button.textContent = this.enabled ? '暂停自动转发' : '恢复自动转发';
    button.setAttribute('aria-pressed', String(this.enabled));
    button.disabled = !supported;
    this.element('gamepad-reports').textContent = String(this.remote.reports || 0);
    const diagnostics = this.remote.state === 'running' && this.remote.diagnostics;
    this.element('gamepad-remote-input').textContent = diagnostics
      ? `远端收到：${pressedButtons(diagnostics.receivedButtons, diagnostics.receivedTriggers)} · ` +
        (Number.isInteger(diagnostics.xinputButtons) ? `Windows 实际：${pressedButtons(diagnostics.xinputButtons, diagnostics.xinputTriggers)}` : '设备状态已提交')
      : '远端状态：等待连接';
    if (this.remote.trace?.active) this.element('gamepad-remote-input').textContent += ' · 双端诊断采集中';
    else if (this.remote.trace?.pending) this.element('gamepad-remote-input').textContent += ' · 双端诊断等待手柄连接';
  }
  toggle() {
    this.enabled = !this.enabled;
    if (!this.enabled) this.stop(undefined, 'manual-pause');
    else { this.retryAt = 0; this.tick(); }
    this.update();
  }
  setRumbleEnabled(enabled) {
    this.rumbleEnabled = Boolean(enabled);
    if (!this.rumbleEnabled) this.stopRumble();
    this.update();
  }
  stop(pad, reason = 'browser-stop') {
    this.stopRumble();
    const attached = this.remote.attached !== false && ['starting', 'running'].includes(this.remote.state);
    if (this.pending || attached) {
      this.traceEvent('stop', { reason, hidden: this.runtime.document.hidden, focused: this.runtime.document.hasFocus() }); this.flushTrace(true);
      this.send({ type: 'gamepad-stop', reason });
      this.remote = { ...this.remote, state: 'stopped', message: '手柄转发已停止' };
      this.retryAt = this.runtime.performance.now() + 1000;
    }
    this.pending = false; this.suspendedId = null; this.lastState = ''; this.lastDigital = null; this.update(pad);
  }
  suspend(pad, reason) {
    this.stopRumble();
    if (this.remote.state !== 'running') { this.stop(pad, reason); return; }
    if (this.remote.attached === false) { this.update(pad); return; }
    if (this.suspendedId !== this.remote.id && this.send({ type: 'gamepad-suspend', id: this.remote.id, reason })) {
      this.suspendedId = this.remote.id;
      this.traceEvent('suspend', { reason, hidden: this.runtime.document.hidden, focused: this.runtime.document.hasFocus() });
      this.flushTrace(true);
      this.element('gamepad-input').textContent = '本地输入暂停 · 按键已释放';
    }
    this.lastState = ''; this.lastDigital = null; this.update(pad);
  }
  reset() { this.stop(undefined, 'session-reset'); this.remote = { state: 'idle' }; this.retryAt = 0; this.update(); }
  error() { this.stop(undefined, 'input-error'); this.pending = false; this.retryAt = this.runtime.performance.now() + 3000; this.update(); }
  tick(now = this.runtime.performance.now()) {
    const pads = this.runtime.isSecureContext ? this.readPads() : [], pad = this.pad(pads), state = xboxState(pad);
    if (this.remote.trace?.active) {
      this.traceTicks++; if (this.tracePreviousAt) this.traceMaxGap = Math.max(this.traceMaxGap, now - this.tracePreviousAt); this.tracePreviousAt = now;
      const rawPads = pads.map(p => ({
        index: p.index, id: p.id, connected: p.connected, mapping: p.mapping, timestamp: p.timestamp,
        buttons: p.buttons.map(b => [b.pressed, b.value]), axes: p.axes }));
      const sample = { selected: pad?.index, pads: rawPads, mapped: state, hidden: this.runtime.document.hidden,
        focused: this.runtime.document.hasFocus(), owns: this.canControl(), enabled: this.enabled,
        remote: this.remote.state, attached: this.remote.attached, backlog: this.getSocket()?.bufferedAmount || 0 };
      const signature = JSON.stringify({ ...sample, pads: rawPads.map(({ timestamp, ...p }) => p) });
      if (signature !== this.traceRaw || now - (this.traceRawAt || 0) >= 500) {
        this.traceEvent('sample', sample); this.traceRaw = signature; this.traceRawAt = now;
      }
      this.flushTrace();
    }
    if (!this.enabled || !state || !this.canControl() || this.runtime.document.hidden || !this.runtime.document.hasFocus()) {
      const reason = !this.enabled ? 'manual-pause' : !state ? 'controller-missing' : !this.canControl() ? 'control-lost'
        : this.runtime.document.hidden ? 'page-hidden' : 'page-blur';
      if (!this.enabled || !this.canControl()) this.stop(pad, reason);
      else this.suspend(pad, reason);
      return;
    }
    if (this.remote.state !== 'running') {
      if (!this.pending && this.remote.state !== 'starting' && this.remote.available !== false && now >= this.retryAt) {
        this.pending = this.send({ type: 'gamepad-start' }); this.lastAt = 0; this.lastState = ''; this.lastDigital = null;
        this.retryAt = now + 3000;
      }
      this.update(pad); return;
    }
    if (this.remote.attached === false) { this.update(pad); return; }
    const encoded = JSON.stringify(state), digital = digitalState(state);
    // 两次 60 Hz 模拟轴报告之间采到的按下和松开事件也要发送。
    if (digital === this.lastDigital && (now - this.lastAt < 1000 / 60 - 0.5 || (encoded === this.lastState && now - this.lastAt < 250))) return;
    const sequence = ++this.sequence;
    const sent = this.send({ type: 'gamepad-state', id: this.remote.id, sequence, ...state });
    this.traceEvent(sent ? 'send' : 'send-skipped', { sequence, ...state, backlog: this.getSocket()?.bufferedAmount || 0 });
    if (sent) {
      this.suspendedId = null;
      this.lastAt = now; this.lastState = encoded; this.lastDigital = digital;
      this.element('gamepad-input').textContent = `本地按住：${pressedButtons(state.buttons, state.triggers)} · 0x${state.buttons.toString(16).padStart(4, '0')} · LT/RT ${state.triggers.join('/')} · 摇杆 ${state.sticks.join(' / ')}`;
    }
  }
}
