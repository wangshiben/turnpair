// 滑动窗口统计已完成的画面更新次数，图像包数量和配置帧率均不能代替该值。
export class FrameRateMeter {
  constructor(now = 0) { this.reset(now); }
  reset(now) { this.startedAt = now; this.times = []; }
  mark(now) { this.prune(now); this.times.push(now); }
  prune(now) {
    while (this.times.length && this.times[0] <= now - 1000) this.times.shift();
  }
  rate(now) {
    this.prune(now);
    const elapsed = Math.min(1000, now - this.startedAt);
    return elapsed >= 500 ? this.times.length * 1000 / elapsed : null;
  }
}

// 在同一时间窗口计算累计计数的差值。回调可能跳过合成器更新，因此播放帧率使用播放器计数。
export class VideoStatsMeter {
  sample(now, inbound, quality) {
    const current = { now, ...inbound, total: quality?.totalVideoFrames, dropped: quality?.droppedVideoFrames };
    const previous = this.previous; this.previous = current;
    const seconds = previous ? (now - previous.now) / 1000 : 0;
    const delta = key => seconds > 0 && Number.isFinite(current[key]) && Number.isFinite(previous[key]) && current[key] >= previous[key]
      ? current[key] - previous[key] : null;
    const rate = key => { const value = delta(key); return value === null ? null : value / seconds; };
    const averageMs = (time, count) => {
      const elapsed = delta(time), frames = delta(count);
      return elapsed !== null && frames > 0 ? elapsed * 1000 / frames : null;
    };
    const total = delta('total'), dropped = delta('dropped');
    return {
      bytes: inbound.bytesReceived, bytesPerSecond: rate('bytesReceived'),
      receivedFps: rate('framesReceived'), decodedFps: rate('framesDecoded'),
      playbackFps: total !== null && dropped !== null && dropped <= total ? (total - dropped) / seconds : null,
      droppedPercent: total > 0 && dropped !== null ? dropped * 100 / total : null,
      decodeMs: averageMs('totalDecodeTime', 'framesDecoded'),
      jitterBufferMs: averageMs('jitterBufferDelay', 'jitterBufferEmittedCount'),
      freezeCount: inbound.freezeCount, decoder: inbound.decoderImplementation,
    };
  }
}

// 原生图块和矩形复制依赖画布已有内容。解码积压时丢弃整批待处理更新并请求新快照，零散丢弃图块会留下旧画面或错块。
export class LatestImageQueue {
  constructor({ apply, resync, clock = () => performance.now(), maxBytes = 512 * 1024, maxAgeMs = 100 }) {
    Object.assign(this, { apply, resync, clock, maxBytes, maxAgeMs });
    this.pending = []; this.bytes = 0; this.generation = 0; this.paused = false; this.expectBaseline = true;
  }
  invalidate() { this.generation++; this.pending = []; this.bytes = 0; }
  pause() { this.paused = true; this.invalidate(); }
  resume() { this.paused = false; this.waiting = true; this.invalidate(); }
  reset() { this.waiting = false; this.invalidate(); this.expectBaseline = true; }
  push(data) {
    if (this.paused || this.waiting) return;
    // 完整基准帧可能超过增量缓冲上限。等待已失效的解码结束时，不把基准帧计入排队的增量数据。
    const entry = { data, at: this.clock(), generation: this.generation,
      cost: this.expectBaseline ? 0 : (data.size ?? data.byteLength ?? 0) };
    this.expectBaseline = false;
    this.pending.push(entry); this.bytes += entry.cost;
    const currentActive = this.active?.generation === this.generation ? this.active : null;
    const oldest = currentActive || this.pending[0];
    if ((currentActive || this.pending.length > 1) && (this.bytes > this.maxBytes || entry.at - oldest.at > this.maxAgeMs || this.pending.length > 64)) {
      this.invalidate(); this.waiting = true; this.resync(); return;
    }
    void this.drain();
  }
  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.pending.length && !this.paused && !this.waiting) {
        const entry = this.active = this.pending.shift();
        this.bytes -= entry.cost;
        const valid = () => entry.generation === this.generation && !this.paused && !this.waiting;
        try { if (valid()) await this.apply(entry.data, valid); }
        catch {
          if (valid()) { this.invalidate(); this.waiting = true; this.resync(); }
        }
        this.active = null;
      }
    } finally { this.running = false; }
  }
}

// 原生测试窗口将格雷码帧号及其按位取反值放在同一块对齐的 32×32 图块内。忽略不完整或被遮挡的标记。
export function readFrameMarker(pixels) {
  if (!pixels || pixels.length !== 32 * 32 * 4) return null;
  let gray = 0, inverse = 0;
  for (let bit = 0; bit < 16; bit++) {
    const x = (bit % 4) * 8 + 4, y = Math.floor(bit / 4) * 8 + 4;
    const offset = (y * 32 + x) * 4;
    const brightness = (pixels[offset] + pixels[offset + 1] + pixels[offset + 2]) / 3;
    if (brightness > 55 && brightness < 200) return null;
    if (brightness >= 200) {
      if (bit < 8) gray |= 1 << bit;
      else inverse |= 1 << (bit - 8);
    }
  }
  if ((gray ^ inverse) !== 255) return null;
  let binary = gray;
  for (let mask = gray >> 1; mask; mask >>= 1) binary ^= mask;
  return binary;
}
