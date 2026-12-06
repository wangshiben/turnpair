import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';

// 浏览器 Cookie 只保存带密钥的哈希。更换 APP_TOKEN 会使现有登录失效。
export class Logins {
  entries = new Map();
  constructor(secret, file) {
    this.secret = secret;
    this.file = file;
    this.keyId = createHash('sha256').update(secret).digest('hex');
    if (!file || !fs.existsSync(file)) return;
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.version !== 1 || !Array.isArray(saved.entries)) throw new Error('Invalid login session store');
    if (saved.keyId !== this.keyId) return;
    for (const [hash, entry] of saved.entries) {
      if (!/^[a-f0-9]{64}$/.test(hash) || typeof entry?.actorId !== 'string' || !Number.isFinite(entry.expires)) {
        throw new Error('Invalid persisted login session');
      }
      if (entry.expires > Date.now()) this.entries.set(hash, entry);
    }
  }
  hash(token) { return createHmac('sha256', this.secret).update(token).digest('hex'); }
  get(token) { return typeof token === 'string' ? this.entries.get(this.hash(token)) : undefined; }
  commit(entries) {
    if (this.file) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const temporary = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(temporary, JSON.stringify({ version: 1, keyId: this.keyId, entries: [...entries] }) + '\n', { mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, this.file);
      } finally { try { fs.unlinkSync(temporary); } catch { /* 文件已重命名或从未创建 */ } }
    }
    this.entries = entries;
  }
  set(token, entry) { const next = new Map(this.entries); next.set(this.hash(token), entry); this.commit(next); }
  delete(token) {
    if (typeof token !== 'string' || !this.entries.has(this.hash(token))) return;
    const next = new Map(this.entries); next.delete(this.hash(token)); this.commit(next);
  }
  expire(now = Date.now()) {
    const next = new Map(this.entries), expired = [];
    for (const [hash, entry] of next) if (entry.expires <= now) { next.delete(hash); expired.push(entry.actorId); }
    if (expired.length) this.commit(next);
    return expired;
  }
}
