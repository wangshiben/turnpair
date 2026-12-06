import { randomUUID, createHash } from 'node:crypto';
import { HttpError } from './errors.mjs';
import { loadAgentScript } from './agent-scripts.mjs';

const installRPC = loadAgentScript('rpc-install');

const prefix = 'SHARED_DESKTOP_RPC ';
// 只接受服务端预先定义的源码。HTTP 客户端仅提供数据。
export class AgentRPC {
  pending = new Map();
  installed = new Map();
  constructor(mesh) {
    this.mesh = mesh;
    this.receive = (message) => {
      let data;
      if (message.type === 'shared-desktop-rpc') data = message;
      else if (typeof message.value === 'string' && message.value.startsWith(prefix)) {
        try {
          data = JSON.parse(message.value.slice(prefix.length));
        } catch {
          return;
        }
      } else return;
      const job = this.pending.get(data.id);
      if (!job || job.nodeId !== message.nodeid) return;
      if (data.ready) {
        if (!data.cached) this.installed.set(job.key, Date.now());
        if (job.sent) return;
        job.sent = true;
        try {
          this.mesh.send({
            action: 'msg',
            type: 'shared-desktop-rpc',
            nodeid: job.nodeId,
            id: data.id,
            key: job.sourceKey,
            args: job.args,
          });
        } catch (error) {
          job.finish(error);
        }
        return;
      }
      job.finish(
        data.error ? new HttpError(502, 'remote_operation_failed', String(data.error).slice(0, 200)) : null,
        data.value
      );
    };
    this.disconnected = () => {
      this.installed.clear();
      for (const job of this.pending.values())
        job.finish(new HttpError(503, 'agent_disconnected', '被控端控制通道已断开'));
    };
    mesh.on?.('agentMessage', this.receive);
    mesh.on?.('disconnected', this.disconnected);
  }
  call(nodeId, source, args = {}, signal) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = randomUUID(),
      sourceKey = createHash('sha256').update(source).digest('hex'),
      key = nodeId + ':' + sourceKey;
    return new Promise((resolve, reject) => {
      const finish = (error, value) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        error ? reject(error) : resolve(value);
      };
      const aborted = () => finish(signal.reason || new Error('Operation cancelled'));
      const timer = setTimeout(() => {
        this.installed.delete(key);
        finish(new HttpError(504, 'agent_timeout', '被控端操作超时，请检查桌面是否已登录'));
      }, 12_000);
      timer.unref();
      this.pending.set(id, { nodeId, finish, args, sourceKey, key });
      signal?.addEventListener('abort', aborted, { once: true });
      // 在此保留旧脚本的 a 和 done 参数约定。业务函数的局部变量不能覆盖安装器的会话标识或请求标识。
      const script = `${installRPC}(${JSON.stringify(sourceKey)}, ${JSON.stringify(id)}, function(a, done) {
${source}
});`;
      Promise.resolve()
        .then(() => {
          if (signal?.aborted) return;
          if (Date.now() - (this.installed.get(key) || 0) < 60000)
            this.receive({
              nodeid: nodeId,
              type: 'shared-desktop-rpc',
              id,
              ready: true,
              cached: true,
            });
          else return this.mesh.agentConsole(nodeId, script);
        })
        .catch((error) => finish(error));
    });
  }
  close() {
    this.disconnected();
    this.mesh.off?.('agentMessage', this.receive);
    this.mesh.off?.('disconnected', this.disconnected);
  }
}

const linuxClipboard = loadAgentScript('clipboard-linux');
export const clipboardReadScript = `${loadAgentScript('clipboard-read')}(a, done, ${linuxClipboard});`;
export const clipboardWriteScript = `${loadAgentScript('clipboard-write')}(a, done, ${linuxClipboard});`;

// 文件数据通过 Agent 流式隧道传输，这些脚本只管理路径和租约。
export const fileDirectoryScript = `${loadAgentScript('file-directory')}(a, done);`;
export const fileLeaseScript = `${loadAgentScript('file-lease')}(a, done);`;
