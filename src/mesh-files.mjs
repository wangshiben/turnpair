import WebSocket from 'ws';
import { randomBytes } from 'node:crypto';
import { HttpError } from './errors.mjs';

// 每项操作使用一个有大小限制的隧道，大块数据单独传输，避免占用桌面套接字。
export class MeshFiles {
  queue = []; queuedBytes = 0; waiter = null; socket = null; failure = null;
  constructor(mesh, nodeId, config, signal) { this.mesh = mesh; this.nodeId = nodeId; this.config = config; this.signal = signal; }
  async connect(protocol = 5, options = {}) {
    this.signal?.throwIfAborted();
    const auth = await this.mesh.request('authcookie'); this.signal?.throwIfAborted();
    const id = randomBytes(16).toString('hex'), relay = this.mesh.url('meshrelay.ashx');
    for (const [k, v] of Object.entries({ browser: 1, p: protocol, nodeid: this.nodeId, id, auth: auth.cookie })) relay.searchParams.set(k, v);
    const tunnel = `*${this.config.meshUrl.pathname}meshrelay.ashx?p=${protocol}&nodeid=${encodeURIComponent(this.nodeId)}&id=${id}&rauth=${encodeURIComponent(auth.rcookie)}`;
    const socket = this.socket = new WebSocket(relay, { ...this.mesh.options(), maxPayload: 1024 * 1024 });
    this.aborted = () => this.close(this.signal.reason);
    this.signal?.addEventListener('abort', this.aborted, { once: true });
    socket.on('error', () => this.close(new HttpError(502, 'file_tunnel_error', '文件通道连接失败')));
    socket.on('close', () => this.fail(new HttpError(502, 'file_tunnel_closed', '文件通道已断开')));
    socket.on('message', bytes => {
      const item = Buffer.from(bytes);
      this.queue.push(item); this.queuedBytes += item.length;
      if (this.queue.length >= 4) socket.pause();
      if (this.queuedBytes > 4 * 1024 * 1024) { this.close(new Error('File tunnel buffer exceeded')); return; }
      if (this.waiter) { const wake = this.waiter; this.waiter = null; wake(); }
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('File tunnel connection timed out')), 15_000);
      const cleanup = () => { clearTimeout(timer); socket.off('error', error); socket.off('close', error); };
      const error = () => { cleanup(); reject(this.failure || new Error('File tunnel closed')); };
      socket.once('error', error); socket.once('close', error);
      socket.once('open', () => { cleanup(); resolve(); });
    });
    this.mesh.send({ action: 'msg', type: 'tunnel', nodeid: this.nodeId, value: tunnel, usage: protocol });
    while (true) {
      const data = await this.next();
      if (['c', 'cr'].includes(data.toString())) break;
      this.control(data);
    }
    this.send({ type: 'options', ...options }); this.socket.send(String(protocol));
    return this;
  }
  fail(error) {
    if (!this.failure) this.failure = error;
    if (this.waiter) { const wake = this.waiter; this.waiter = null; wake(); }
  }
  async next() {
    this.signal?.throwIfAborted();
    if (!this.queue.length && !this.failure) await new Promise(resolve => {
      const timer = setTimeout(() => { this.close(new HttpError(504, 'file_timeout', '文件传输超时')); }, 20_000);
      this.waiter = () => { clearTimeout(timer); resolve(); };
    });
    this.signal?.throwIfAborted();
    if (this.queue.length) {
      const data = this.queue.shift(); this.queuedBytes -= data.length;
      if (this.queue.length < 4) this.socket.resume();
      return data;
    }
    throw this.failure || new Error('File tunnel closed');
  }
  control(data) {
    let v; try { v = JSON.parse(data.toString()); } catch { return null; }
    if (v.ctrlChannel === '102938') {
      if (v.type === 'ping') this.send({ ctrlChannel: '102938', type: 'pong' });
      return null;
    }
    return v;
  }
  send(value) {
    this.signal?.throwIfAborted();
    if (this.failure || this.socket?.readyState !== WebSocket.OPEN) throw this.failure || new Error('File tunnel closed');
    this.socket.send(Buffer.isBuffer(value) ? value : JSON.stringify(value));
  }
  async expect(action) {
    while (true) {
      const message = this.control(await this.next());
      if (!message) continue;
      if (['uploaderror', 'cancel'].includes(message.action) || message.op === 'cancel') throw new HttpError(502, 'remote_file_error', '被控端无法读写该文件');
      if (!action || message.action === action) return message;
    }
  }
  async list(directory) {
    this.send({ action: 'ls', path: directory, reqid: 1 });
    while (true) { const v = await this.expect(); if ('dir' in v) { if (!Array.isArray(v.dir)) throw new Error('无法列出接收目录'); return v.dir; } }
  }
  async uploadStart(directory, temporary) {
    this.uploading = true;
    this.send({ action: 'upload', path: directory, name: temporary, reqid: 1 }); await this.expect('uploadstart');
  }
  async uploadChunk(chunk) {
    // 以零字节转义开头为零或左花括号的载荷。对所有载荷统一添加转义也符合协议。
    this.send(Buffer.concat([Buffer.from([0]), chunk])); await this.expect('uploadack');
  }
  async uploadDone() { this.send({ action: 'uploaddone', reqid: 1 }); await this.expect('uploaddone'); this.uploading = false; }
  async cancelUpload() {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    // 即使本地 AbortSignal 已触发，也要将取消消息送达 Agent。
    this.socket.send(JSON.stringify({ action: 'uploadcancel', reqid: 1 })); this.uploading = false;
  }
  close(error = new Error('File tunnel closed')) {
    if (this.uploading && this.socket?.readyState === WebSocket.OPEN) void this.cancelUpload().catch(() => {});
    this.fail(error);
    this.signal?.removeEventListener('abort', this.aborted);
    if (this.socket?.readyState === WebSocket.CONNECTING) this.socket.terminate();
    else this.socket?.close();
  }
}
