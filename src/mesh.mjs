import { EventEmitter } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { CommandReader, Framebuffer, InputWriter, packet, words } from './kvm.mjs';
import { HttpError } from './errors.mjs';
import { log } from './logging.mjs';

export class MeshControl extends EventEmitter {
  socket = null;
  connecting = null;
  pending = new Map();
  constructor(config) { super(); this.config = config; }
  url(path) {
    const url = new URL(path, this.config.meshUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return url;
  }
  options() { return { ca: this.config.ca, handshakeTimeout: 10_000, maxPayload: 32 * 1024 * 1024 }; }
  async connect() {
    if (this.connecting) return this.connecting;
    if (this.socket?.readyState === WebSocket.OPEN) return;
    this.connecting = new Promise((resolve, reject) => {
      const { meshUsername, meshPassword } = this.config;
      const socket = this.socket = new WebSocket(this.url('control.ashx'), {
        ...this.options(),
        headers: { 'x-meshauth': `${Buffer.from(meshUsername).toString('base64')},${Buffer.from(meshPassword).toString('base64')}` },
      });
      const timeout = setTimeout(() => { socket.terminate(); reject(new Error('MeshCentral authentication timed out')); }, 12_000);
      socket.on('message', raw => {
        let data;
        try { data = JSON.parse(raw.toString()); } catch { return; }
        if (data.action === 'userinfo') { clearTimeout(timeout); log('mesh_control_connected'); resolve(); }
        if (data.action === 'ping') { socket.send(JSON.stringify({ action: 'pong' })); return; }
        if (data.action === 'close') { socket.close(); return; }
        if (data.action === 'msg') this.emit('agentMessage', data);
        if (data.action === 'msg' && data.type === 'console') this.emit('agentConsole', data);
        const key = data.responseid || data.action;
        const pending = this.pending.get(key);
        if (pending) {
          this.pending.delete(key); clearTimeout(pending.timeout);
          if (data.result && data.result !== 'ok') pending.reject(new Error(String(data.result)));
          else pending.resolve(data);
        }
      });
      socket.on('error', error => { clearTimeout(timeout); reject(error); });
      socket.on('close', (code, reason) => {
        log('mesh_control_closed', { code, reason: reason.toString().slice(0, 160) });
        clearTimeout(timeout);
        reject(new Error('MeshCentral control connection closed; check credentials and TLS configuration'));
        for (const pending of this.pending.values()) { clearTimeout(pending.timeout); pending.reject(new Error('MeshCentral disconnected')); }
        this.pending.clear();
        if (this.socket === socket) this.socket = null;
        this.emit('disconnected');
      });
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }
  async request(action, values = {}) {
    await this.connect();
    // 这些 MeshCentral 回包不包含 responseid，因此并发读取共用一次请求。
    const id = ['authcookie', 'meshes'].includes(action) ? action : randomUUID();
    if (this.pending.has(id)) return this.pending.get(id).promise;
    let pending;
    const promise = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { this.pending.delete(id); reject(new Error(`MeshCentral ${action} timed out`)); }, 10_000);
      pending = { resolve, reject, timeout };
    });
    pending.promise = promise;
    this.pending.set(id, pending);
    try { this.send({ action, ...values, responseid: id }); }
    catch (error) { this.pending.delete(id); clearTimeout(pending.timeout); pending.reject(error); }
    return promise;
  }
  send(value) {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new Error('MeshCentral is disconnected');
    this.socket.send(JSON.stringify(value));
  }
  async agentConsole(nodeId, source) {
    if (this.socket?.readyState !== WebSocket.OPEN) await this.connect();
    const encoded = Buffer.from(source).toString('base64');
    this.send({ action: 'msg', type: 'console', nodeid: nodeId, value: `eval "eval(Buffer.from('${encoded}','base64').toString())"` });
  }
  async devices() {
    const result = await this.request('nodes');
    return Object.entries(result.nodes || {}).flatMap(([meshId, nodes]) => nodes.map(node => ({
      id: node._id, name: node.name, online: Boolean(node.conn & 1),
      os: node.osdesc || '', agentId: node.agent?.id, meshId: node.meshid || meshId,
    })));
  }
  close() { this.socket?.close(); }
}

