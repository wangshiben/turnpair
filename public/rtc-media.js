// SPDX-License-Identifier: MIT
// UDP 与 WSS 传输带相同时间戳的媒体数据。键鼠控制和租约归属仍由网关管理。
export class RtcMedia {
  constructor({ api, onPacket, onFailure }) {
    Object.assign(this, { api, onPacket, onFailure });
    this.abort = new AbortController();
  }

  async connect(sessionId, leaseId) {
    this.connectTimer = setTimeout(() => {
      if (!this.ready) this.failed();
    }, 18000);
    const peer = (this.peer = new RTCPeerConnection({
      iceServers: [],
      bundlePolicy: 'max-bundle',
    }));
    this.video = peer.createDataChannel('sdm-video', { ordered: true });
    this.audio = peer.createDataChannel('sdm-audio', { ordered: false, maxPacketLifeTime: 120 });
    for (const channel of [this.video, this.audio]) {
      channel.binaryType = 'arraybuffer';
      channel.onclose = () => this.failed();
      channel.onerror = () => this.failed();
    }
    this.video.onmessage = ({ data }) => {
      try {
        const frame = this.assemble(data);
        if (frame) this.onPacket(frame);
      } catch {
        this.failed();
      }
    };
    this.audio.onmessage = ({ data }) => {
      try {
        this.onPacket(data);
      } catch {
        this.failed();
      }
    };
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === 'failed' || peer.connectionState === 'disconnected')
        this.failed();
    };
    await peer.setLocalDescription(await peer.createOffer());
    if (peer.iceGatheringState !== 'complete') {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          peer.removeEventListener('icegatheringstatechange', changed);
          this.abort.signal.removeEventListener('abort', done);
          resolve();
        };
        const changed = () => {
          if (peer.iceGatheringState === 'complete') done();
        };
        const timer = setTimeout(done, 3000);
        peer.addEventListener('icegatheringstatechange', changed);
        this.abort.signal.addEventListener('abort', done, { once: true });
      });
    }
    this.abort.signal.throwIfAborted();
    const answer = await this.api(`/sessions/${sessionId}/video/${leaseId}/rtc`, {
      method: 'POST',
      body: JSON.stringify({ sdp: peer.localDescription.sdp }),
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(14000)]),
    });
    this.abort.signal.throwIfAborted();
    await peer.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
  }

  assemble(data) {
    if (!(data instanceof ArrayBuffer) || data.byteLength <= 8 || data.byteLength > 16384 + 8)
      throw new Error('Invalid media fragment');
    const header = new DataView(data);
    const total = header.getUint32(0),
      offset = header.getUint32(4);
    if (total <= 24 || total > 4 * 1024 * 1024 || offset + data.byteLength - 8 > total)
      throw new Error('Invalid media fragment size');
    if (!offset) {
      this.frame = new Uint8Array(total);
      this.offset = 0;
    }
    if (this.frame?.length !== total || this.offset !== offset)
      throw new Error('Discontinuous ordered media fragments');
    this.frame.set(new Uint8Array(data, 8), offset);
    this.offset += data.byteLength - 8;
    if (this.offset !== total) return null;
    const result = this.frame.buffer;
    this.frame = null;
    return result;
  }

  get ready() {
    return (
      this.serverReady && this.video?.readyState === 'open' && this.audio?.readyState === 'open'
    );
  }

  async sample() {
    if (!this.ready || this.sampling) return;
    this.sampling = true;
    try {
      const stats = await this.peer.getStats();
      const transport = [...stats.values()].find(
        (item) => item.type === 'transport' && item.selectedCandidatePairId,
      );
      const pair = stats.get(transport?.selectedCandidatePairId);
      const remote = stats.get(pair?.remoteCandidateId);
      this.remoteAddress = remote?.address || remote?.ip;
      this.rtt = Number.isFinite(pair?.currentRoundTripTime)
        ? pair.currentRoundTripTime * 1000
        : null;
    } catch {
      /* 拆除连接时可能已无法读取统计信息。 */
    } finally {
      this.sampling = false;
    }
  }

  failed() {
    if (this.abort.signal.aborted) return;
    this.close();
    this.onFailure?.();
  }

  close() {
    clearTimeout(this.connectTimer);
    this.abort.abort();
    this.peer?.close();
    this.frame = null;
  }
}
