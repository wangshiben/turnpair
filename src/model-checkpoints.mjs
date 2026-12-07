import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';

// 每个桌面保存一个检查点，其名称与密文都绑定到本网关和设备。排除截图、提供商凭据和浏览器 Cookie。
export class ModelCheckpoints {
  constructor(configFile, secret, { previousDomain } = {}) {
    this.directory = path.join(path.dirname(configFile), 'model-checkpoints');
    const derive = (domain) => createHash('sha256').update(domain + '\0').update(secret).digest();
    const domain = 'turnpair/model-checkpoint/v1';
    this.key = derive(domain);
    this.previousKey = previousDomain && previousDomain !== domain ? derive(previousDomain) : null;
  }

  file(nodeId, key = this.key) {
    const name = createHmac('sha256', key).update(nodeId).digest('hex');
    return path.join(this.directory, name + '.bin');
  }

  read(nodeId) {
    const current = this.readWithKey(nodeId, this.key);
    return current ?? (this.previousKey ? this.readWithKey(nodeId, this.previousKey) : null);
  }

  readWithKey(nodeId, key) {
    let bytes;
    try { bytes = fs.readFileSync(this.file(nodeId, key)); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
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
    if (this.read(nodeId)?.id !== run.id) return;
    // Remove the fallback first so a finished run cannot reappear on the next read.
    if (this.previousKey) fs.rmSync(this.file(nodeId, this.previousKey), { force: true });
    fs.rmSync(this.file(nodeId), { force: true });
  }
}
