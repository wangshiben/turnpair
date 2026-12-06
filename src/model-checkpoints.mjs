import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';

// 每个桌面保存一个检查点，其名称与密文都绑定到本网关和设备。排除截图、提供商凭据和浏览器 Cookie。
export class ModelCheckpoints {
  constructor(configFile, secret) {
    this.directory = path.join(path.dirname(configFile), 'model-checkpoints');
    this.key = createHash('sha256').update('rdp-forward/model-checkpoint/v1\0').update(secret).digest();
  }

  file(nodeId) {
    const name = createHmac('sha256', this.key).update(nodeId).digest('hex');
    return path.join(this.directory, name + '.bin');
  }

  read(nodeId) {
    let bytes;
    try { bytes = fs.readFileSync(this.file(nodeId)); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const cipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(nodeId));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8'));
  }

  save(run) {
    const nodeId = run.session.desktop.nodeId, file = this.file(nodeId);
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(nodeId));
    const data = JSON.stringify({ id: run.id, actorId: run.actor.id, prompt: run.prompt,
      calls: [...run.calls], output: run.output.slice(-2000), pendingId: run.pendingId || null });
    const encrypted = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
    const temporary = file + '.' + randomBytes(8).toString('hex') + '.tmp';
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(temporary, Buffer.concat([iv, cipher.getAuthTag(), encrypted]), { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
  }

  remove(run) {
    const nodeId = run.session.desktop.nodeId;
    if (this.read(nodeId)?.id === run.id) fs.unlinkSync(this.file(nodeId));
  }
}
