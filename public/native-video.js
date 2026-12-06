// SPDX-License-Identifier: MIT
import { VideoStatsMeter } from './frame-meter.js';
import { MediaClock, LinkPolicy, MAX_PLAYOUT_DELAY_MS } from './media-timing.js';
import { RtcMedia } from './rtc-media.js';

// 自研 SDM1 接收器，使用浏览器的 WebCodecs API 解码 H.264。
export class NativeBrowserVideo {
  constructor({
    element,
    api,
    mode,
    audioForwardEnabled,
    audioEnabled,
    isCurrent,
    onLease,
    onReady,
    onFrame,
    onStats,
    onAudioState,
    onTransport,
    onError,
  }) {
    Object.assign(this, {
      element,
      api,
      mode,
      audioForwardEnabled,
      isCurrent,
      onLease,
      onReady,
      onFrame,
      onStats,
      onAudioState,
      onTransport,
      onError,
    });
    this.audioRequested = audioEnabled;
    this.audioBlocked = false;
    this.started = false;
    this.waitingKey = true;
    this.bytes = this.received = this.decoded = this.skipped = this.lateAudio = 0;
    this.audioSources = new Set();
    this.frames = [];
    this.audioHistory = [];
    this.scheduledAudio = 0;
    this.path = 'wss';
    this.clock = new MediaClock(mode);
  }
  valid() {
    return !this.closed && this.isCurrent();
  }
  async start(sessionId, mode) {
    if (!globalThis.VideoDecoder || !HTMLCanvasElement.prototype.captureStream || !isSecureContext)
      throw new Error('自研视频需要 HTTPS 和支持 WebCodecs 的浏览器');
    const response = await this.api(`/sessions/${sessionId}/video`, {
      method: 'POST',
      body: JSON.stringify({ mode, audio: this.audioForwardEnabled !== false }),
      signal: AbortSignal.timeout(30000),
    });
    if (!this.valid()) {
      await this.api(`/sessions/${sessionId}/video/${response.id}`, { method: 'DELETE' }).catch(
        () => {},
      );
      return;
    }
    this.sessionId = sessionId;
    this.onLease(response);
    this.transport = response.transport;
    this.response = response;
    this.policy = new LinkPolicy(response.bitrate);
    const canvas = (this.canvas = document.createElement('canvas'));
    canvas.width = response.width;
    canvas.height = response.height;
    this.context = canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.mediaStream = canvas.captureStream(0);
    this.track = this.mediaStream.getVideoTracks()[0];
    this.element.srcObject = this.mediaStream;
    this.element.muted = true;
    const url = new URL(response.streamPath, location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    if (url.host !== location.host) throw new Error('视频地址必须与当前网页同源');
    const ws = (this.ws = new WebSocket(url));
    ws.binaryType = 'arraybuffer';
    await new Promise((resolve, reject) => {
      let settled = false;
      this.finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(this.startTimer);
        error ? reject(error) : resolve();
      };
      this.startTimer = setTimeout(
        () => this.fail(new Error('自研视频启动超时，请检查远端编码器')),
        15000,
      );
      this.firstFrame = async () => {
        if (this.firstFrameBusy || !this.valid()) return;
        this.firstFrameBusy = true;
        try {
          await this.element.play();
          if (!this.valid()) return;
          this.started = true;
          this.onReady(response);
          await this.setAudioEnabled(this.audioRequested);
          this.finish();
        } catch (e) {
          this.fail(e);
        }
      };
      ws.onmessage = (event) => {
        if (!this.valid()) return;
        try {
          if (typeof event.data === 'string') {
            const msg = JSON.parse(event.data);
            if (msg.type === 'pong' && Number.isFinite(msg.at))
              this.rtt = Math.max(0, performance.now() - msg.at);
            else if (msg.type === 'source') this.source = msg;
            else if (msg.type === 'rtc-ready' && this.rtc) this.rtc.serverReady = true;
            else if (msg.type === 'media-path' && ['wss', 'rtc'].includes(msg.path))
              this.changePath(msg.path);
            else if (msg.type === 'rate') {
              this.appliedRate = msg.applied ? msg.bps / 1000 : null;
              this.captureFps = msg.fps;
            } else if (msg.type === 'error')
              throw new Error(`远端视频错误：${msg.stage || 'unknown'}`);
          } else if (this.path === 'wss') this.packet(event.data);
        } catch (e) {
          this.fail(e);
        }
      };
      ws.onclose = () => {
        if (this.valid()) this.fail(new Error('视频链路已断开，已返回兼容画面'));
      };
      ws.onerror = () => {
        if (this.valid()) this.fail(new Error('无法连接自研视频通道'));
      };
      ws.onopen = () => {
        this.send({ type: 'keyframe' });
        this.probeRtc();
      };
      const meter = new VideoStatsMeter();
      this.timer = setInterval(() => {
        if (!this.valid()) return;
        const now = performance.now();
        this.send({ type: 'ping', at: now });
        const stats = meter.sample(
          now,
          {
            bytesReceived: this.bytes,
            framesReceived: this.received,
            framesDecoded: this.decoded,
            decoderImplementation: this.source
              ? `${this.source.encoder} (${this.source.hardware ? 'hardware' : 'software'})`
              : 'WebCodecs H.264',
          },
          this.element.getVideoPlaybackQuality?.(),
        );
        const rtc = this.rtc;
        void rtc?.sample();
        const stalled = this.lastVideoAt !== undefined && now - this.lastVideoAt > 2500;
        const rtt = this.path === 'rtc' ? rtc?.rtt : this.rtt;
        if (!document.hidden && this.started) {
          const change = this.policy.sample({
            now,
            rtt: rtt ?? null,
            tcpRtt: this.rtt,
            jitter: this.clock.jitter,
            drops: this.skipped - (this.previousSkips || 0),
            receivedFps: stats.receivedFps,
            targetFps: this.captureFps || response.fps,
            stalled,
            path: this.path,
            rtcReady: rtc?.ready,
            rtcRtt: rtc?.rtt,
          });
          if (stalled && this.path === 'rtc') this.requestPath('wss');
          else if (change?.path) this.requestPath(change.path);
          else if (change?.bitrate) this.send({ type: 'bitrate', kbps: change.bitrate });
          if (rtc?.abort.signal.aborted && now - this.lastProbe > 45000) this.probeRtc();
        }
        this.previousSkips = this.skipped;
        this.onStats?.({
          ...stats,
          sampledAt: now,
          rttMs: rtt ?? null,
          transport: this.transport,
          remoteAddress: this.path === 'rtc' ? rtc?.remoteAddress : undefined,
          mediaSkipped: this.skipped,
          lateAudio: this.lateAudio,
          avSkewMs: this.avSkewMs,
          jitterBufferMs: this.clock.delay,
          bitrateKbps: this.appliedRate,
          captureTargetFps: this.captureFps,
        });
      }, 1000);
    });
    const frame = (now, meta) => {
      if (!this.valid() || !this.started) return;
      this.onFrame?.(now, meta);
      this.callback = this.element.requestVideoFrameCallback(frame);
    };
    if (this.element.requestVideoFrameCallback)
      this.callback = this.element.requestVideoFrameCallback(frame);
  }
  send(value) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(value));
  }
  probeRtc() {
    if (!this.response.rtcAvailable || !globalThis.RTCPeerConnection) return;
    this.lastProbe = performance.now();
    const rtc = (this.rtc = new RtcMedia({
      api: this.api,
      onPacket: (data) => {
        if (this.valid() && this.rtc === rtc && this.path === 'rtc') this.packet(data);
      },
      onFailure: () => {
        if (!this.valid() || this.rtc !== rtc) return;
        this.send({ type: 'rtc-close' });
        if (this.path === 'rtc') this.requestPath('wss');
      },
    }));
    void rtc.connect(this.sessionId, this.response.id).catch(() => rtc.failed());
  }

  requestPath(path) {
    if (path !== this.path && this.pendingPath !== path) {
      this.pendingPath = path;
      this.send({ type: 'media-path', path });
    }
  }

  changePath(path) {
    this.pendingPath = null;
    if (path === this.path) return;
    this.path = path;
    this.lastVideoAt = performance.now();
    this.clock = new MediaClock(this.mode);
    this.waitingKey = true;
    if (this.decoder?.state === 'configured') this.decoder.reset();
    this.clearFrames();
    this.clearAudio();
    this.transport = path === 'rtc' ? 'WebRTC / UDP / H.264' : this.response.transport;
    this.onTransport?.({ ...this.response, transport: this.transport });
    this.send({ type: 'keyframe' });
  }
  fail(error) {
    this.finish?.(error);
    if (this.started && this.valid()) this.onError(error);
  }
  codec(data) {
    for (let i = 0; i + 7 < data.length; i++) {
      if (data[i] || data[i + 1]) continue;
      const p = data[i + 2] === 1 ? i + 3 : data[i + 2] === 0 && data[i + 3] === 1 ? i + 4 : -1;
      if (p >= 0 && (data[p] & 31) === 7)
        return (
          'avc1.' +
          [...data.slice(p + 1, p + 4)].map((view) => view.toString(16).padStart(2, '0')).join('')
        );
    }
    return null;
  }
  reset(codec) {
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = new VideoDecoder({
      output: (frame) => {
        if (!this.valid()) {
          frame.close();
          return;
        }
        this.decoded++;
        this.clock.decoded(frame.timestamp, performance.now());
        this.frames.push(frame);
        if (this.frames.length > Math.min(48, Math.ceil(this.response.fps * 0.42) + 2)) {
          this.frames.shift().close();
          this.skipped++;
        }
        this.present();
      },
      error: (e) => this.fail(e),
    });
    // 让浏览器选择支持的解码器。强制 prefer-hardware 可能导致缺少硬件后端的设备异步关闭解码器。
    this.decoder.configure({
      codec,
      optimizeForLatency: true,
      hardwareAcceleration: 'no-preference',
    });
    this.codecName = codec;
  }
  clearFrames() {
    clearTimeout(this.paintTimer);
    this.paintTimer = null;
    for (const frame of this.frames) frame.close();
    this.frames.length = 0;
  }

  present() {
    if (this.paintTimer || !this.frames.length) return;
    const now = performance.now();
    let wait = this.clock.deadline(this.frames[0].timestamp) - now;
    if (wait <= 1) {
      let frame = this.frames.shift();
      // 按顺序解码参考帧。多帧集中到达时，只绘制已到播放时刻的最新帧，无需重建解码器。
      while (this.frames.length && this.clock.deadline(this.frames[0].timestamp) <= now) {
        frame.close();
        this.skipped++;
        frame = this.frames.shift();
      }
      try {
        this.context.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
        this.track.requestFrame();
        const audioTime = this.outputTime(now);
        const span = this.audioHistory.findLast(
          (item) => audioTime >= item.start && audioTime < item.end,
        );
        this.avSkewMs = span
          ? (frame.timestamp - span.timestamp) / 1000 - (audioTime - span.start) * 1000
          : null;
        void this.firstFrame();
      } finally {
        frame.close();
      }
      if (!this.frames.length) return;
      wait = this.clock.deadline(this.frames[0].timestamp) - now;
    }
    this.paintTimer = setTimeout(
      () => {
        this.paintTimer = null;
        this.present();
      },
      Math.max(0, Math.min(wait, 160)),
    );
  }
  packet(buffer) {
    this.bytes += buffer.byteLength;
    if (buffer.byteLength <= 24 || buffer.byteLength > 4 * 1024 * 1024)
      throw new Error('Invalid SDM1 packet');
    const view = new DataView(buffer),
      data = new Uint8Array(buffer, 24);
    if (view.getUint32(0) !== 0x53444d31) throw new Error('Invalid SDM1 packet');
    const timestamp = Number(view.getBigUint64(12)),
      now = performance.now();
    if (!Number.isSafeInteger(timestamp)) throw new Error('Invalid media timestamp');
    if (view.getUint8(4) === 2) {
      this.clock.observe(timestamp, now, false);
      this.audioPacket(view, data, timestamp);
      return;
    }
    if (view.getUint8(4) !== 1) throw new Error('Invalid SDM1 type');
    this.received++;
    this.lastVideoAt = now;
    this.clock.observe(timestamp, now, true);
    const key = Boolean(view.getUint8(5) & 1),
      codec = key ? this.codec(data) : null;
    const limit = Math.max(
      6,
      Math.ceil(this.response.fps * (this.mode === 'high-quality' ? 0.3 : 0.18)),
    );
    if (this.decoder?.decodeQueueSize > limit) {
      this.skipped += this.decoder.decodeQueueSize;
      this.waitingKey = true;
      this.decoder.reset();
      this.clearFrames();
    }
    if (this.waitingKey && (!key || !codec)) {
      this.skipped++;
      this.sendKey();
      return;
    }
    if (codec && (this.decoder?.state !== 'configured' || codec !== this.codecName))
      this.reset(codec);
    if (!this.decoder || this.decoder.state !== 'configured') {
      this.waitingKey = true;
      this.sendKey();
      return;
    }
    this.waitingKey = false;
    this.decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data }));
  }
  sendKey() {
    if (!this.keyAt || performance.now() - this.keyAt > 250) {
      this.keyAt = performance.now();
      this.send({ type: 'keyframe' });
    }
  }
  outputTime(now) {
    const ctx = this.audio;
    if (ctx?.state !== 'running') return NaN;
    const clock = ctx.getOutputTimestamp?.();
    return clock?.performanceTime > 0
      ? clock.contextTime + (now - clock.performanceTime) / 1000
      : ctx.currentTime - (ctx.outputLatency || 0);
  }

  audioPacket(view, data, timestamp) {
    const ctx = this.audio;
    if (
      !this.audioForwardEnabled ||
      !this.audioRequested ||
      ctx?.state !== 'running' ||
      view.getUint16(6) !== 48000 ||
      view.getUint16(8) !== 2 ||
      data.length % 4
    )
      return;
    const arrival = performance.now(),
      now = ctx.currentTime,
      outputTime = this.outputTime(arrival);
    this.clock.setAudioLead((now - outputTime) * 1000 + 20);
    const at = outputTime + (this.clock.deadline(timestamp) - arrival) / 1000;
    const count = data.length / 4,
      offset = Math.max(0, now - at);
    if (
      offset >= count / 48000 ||
      (at - now) * 1000 > MAX_PLAYOUT_DELAY_MS + 50 ||
      this.audioSources.size >= 64
    ) {
      this.lateAudio++;
      return;
    }
    const samples = ctx.createBuffer(2, count, 48000);
    const left = samples.getChannelData(0),
      right = samples.getChannelData(1);
    for (let i = 0; i < count; i++) {
      left[i] = view.getInt16(24 + i * 4, true) / 32768;
      right[i] = view.getInt16(26 + i * 4, true) / 32768;
    }
    const source = ctx.createBufferSource();
    source.buffer = samples;
    source.connect(ctx.destination);
    this.audioSources.add(source);
    source.onended = () => this.audioSources.delete(source);
    source.start(Math.max(now, at), offset);
    this.scheduledAudio++;
    this.audioHistory.push({
      start: Math.max(now, at),
      end: at + samples.duration,
      timestamp: timestamp + offset * 1e6,
    });
    if (this.audioHistory.length > 96) this.audioHistory.shift();
  }
  clearAudio() {
    for (const source of this.audioSources) source.stop();
    this.audioSources.clear();
    this.audioHistory.length = 0;
    this.avSkewMs = null;
    this.clock.setAudioLead(0);
  }
  async setAudioEnabled(enabled) {
    this.audioRequested = Boolean(enabled);
    this.audioBlocked = false;
    if (!enabled) {
      this.clearAudio();
      await this.audio?.suspend();
    } else if (this.audioForwardEnabled && this.valid()) {
      try {
        this.audio ||= new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
        // 浏览器阻止自动播放时，避免无限等待 resume()。
        void this.audio.resume().catch(() => {});
        this.audioBlocked = this.audio.state !== 'running';
        this.audio.onstatechange = () => {
          if (this.valid()) {
            this.audioBlocked = this.audioRequested && this.audio.state !== 'running';
            this.audioStatus();
          }
        };
      } catch {
        this.audioBlocked = true;
      }
    }
    this.audioStatus();
    return !this.audioBlocked;
  }
  audioStatus() {
    this.onAudioState?.({
      available: this.audioForwardEnabled,
      enabled: this.audioForwardEnabled && this.audioRequested && !this.audioBlocked,
      blocked: this.audioBlocked,
      muted: !this.audioRequested,
    });
  }
  close() {
    this.closed = true;
    this.finish?.(new Error('视频启动已取消'));
    clearTimeout(this.startTimer);
    clearInterval(this.timer);
    this.rtc?.close();
    this.clearFrames();
    this.clearAudio();
    if (this.callback !== undefined) this.element.cancelVideoFrameCallback?.(this.callback);
    this.ws?.close();
    if (this.decoder?.state !== 'closed') this.decoder?.close();
    this.audio?.close().catch(() => {});
    for (const track of this.mediaStream?.getTracks() || []) track.stop();
  }
}
