import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

// 须在本机显式开启采集，手柄明细不写入应用日志。
export class GamepadTrace {
  constructor(directory = '.local/gamepad-trace') {
    this.directory = directory; this.checkedAt = 0; this.arm = null; this.bytes = 0;
  }
  status() {
    const now = Date.now();
    if (now - this.checkedAt > 1000) {
      this.checkedAt = now;
      try {
        const next = JSON.parse(fs.readFileSync(path.join(this.directory, 'armed.json'), 'utf8'));
        const running = Number.isSafeInteger(next.until) && next.until <= now + 7201000;
        const waiting = next.until === undefined && Number.isSafeInteger(next.waitUntil) && next.waitUntil <= now + 86401000 &&
          Number.isSafeInteger(next.durationMs) && next.durationMs > 0 && next.durationMs <= 7200000;
        if (!/^[a-f0-9-]{36}$/.test(next.id) || (!running && !waiting)) throw Error();
        if (next.id !== this.arm?.id) {
          this.stream?.end(); this.stream = null; this.bytes = 0; this.failed = false;
        }
        this.arm = next;
        if (running && now < next.until && !this.stream) {
          const filename = path.join(this.directory, next.id + '.jsonl');
          try { this.bytes = fs.statSync(filename).size; } catch { /* 新一轮采集 */ }
          this.stream = fs.createWriteStream(filename, { flags: 'a', mode: 0o600 });
          this.stream.on('error', () => { this.failed = true; });
        }
      } catch { this.arm = null; }
    }
    return { active: Boolean(this.arm && now < this.arm.until && this.bytes < 64 * 1024 * 1024 && !this.failed),
      pending: Boolean(this.arm && !this.arm.until && now < this.arm.waitUntil),
      id: this.arm?.id, until: this.arm?.until, bytes: this.bytes };
  }
  activate() {
    if (!this.status().pending) return this.status();
    const now = Date.now(), state = { id: this.arm.id, armedAt: this.arm.armedAt, startedAt: now, until: now + this.arm.durationMs };
    const temporary = path.join(this.directory, state.id + '.next');
    try {
      fs.writeFileSync(temporary, JSON.stringify(state) + '\n', { mode: 0o600 });
      fs.renameSync(temporary, path.join(this.directory, 'armed.json'));
      this.checkedAt = 0;
    } catch { this.failed = true; try { fs.unlinkSync(temporary); } catch {} }
    return this.status();
  }
  record(stage, data) {
    if (!this.status().active || this.stream.writableLength > 1024 * 1024) return false;
    const line = JSON.stringify({ stage, serverWall: Date.now(), serverMono: performance.now(), ...data }) + '\n';
    if (this.bytes + Buffer.byteLength(line) > 64 * 1024 * 1024) { this.bytes = 64 * 1024 * 1024; return false; }
    this.bytes += Buffer.byteLength(line); this.stream.write(line); return true;
  }
  close() { this.stream?.end(); }
}
