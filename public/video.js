// 此处只接收视频。输入仍通过网关已有的 WebSocket 控制通道发送，并校验控制权代次。
import { VideoStatsMeter } from './frame-meter.js';
import { NativeBrowserVideo } from './native-video.js';

export class BrowserVideo {
  constructor({ element, api, onReady, onStop, onFrame, onStats, onAudioState, onTransport }) {
    Object.assign(this, {
      element,
      api,
      onReady,
      onStop,
      onFrame,
      onStats,
      onAudioState,
      onTransport,
    });
    this.epoch = 0;
    this.active = false;
    this.audioBlocked = false;
    this.audioEnabled = true;
    this.mediaStream = null;
  }
  async start(sessionId, mode = 'low-latency') {
    await this.stop();
    const epoch = ++this.epoch;
    this.sessionId = sessionId;
    this.mode = mode;
    const status = await this.api(`/sessions/${sessionId}/video`);
    if (epoch !== this.epoch) return;
    if (status.backend === 'native') {
      const native = (this.native = new NativeBrowserVideo({
        element: this.element,
        api: this.api,
        mode,
        audioForwardEnabled: this.audioForwardEnabled !== false,
        audioEnabled: this.audioEnabled,
        isCurrent: () => epoch === this.epoch,
        onLease: (response) => {
          this.id = response.id;
          this.transport = response.transport;
          this.metadata = response;
        },
        onReady: (response) => {
          this.active = true;
          this.onReady(response);
        },
        onFrame: this.onFrame,
        onStats: this.onStats,
        onAudioState: (state) => {
          this.audioBlocked = state.blocked;
          this.onAudioState?.(state);
        },
        onTransport: (metadata) => {
          this.transport = metadata.transport;
          this.metadata = metadata;
          this.onTransport?.(metadata);
        },
        onError: (error) => {
          void this.stop(error.message);
        },
      }));
      try {
        return await native.start(sessionId, mode);
      } catch (error) {
        if (epoch === this.epoch) await this.stop();
        throw error;
      }
    }
    this.transport = 'WebRTC / H.264';
    const peer = (this.peer = new RTCPeerConnection({ iceServers: [] }));
    this.sessionId = sessionId;
    this.mode = mode;
    const video = peer.addTransceiver('video', { direction: 'recvonly' });
    // 这些值是延迟目标，实际支持取决于浏览器。高画质模式允许少量接收缓冲以吸收码率波动，低延迟模式始终请求最新帧。
    const jitterTarget = mode === 'high-quality' ? 100 : 0;
    try {
      if ('jitterBufferTarget' in video.receiver) video.receiver.jitterBufferTarget = jitterTarget;
    } catch {
      /* 浏览器可选接口。 */
    }
    try {
      if ('playoutDelayHint' in video.receiver)
        video.receiver.playoutDelayHint = mode === 'high-quality' ? 0.1 : 0;
    } catch {
      /* 浏览器可选接口。 */
    }
    this.audioForwardEnabled = this.audioForwardEnabled !== false;
    if (this.audioForwardEnabled) peer.addTransceiver('audio', { direction: 'recvonly' });
    const codecs = RTCRtpReceiver.getCapabilities('video')?.codecs.filter(
      (c) => c.mimeType.toLowerCase() === 'video/h264',
    );
    if (codecs?.length && video.setCodecPreferences) video.setCodecPreferences(codecs);
    peer.createDataChannel('dummy');
    this.mediaStream = new MediaStream();
    peer.ontrack = (event) => {
      if (epoch !== this.epoch) return;
      this.mediaStream.addTrack(event.track);
      this.element.srcObject = this.mediaStream;
    };
    try {
      await peer.setLocalDescription(await peer.createOffer());
      await new Promise((resolve) => {
        if (peer.iceGatheringState === 'complete') return resolve();
        const timer = setTimeout(done, 4000);
        function done() {
          clearTimeout(timer);
          peer.removeEventListener('icegatheringstatechange', changed);
          resolve();
        }
        function changed() {
          if (peer.iceGatheringState === 'complete') done();
        }
        peer.addEventListener('icegatheringstatechange', changed);
      });
      if (epoch !== this.epoch) return;
      const response = await this.api(`/sessions/${sessionId}/video`, {
        method: 'POST',
        body: JSON.stringify({ sdp: peer.localDescription.sdp, mode }),
        signal: AbortSignal.timeout(30000),
      });
      if (epoch !== this.epoch) {
        await this.api(`/sessions/${sessionId}/video/${response.id}`, { method: 'DELETE' }).catch(
          () => {},
        );
        return;
      }
      this.id = response.id;
      this.metadata = response;
      await peer.setRemoteDescription({ type: 'answer', sdp: response.sdp });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => done(new Error('视频启动超时，请检查网络、中转隧道及远端画面采集')),
          15000,
        );
        const done = (error) => {
          clearTimeout(timer);
          this.element.removeEventListener('playing', playing);
          error ? reject(error) : resolve();
        };
        const playing = () => done();
        this.element.addEventListener('playing', playing, { once: true });
        this.element.muted = !this.audioEnabled;
        this.element.volume = 1;
        this.element.play().catch((error) => {
          // Chromium 和 Edge 可能阻止自动播放有声流。保持视频会话，由操作员点击开启声音，避免桌面连接随之失败。
          if (error?.name !== 'NotAllowedError' || !this.audioEnabled) return done(error);
          this.audioBlocked = true;
          this.element.muted = true;
          this.element.play().then(() => {
            this.onAudioState?.({ enabled: false, blocked: true });
            done();
          }, done);
        });
      });
      if (epoch !== this.epoch) return;
      this.active = true;
      this.onAudioState?.({
        available: this.audioForwardEnabled,
        enabled: this.audioForwardEnabled && this.audioEnabled && !this.audioBlocked,
        blocked: this.audioBlocked,
        muted: !this.audioEnabled,
      });
      this.onReady(response);
      const frame = (now, meta) => {
        if (!this.active || epoch !== this.epoch) return;
        this.onFrame(now, meta);
        this.frameCallback = this.element.requestVideoFrameCallback(frame);
      };
      if (this.element.requestVideoFrameCallback)
        this.frameCallback = this.element.requestVideoFrameCallback(frame);
      peer.onconnectionstatechange = () => {
        if (epoch === this.epoch && ['failed', 'closed'].includes(peer.connectionState))
          void this.stop('视频链路已断开，已返回兼容画面');
      };
      const meter = new VideoStatsMeter();
      let statsBusy = false;
      const collectStats = async () => {
        if (statsBusy) return;
        statsBusy = true;
        try {
          const stats = await peer.getStats(),
            now = performance.now();
          if (epoch !== this.epoch) return;
          const transport = [...stats.values()].find(
            (stat) => stat.type === 'transport' && stat.selectedCandidatePairId,
          );
          const pair = stats.get(transport?.selectedCandidatePairId),
            remote = stats.get(pair?.remoteCandidateId);
          for (const stat of stats.values())
            if (stat.type === 'inbound-rtp' && stat.kind === 'video') {
              this.onStats({
                ...meter.sample(now, stat, this.element.getVideoPlaybackQuality?.()),
                sampledAt: now,
                rttMs: Number.isFinite(pair?.currentRoundTripTime)
                  ? pair.currentRoundTripTime * 1000
                  : null,
                remoteAddress: remote?.address || remote?.ip,
              });
            }
        } catch {
          /* 对端连接关闭时，可能已无法获取统计数据。 */
        } finally {
          statsBusy = false;
        }
      };
      void collectStats();
      this.statsTimer = setInterval(collectStats, 1000);
      this.keepalive = setInterval(() => {
        this.api(`/sessions/${sessionId}/video/${this.id}`, { method: 'PATCH' }).catch(() =>
          this.stop('视频会话已结束，已返回兼容画面'),
        );
      }, 30000);
    } catch (error) {
      if (epoch === this.epoch) await this.stop();
      throw error;
    }
  }
  async stop(message) {
    ++this.epoch;
    this.active = false;
    this.metadata = null;
    this.native?.close();
    this.native = null;
    clearInterval(this.statsTimer);
    clearInterval(this.keepalive);
    if (this.frameCallback !== undefined)
      this.element.cancelVideoFrameCallback?.(this.frameCallback);
    this.peer?.close();
    this.peer = null;
    this.element.pause();
    this.element.srcObject = null;
    this.mediaStream = null;
    this.audioBlocked = false;
    this.onAudioState?.({ available: this.audioForwardEnabled, enabled: false, blocked: false });
    const id = this.id,
      session = this.sessionId;
    this.id = null;
    this.onStop(message);
    if (id)
      await this.api(`/sessions/${session}/video/${id}`, { method: 'DELETE' }).catch(() => {});
  }
  async enableAudio() {
    return this.setAudioEnabled(true);
  }
  async setAudioEnabled(enabled) {
    this.audioEnabled = Boolean(enabled);
    if (this.native) return this.native.setAudioEnabled(enabled);
    if (!this.element.srcObject) return false;
    if (!this.audioEnabled) {
      this.audioBlocked = false;
      this.element.muted = true;
      this.onAudioState?.({ enabled: false, blocked: false, muted: true });
      return true;
    }
    this.element.muted = false;
    this.element.volume = 1;
    try {
      await this.element.play();
      this.audioBlocked = false;
      this.onAudioState?.({ enabled: true, blocked: false, muted: false });
      return true;
    } catch {
      this.element.muted = true;
      this.audioBlocked = true;
      this.onAudioState?.({ enabled: false, blocked: true, muted: false });
      return false;
    }
  }
  async toggleAudio() {
    return this.setAudioEnabled(this.audioBlocked ? true : !this.audioEnabled);
  }
}