export class MeshDesktop extends EventEmitter {
  frame = new Framebuffer();
  reader = new CommandReader();
  state = 'connecting';
  message = null;
  socket = null;
  capturePaused = false;
  connecting = null;
  closed = false;
  constructor(control, nodeId, config) {
    super();
    this.control = control; this.nodeId = nodeId; this.config = config;
    this.input = new InputWriter(bytes => this.send(bytes));
    this.frame.on('decodeError', error => this.fail(error));
    this.frame.on('resize', () => { this.configure(); this.emit('state'); });
  }
  connect() {
    if (this.closed) return Promise.reject(new HttpError(503, 'desktop_disconnected', 'The remote desktop is disconnected'));
    if (this.connecting) return this.connecting;
    if (this.socket?.readyState === WebSocket.OPEN && this.state === 'connected') return Promise.resolve();
    const pending = this.connectRelay().finally(() => {
      if (this.connecting === pending) this.connecting = null;
    });
    this.connecting = pending;
    return pending;
  }
  async connectRelay() {
    await this.frame.queue;
    const initialRevision = this.frame.revision;
    const auth = await this.control.request('authcookie');
    if (this.closed) throw new HttpError(503, 'desktop_disconnected', 'The remote desktop is disconnected');
    const id = randomBytes(16).toString('hex');
    const relay = this.control.url('meshrelay.ashx');
    for (const [key, value] of Object.entries({ browser: 1, p: 2, nodeid: this.nodeId, id, auth: auth.cookie })) relay.searchParams.set(key, value);
    const tunnel = `*${this.config.meshUrl.pathname}meshrelay.ashx?p=2&nodeid=${encodeURIComponent(this.nodeId)}&id=${id}&rauth=${encodeURIComponent(auth.rcookie)}`;
    await new Promise((resolve, reject) => {
      const socket = this.socket = new WebSocket(relay, this.control.options());
      let negotiating = true;
      const timeout = setTimeout(() => {
        reject(new Error('Desktop connection timed out; check the agent, desktop session, and consent prompt'));
        this.close();
      }, 30_000);
      socket.on('open', () => {
        try { this.control.send({ action: 'msg', type: 'tunnel', nodeid: this.nodeId, value: tunnel, usage: 2 }); }
        catch (error) { clearTimeout(timeout); reject(error); this.close(); }
      });
      socket.on('message', (data, binary) => {
        if (this.socket !== socket || this.closed) return;
        try {
          if (!binary) {
            const text = data.toString();
            if (negotiating && ['c', 'cr'].includes(text)) {
              negotiating = false;
              socket.send(JSON.stringify({ type: 'options', quality: this.config.jpegQuality }));
              socket.send('2');
              this.state = 'connected';
              clearTimeout(timeout);
              this.configure();
              this.send(packet(6));
              this.emit('state'); resolve();
            } else if (text.startsWith('{')) {
              const message = JSON.parse(text);
              if (message.type === 'ping') socket.send(JSON.stringify({ ctrlChannel: '102938', type: 'pong' }));
              if (message.type === 'console') { this.message = message.msg || `Agent status ${message.msgid}`; this.emit('state'); }
            }
          } else {
            const command = this.reader.push(data);
            if (command) this.frame.accept(command);
          }
        } catch (error) { clearTimeout(timeout); reject(error); this.fail(error); }
      });
      socket.on('error', error => { clearTimeout(timeout); reject(error); if (this.socket === socket) this.fail(error); });
      socket.on('close', (code, reason) => {
        clearTimeout(timeout);
        if (this.socket !== socket) return; // 采集中继已按需暂停。
        log('desktop_relay_closed', { nodeId: this.nodeId, code, reason: reason.toString().slice(0, 160), state: this.state });
        if (this.state !== 'disconnected') this.message = `Desktop relay closed (${code})${reason.length ? ': ' + reason.toString() : ''}`;
        reject(new Error('Desktop connection closed'));
        this.state = 'disconnected'; this.emit('state');
      });
    });
    if (this.frame.revision === initialRevision) await new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timeout); this.frame.off('frame', onFrame); this.off('state', onState); };
      const onFrame = () => { cleanup(); resolve(); };
      const onState = () => {
        if (this.state === 'disconnected') { cleanup(); reject(new Error(this.message || 'Desktop disconnected before the first image')); }
      };
      const timeout = setTimeout(() => {
        cleanup();
        const error = new Error('No desktop image within 15 seconds; check the logged-in graphical session and native Agent');
        this.fail(error); reject(error);
      }, 15_000);
      this.frame.once('frame', onFrame); this.on('state', onState);
    });
    // 原生采集进程启动时可能重置参数。收到图像说明进程已能处理采集命令，此时重新应用参数。
    this.configure();
    const targetFps = this.captureFps || this.config.streamFps;
    log('desktop_capture_requested', { nodeId: this.nodeId, targetFps, intervalMs: Math.round(1000 / targetFps), quality: this.config.jpegQuality });
  }
  configure() {
    if (this.state !== 'connected' || this.socket?.readyState !== WebSocket.OPEN) return;
    // 使用原生分辨率。FrameRateTimer 在采集和编码结束后增加等待时间，实际帧周期还包括处理耗时，帧率可能低于目标。
    this.send(packet(5, Buffer.concat([Buffer.from([1, this.config.jpegQuality]), words(1024, Math.round(1000 / (this.captureFps || this.config.streamFps)))])));
    this.send(packet(8, Buffer.from([this.capturePaused ? 1 : 0])));
  }
  setCaptureFps(fps) {
    if (this.captureFps === fps) return;
    this.captureFps = fps;
    this.configure();
  }
  setCapturePaused(paused) {
    const changed = this.capturePaused !== paused;
    this.capturePaused = paused;
    if (changed) {
      log('desktop_capture_state', { nodeId: this.nodeId, paused });
      this.emit('state');
    }
    if (this.state !== 'connected') return;
    if (!paused) return this.connect().catch(error => this.fail(error));
    // 部分原生 Agent 会忽略命令 8。关闭最后一个 KVM 中继可可靠停止采集，同时保持 Agent 控制连接在线。
    if (this.connecting) {
      void this.connecting.then(() => { if (this.capturePaused) this.parkCapture(); }, () => {});
    } else this.parkCapture();
  }
  parkCapture() {
    const socket = this.socket;
    if (!socket) return;
    try { this.input.releaseAll(); this.send(packet(8, Buffer.from([1]))); } catch { /* 传输连接可能刚刚结束。 */ }
    this.socket = null; this.reader = new CommandReader();
    socket.close(1000, 'Capture idle');
    log('desktop_capture_parked', { nodeId: this.nodeId });
  }
  async freshFrame(signal, timeoutMs = 15000) {
    await this.connect();
    if (this.capturePaused) throw new HttpError(499, 'request_cancelled', 'Capture request cancelled');
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout); this.frame.off('frame', onFrame); this.off('state', onState);
        signal?.removeEventListener('abort', onAbort);
      };
      const onFrame = () => { cleanup(); resolve(); };
      const onState = () => {
        if (this.state !== 'connected') { cleanup(); reject(new HttpError(503, 'desktop_disconnected', 'The remote desktop is disconnected')); }
      };
      const onAbort = () => { cleanup(); reject(new HttpError(499, 'request_cancelled', 'Screenshot request cancelled')); };
      const timeout = setTimeout(() => {
        cleanup(); reject(new HttpError(504, 'frame_timeout', 'Timed out waiting for a fresh desktop image'));
      }, timeoutMs);
      this.frame.once('frame', onFrame); this.on('state', onState);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) { onAbort(); return; }
      try { this.send(packet(6)); } catch (error) { cleanup(); reject(error); }
    });
  }
  send(bytes) {
    if (this.socket?.readyState !== WebSocket.OPEN || this.state !== 'connected') {
      throw new HttpError(503, 'desktop_disconnected', 'The remote desktop is disconnected');
    }
    this.socket.send(bytes);
  }
  fail(error) {
    if (this.state === 'disconnected') return;
    this.message = error.message;
    this.close();
  }
  close() {
    this.closed = true;
    try { this.input.releaseAll(); } catch { /* 传输连接可能已经断开 */ }
    this.state = 'disconnected';
    this.socket?.close();
    this.emit('state');
  }
}
