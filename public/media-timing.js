// SPDX-License-Identifier: MIT
// 两路 SDM1 媒体都使用以微秒计的 Windows 性能计数器。按同一时钟计算播放时刻，避免收包顺序影响音画同步。
export const MAX_PLAYOUT_DELAY_MS = 500;

export class MediaClock {
  constructor(mode) {
    this.minimum = mode === 'high-quality' ? 55 : 25;
    this.audioLead = 0;
    this.videoLead = 0;
    this.delay = this.minimum;
    this.jitter = 0;
  }

  observe(timestamp, arrival, video) {
    const transit = arrival - timestamp / 1000;
    if (this.origin === undefined || arrival - this.lastArrival > 1000) {
      this.origin = transit;
      this.previousTransit = undefined;
      this.jitter = 0;
      this.videoLead = 0;
      this.delay = this.minimum;
    }
    this.lastArrival = arrival;
    if (video) {
      if (this.previousTransit !== undefined) {
        this.jitter += (Math.abs(transit - this.previousTransit) - this.jitter) / 16;
      }
      this.previousTransit = transit;
      const target = Math.min(
        MAX_PLAYOUT_DELAY_MS,
        Math.max(Math.max(this.minimum, this.audioLead) + 2 * this.jitter, this.videoLead)
      );
      this.delay += Math.max(-0.5, Math.min(3, target - this.delay));
      // 路径延迟缩短时立即跟进，并允许源端与浏览器时钟缓慢漂移，避免把突发排队的整段延迟计入时钟偏移。
      this.origin = Math.min(transit, this.origin + 0.025);
    }
  }

  deadline(timestamp) {
    return this.origin + timestamp / 1000 + this.delay;
  }

  setAudioLead(milliseconds) {
    this.audioLead = Math.max(0, Math.min(200, milliseconds));
    this.delay = Math.max(this.delay, this.audioLead);
  }

  decoded(timestamp, now) {
    // 一次延迟的解码回调后常会紧跟同批到达的多帧。保持帧间距，再逐步消除多余的播放延迟。
    const elapsed = now - (this.origin + timestamp / 1000);
    const lead = Math.min(MAX_PLAYOUT_DELAY_MS, Math.max(0, elapsed + 5));
    this.videoLead = Math.max(lead, this.videoLead - 0.5);
    this.delay = Math.max(this.delay, this.videoLead);
  }
}

export class LinkPolicy {
  constructor(bitrate) {
    this.maximum = bitrate;
    this.bitrate = bitrate;
    this.pressure = 0;
    this.mediaPressure = 0;
    this.stable = 0;
    this.lastChange = -Infinity;
  }

  sample({ now, rtt, tcpRtt, jitter, drops, stalled, path, rtcReady, rtcRtt, receivedFps, targetFps }) {
    const fasterUdp = path === 'wss' && rtcReady && rtcRtt > 0 && rtt > 70 && rtcRtt + 25 < rtt * 0.85;
    const fasterTcp = path === 'rtc' && tcpRtt > 0 && rtt > 70 && tcpRtt < rtt * 0.65;
    const skipping = drops > Math.max(1, (targetFps || 30) * 0.07);
    const starved = Number.isFinite(receivedFps) && targetFps > 0 && receivedFps < targetFps * 0.78;
    // 播放缓冲有时能完全吸收突发流量。只有媒体确实迟到或持续跟不上播放时，才降低编码质量。
    const mediaDegraded = stalled || skipping || (jitter > 35 && starved);
    const degraded = mediaDegraded || jitter > 35 || (rtt !== null && rtt > 180) || fasterUdp || fasterTcp;
    this.pressure = degraded ? this.pressure + 1 : 0;
    this.mediaPressure = mediaDegraded ? this.mediaPressure + 1 : 0;
    this.stable = mediaDegraded ? 0 : this.stable + 1;
    if (now - this.lastChange < 6000) return null;
    if (this.pressure >= 3) {
      if (path === 'wss' && rtcReady && (rtcRtt == null || rtt == null || rtcRtt < rtt * 1.25)) {
        this.lastChange = now;
        this.pressure = this.mediaPressure = this.stable = 0;
        return { path: 'rtc' };
      }
      if (fasterTcp) {
        this.lastChange = now;
        this.pressure = this.mediaPressure = this.stable = 0;
        return { path: 'wss' };
      }
      // 根据媒体实际积压情况降低码率。固定传播时延较高时，单独降低码率只会损失文字清晰度。
      if (this.mediaPressure >= 3) {
        const reduced = Math.max(Math.min(this.maximum, 350), Math.round(this.bitrate * 0.78));
        if (reduced < this.bitrate) return this.changeRate(now, reduced);
      }
    }
    if (this.stable >= 10 && this.bitrate < this.maximum) {
      return this.changeRate(now, Math.min(this.maximum, Math.ceil(this.bitrate * 1.2)));
    }
    return null;
  }

  changeRate(now, bitrate) {
    this.lastChange = now;
    this.pressure = this.mediaPressure = this.stable = 0;
    this.bitrate = bitrate;
    return { bitrate };
  }
}
