import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { AgentRPC, clipboardReadScript, clipboardWriteScript, fileDirectoryScript, fileLeaseScript } from './agent-rpc.mjs';
import { MeshFiles } from './mesh-files.mjs';
import { HttpError } from './errors.mjs';
import { log } from './logging.mjs';

export const CLIPBOARD_LIMIT = 32768;
export function validFilename(name) {
  if (typeof name !== 'string' || !name || Buffer.byteLength(name) > 180 ||
    /[\x00-\x1f\x7f/\\:<>"|?*]/.test(name) || /[. ]$/.test(name) || /^\./.test(name) ||
    /^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)/i.test(name)) {
    throw new HttpError(400, 'invalid_filename', '文件名无效，不能包含路径、控制字符或 Windows 保留名称（最长 180 字节）');
  }
  return name;
}
const cancelled = () => new HttpError(409, 'control_changed', '控制权已变化或连接已断开，操作已取消');
export class DesktopSharing {
  active = new Set(); clipboardBusy = new Set();
  constructor(config, mesh, options = {}) {
    this.config = config; this.mesh = mesh; this.rpc = options.rpc || new AgentRPC(mesh);
    this.makeFiles = options.makeFiles || ((nodeId, signal) => new MeshFiles(mesh, nodeId, config, signal));
    this.disconnected = () => { for (const op of this.active) op.controller.abort(cancelled()); };
    mesh.on?.('disconnected', this.disconnected);
  }
  operation(session, actor, generation, externalSignal) {
    if (actor.role !== 'human') throw new HttpError(403, 'human_required', '剪贴板和文件传输需人工控制');
    session.check(actor, generation);
    const controller = new AbortController(), op = { session, actor, generation, controller };
    const aborted = () => controller.abort(externalSignal.reason || cancelled());
    if (externalSignal?.aborted) aborted(); else externalSignal?.addEventListener('abort', aborted, { once: true });
    this.active.add(op);
    return { signal: controller.signal, check: () => { controller.signal.throwIfAborted(); session.check(actor, generation); },
      done: () => { externalSignal?.removeEventListener('abort', aborted); this.active.delete(op); } };
  }
  async clipboard(session, actor, generation, text, signal) {
    const op = this.operation(session, actor, generation, signal), nodeId = session.desktop.nodeId;
    try {
      if (text !== undefined && (typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text) > CLIPBOARD_LIMIT)) throw new HttpError(400, 'invalid_clipboard', '仅支持不含 NUL 的文字剪贴板，最大 32 KiB');
      if (this.clipboardBusy.has(nodeId)) throw new HttpError(429, 'clipboard_busy', '剪贴板正在同步，请稍后重试');
      this.clipboardBusy.add(nodeId);
      try {
        const result = await this.rpc.call(nodeId, text === undefined ? clipboardReadScript : clipboardWriteScript, { text }, op.signal);
        op.check(); return result;
      } finally { this.clipboardBusy.delete(nodeId); }
    } finally { op.done(); }
  }
  async directory(session, op) { const dir = await this.rpc.call(session.desktop.nodeId, fileDirectoryScript, {}, op.signal); op.check(); return dir; }
  async list(session, actor, generation, signal) {
    const op = this.operation(session, actor, generation, signal); let files;
    try {
      const directory = await this.directory(session, op);
      files = this.makeFiles(session.desktop.nodeId, op.signal); await files.connect(); op.check();
      const entries = await files.list(directory.path); op.check();
      return { path: directory.path, maxFileBytes: this.config.maxFileBytes || 1024 ** 3,
        files: entries.filter(v => { try { validFilename(v.n); return v.t === 3; } catch { return false; } })
          .map(v => ({ name: v.n, size: v.s, modifiedAt: v.d })).slice(0, 1000) };
    } finally { files?.close(); op.done(); }
  }
  async upload(session, actor, generation, name, size, input, signal) {
    validFilename(name);
    if (!Number.isSafeInteger(size) || size < 0 || size > (this.config.maxFileBytes || 1024 ** 3)) throw new HttpError(413, 'file_too_large', '文件超过上传限制（默认单文件 1 GiB）');
    const op = this.operation(session, actor, generation, signal), nodeId = session.desktop.nodeId;
    let files, lease, finished = false, received = 0, touched = Date.now();
    const abortInput = () => input.destroy?.(op.signal.reason);
    op.signal.addEventListener('abort', abortInput, { once: true });
    if (op.signal.aborted) abortInput();
    try {
      if ([...this.active].filter(v => v.session.desktop.nodeId === nodeId).length > 4) throw new HttpError(429, 'transfer_busy', '此设备同时传输的文件过多');
      const dir = await this.directory(session, op);
      lease = { directory: dir.path, temporary: `.sd-${randomUUID()}.part`, uid: dir.uid, gid: dir.gid };
      await this.rpc.call(nodeId, fileLeaseScript, { ...lease, operation: 'reserve' }, op.signal); op.check();
      files = this.makeFiles(nodeId, op.signal); await files.connect(); op.check();
      await files.uploadStart(dir.path, lease.temporary);
      for await (const chunk of input) {
        op.check(); received += chunk.length;
        if (received > size) throw new HttpError(400, 'file_size_mismatch', '上传长度不匹配');
        for (let offset = 0; offset < chunk.length; offset += 65536) { op.check(); await files.uploadChunk(chunk.subarray(offset, offset + 65536)); }
        if (Date.now() - touched > 10000) { touched = Date.now(); await this.rpc.call(nodeId, fileLeaseScript, { ...lease, operation: 'touch' }, op.signal); }
      }
      op.check();
      if (received !== size) throw new HttpError(400, 'file_size_mismatch', '上传中断或文件长度不匹配');
      await files.uploadDone(); op.check();
      files.close(); files = null;
      const result = await this.rpc.call(nodeId, fileLeaseScript, { ...lease, name, size, operation: 'finish' }, op.signal);
      finished = true; op.check();
      log('file_transfer', { session: session.id, direction: 'upload', bytes: received, result: 'ok' });
      return { ...result, path: dir.path };
    } finally {
      op.signal.removeEventListener('abort', abortInput);
      if (!finished) await files?.cancelUpload().catch(() => {});
      files?.close(); op.done();
      // 清理覆盖 HTTP 取消、控制权交接和中继断开。若网关或控制通道中断，Agent 会在租约超过 90 秒后重试删除。
      if (lease && !finished) {
        await this.rpc.call(nodeId, fileLeaseScript, { ...lease, operation: 'remove' }).catch(() => {});
        log('file_transfer', { session: session.id, direction: 'upload', bytes: received, result: op.signal.aborted ? 'cancelled' : 'failed' });
      }
    }
  }
  async download(session, actor, generation, name, res, signal) {
    validFilename(name);
    const op = this.operation(session, actor, generation, signal); let files;
    try {
      const dir = await this.directory(session, op);
      files = this.makeFiles(session.desktop.nodeId, op.signal);
      await files.connect(10, { file: dir.path + '/' + name }); op.check();
      const start = await files.expect();
      if (start.op !== 'ok' || !Number.isSafeInteger(start.size) || start.size < 0) throw new HttpError(502, 'download_failed', '无法读取远端文件');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': start.size,
        'Content-Disposition': `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(name).replace(/'/g, '%27')}` });
      let received = 0;
      while (received < start.size) {
        const chunk = await files.next(); op.check(); received += chunk.length;
        if (received > start.size) throw new Error('Download size mismatch');
        if (!res.write(chunk)) await once(res, 'drain', { signal: op.signal });
      }
      op.check(); res.end();
      log('file_transfer', { session: session.id, direction: 'download', bytes: received, result: 'ok' });
    } catch (error) { if (res.headersSent) res.destroy(); throw error; }
    finally { files?.close(); op.done(); }
  }
  sessionChanged(session) {
    for (const op of this.active) if (op.session === session) { try { session.check(op.actor, op.generation); } catch { op.controller.abort(cancelled()); } }
  }
  actorClosed(actorId) { for (const op of this.active) if (op.actor.id === actorId) op.controller.abort(cancelled()); }
  close() { this.disconnected(); this.rpc.close(); this.mesh.off?.('disconnected', this.disconnected); }
}
