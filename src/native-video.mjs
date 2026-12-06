// SPDX-License-Identifier: MIT
import fs from 'node:fs';
import { randomBytes, randomUUID, timingSafeEqual, X509Certificate } from 'node:crypto';
import { EventEmitter } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { AgentRPC } from './agent-rpc.mjs';
import { loadAgentScript } from './agent-scripts.mjs';
import { HttpError } from './errors.mjs';
import { VIDEO_MODES, normalizeVideoMode } from './video-bridge.mjs';
import { log } from './logging.mjs';
import { MediaRtc, rtcSettings } from './media-rtc.mjs';

export const MEDIA_HEADER_BYTES = 24;
export function mediaPacket(packet) {
  if (
    !Buffer.isBuffer(packet) ||
    packet.length <= MEDIA_HEADER_BYTES ||
    packet.length > 4 * 1024 * 1024 ||
    packet.toString('ascii', 0, 4) !== 'SDM1'
  )
    throw new Error('Invalid native media packet');
  const kind = packet[4],
    key = Boolean(packet[5] & 1),
    width = packet.readUInt16BE(6),
    height = packet.readUInt16BE(8);
  const timestamp = Number(packet.readBigUInt64BE(12));
  if (![1, 2].includes(kind) || !Number.isSafeInteger(timestamp))
    throw new Error('Invalid media type or timestamp');
  if (kind === 1 && (width < 2 || height < 2 || width > 3840 || height > 2160 || width % 2 || height % 2))
    throw new Error('Invalid video size');
  if (
    kind === 2 &&
    (width !== 48000 || height !== 2 || (packet.length - 24) % 4 || packet.length > 24 + 19200)
  )
    throw new Error('Invalid PCM audio');
  return { kind, key, width, height, timestamp, sequence: packet.readUInt32BE(20) };
}

// 仅运行固定代码，通过私有标准输入传入配置，并使用哈希固定的本地可执行文件。拒绝浏览器提供的程序路径、URL、凭据或代码。
export const nativeMediaScript = `${loadAgentScript('native-media')}(a, done);`;

export class NativeVideoBridge extends EventEmitter {
  leases = new Map();
  constructor(config, mesh, options = {}) {
    super();
    this.config = config;
    this.mesh = mesh;
    this.rpc = options.rpc || new AgentRPC(mesh);
    const file = config.nativeVideoFile || '.local/native-video.json';
    this.settings =
      options.settings ||
      (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { devices: {} });
    this.rtcConfig = rtcSettings(this.settings.rtc);
    if (this.settings.agentUrl) {
      const url = new URL(this.settings.agentUrl);
      if (
        !['wss:', 'ws:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        url.pathname !== '/'
      )
        throw new Error('Invalid native media agent URL');
      if (url.protocol === 'ws:' && !['127.0.0.1', 'localhost'].includes(url.hostname))
        throw new Error('Native media requires WSS outside localhost');
    }
    for (const device of Object.values(this.settings.devices || {})) {
      if (
        !/^[a-f0-9]{64}$/.test(device.sha256 || '') ||
        !/^capture-[a-f0-9]{16}\.exe$/.test(device.filename || '') ||
        !device.filename.includes(device.sha256.slice(0, 16))
      )
        throw new Error('Invalid native capture manifest');
      for (const [mode, p] of Object.entries(device.profiles || {})) {
        normalizeVideoMode(mode);
        for (const [key, min, max] of [
          ['width', 2, 3840],
          ['height', 2, 2160],
          ['fps', 1, 120],
          ['bitrate', 250, 50000],
        ]) {
          if (p[key] !== undefined && (!Number.isInteger(p[key]) || p[key] < min || p[key] > max))
            throw new Error(`Invalid native video profile ${key}`);
        }
        if (p.audio !== undefined && typeof p.audio !== 'boolean')
          throw new Error('Invalid native audio preference');
      }
    }
    this.producers = new WebSocketServer({
      noServer: true,
      maxPayload: 4 * 1024 * 1024,
      perMessageDeflate: false,
    });
    this.viewers = new WebSocketServer({ noServer: true, maxPayload: 2048, perMessageDeflate: false });
    this.timer = setInterval(() => {
      for (const lease of this.leases.values()) {
        if (
          (!lease.viewer && Date.now() - lease.createdAt > 20000) ||
          Date.now() - lease.lastSeen > 90000 ||
          (lease.producer && Date.now() - lease.lastPacket > 20000)
        )
          void this.remove(lease);
        else if (lease.producer?.readyState === WebSocket.OPEN)
          lease.producer.send(JSON.stringify({ type: 'ping', at: Date.now() }));
      }
    }, 5000);
    this.timer.unref();
  }
  status(session, requestedMode = 'low-latency') {
    const device = this.settings.devices?.[session.desktop.nodeId];
    if (!device || !this.settings.agentUrl || session.desktop.platform === 'linux')
      return { available: false, backend: 'native' };
    const mode = normalizeVideoMode(requestedMode),
      canvas = session.desktop.frame?.canvas;
    const modes = Object.fromEntries(
      Object.entries(VIDEO_MODES).map(([m, defaults]) => {
        const profile = device.profiles?.[m] || {},
          w = canvas?.width || 1920,
          h = canvas?.height || 1080;
        const scale = Math.min(
          1,
          (profile.width || (m === 'low-latency' ? 1280 : 1920)) / w,
          (profile.height || (m === 'low-latency' ? 720 : 1080)) / h
        );
        return [
          m,
          {
            ...defaults,
            width: Math.max(2, Math.floor((w * scale) / 2) * 2),
            height: Math.max(2, Math.floor((h * scale) / 2) * 2),
            fps: profile.fps || 60,
            bitrate: profile.bitrate || defaults.bitrate,
            audio: profile.audio ?? defaults.audio,
          },
        ];
      })
    );
    return {
      available: true,
      backend: 'native',
      transport: 'WSS / H.264',
      rtcAvailable: Boolean(this.rtcConfig),
      mode,
      modes,
      ...modes[mode],
    };
  }
  owned(session, actor, id) {
    const lease = this.leases.get(id);
    if (!lease || lease.sessionId !== session.id || lease.actorId !== actor.id)
      throw new HttpError(404, 'video_not_found', '视频连接不存在');
    return lease;
  }
  async rtcOffer(session, actor, id, sdp, signal) {
    const lease = this.owned(session, actor, id);
    if (!this.rtcConfig || !lease.viewer)
      throw new HttpError(409, 'rtc_unavailable', 'WebRTC transport is unavailable');
    if (lease.rtc) throw new HttpError(409, 'rtc_busy', 'WebRTC negotiation is already in progress');
    const relay = new MediaRtc(
      this.rtcConfig,
      sdp,
      (event) => {
        if (event === 'closed') {
          lease.rtc = null;
          if (lease.path === 'rtc') this.selectPath(lease, 'wss');
        } else if (event === 'ready') {
          if (lease.viewer?.readyState === WebSocket.OPEN) lease.viewer.send('{"type":"rtc-ready"}');
        } else if (lease.path === 'rtc') {
          lease.waitingKey = true;
          this.keyframe(lease);
        }
      },
      signal
    );
    lease.rtc = relay;
    return { sdp: await relay.answer };
  }

  selectPath(lease, path) {
    lease.path = path === 'rtc' && lease.rtc?.ready ? 'rtc' : 'wss';
    lease.waitingKey = true;
    lease.congestedAt = 0;
    if (lease.viewer?.readyState === WebSocket.OPEN)
      lease.viewer.send(JSON.stringify({ type: 'media-path', path: lease.path }));
    this.keyframe(lease);
  }

  setBitrate(lease, kbps) {
    if (!Number.isFinite(kbps) || lease.producer?.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    if (now - (lease.rateChanged || 0) < 3000) return;
    const target = Math.min(lease.bitrate, Math.max(250, Math.round(kbps)));
    lease.rateChanged = now;
    lease.producer.send(JSON.stringify({ type: 'bitrate', bps: target * 1000 }));
  }
  async start(session, actor, _offer, signal, requestedMode = 'low-latency', audio) {
    const status = this.status(session, requestedMode),
      device = this.settings.devices?.[session.desktop.nodeId];
    if (!status.available) throw new HttpError(409, 'video_unavailable', '该设备尚未部署自研视频组件');
    if (session.desktop.state !== 'connected')
      throw new HttpError(409, 'desktop_disconnected', '请先连接桌面');
    if ([...this.leases.values()].some((lease) => lease.nodeId === session.desktop.nodeId))
      throw new HttpError(409, 'video_busy', '该桌面已有视频连接');
    if (!/^[a-f0-9]{64}$/.test(device.sha256) || !/^capture-[a-f0-9]{16}\.exe$/.test(device.filename))
      throw new Error('Invalid native capture manifest');
    const lease = {
      id: randomUUID(),
      sessionId: session.id,
      actorId: actor.id,
      nodeId: session.desktop.nodeId,
      token: randomBytes(32).toString('hex'),
      lastSeen: Date.now(),
      lastPacket: Date.now(),
      ...status,
      audio: audio ?? status.audio,
      createdAt: Date.now(),
      waitingKey: true,
    };
    this.leases.set(lease.id, lease);
    const url = new URL(`api/native-media/${lease.id}`, this.settings.agentUrl).href;
    const cert = this.config.httpsTls?.cert || this.config.tls?.cert;
    const pin =
      this.settings.certificateSha256 ||
      (cert && new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase());
    if (url.startsWith('wss:') && !/^[a-f0-9]{64}$/.test(pin || '')) {
      this.leases.delete(lease.id);
      throw new Error('A pinned TLS certificate is required');
    }
    const config = [
      `url=${url}`,
      `token=${lease.token}`,
      `pin=${pin || ''}`,
      `width=${lease.width}`,
      `height=${lease.height}`,
      `fps=${lease.fps}`,
      `mode=${lease.mode}`,
      `bitrate=${lease.bitrate * 1000}`,
      `audio=${(audio ?? lease.audio) ? 1 : 0}`,
      'start',
      '',
    ].join('\n');
    try {
      signal?.throwIfAborted();
      await this.rpc.call(
        lease.nodeId,
        nativeMediaScript,
        { operation: 'start', id: lease.id, filename: device.filename, sha256: device.sha256, config },
        signal
      );
      if (signal?.aborted || !this.leases.has(lease.id))
        throw new HttpError(409, 'video_cancelled', '视频连接已取消');
      log('native_video_started', { session: session.id, stream: lease.id, mode: lease.mode });
      return {
        ...status,
        audio: lease.audio,
        id: lease.id,
        streamPath: `/api/sessions/${session.id}/native-video/${lease.id}/stream`,
      };
    } catch (e) {
      await this.remove(lease);
      throw e;
    }
  }
  producerUpgrade(req, socket, head, id) {
    const lease = this.leases.get(id);
    if (!lease || lease.producer || lease.authenticating)
      throw new HttpError(404, 'video_not_found', 'Unknown media lease');
    this.producers.handleUpgrade(req, socket, head, (ws) => {
      lease.authenticating = true;
      let authenticated = false;
      lease.pendingProducer = ws;
      const deadline = setTimeout(() => ws.terminate(), 5000);
      deadline.unref();
      ws.on('error', () => {});
      ws.on('message', (data, binary) => {
        try {
          if (!authenticated) {
            if (binary || data.length > 256 || !this.leases.has(id))
              throw new Error('Invalid producer authentication');
            const input = JSON.parse(data.toString()),
              token = Buffer.from(String(input.token || ''));
            if (token.length !== 64 || !timingSafeEqual(token, Buffer.from(lease.token)))
              throw new Error('Invalid producer authentication');
            authenticated = true;
            clearTimeout(deadline);
            lease.pendingProducer = null;
            lease.producer = ws;
            lease.lastPacket = Date.now();
            ws.send(JSON.stringify({ type: 'ready' }));
            return;
          }
          if (!binary) {
            if (data.length > 4096) throw new Error('Invalid media status');
            const info = JSON.parse(data.toString());
            if (info.type === 'ready') {
              lease.info = {
                type: 'source',
                encoder: String(info.encoder || '').slice(0, 100),
                capture: String(info.capture || '').slice(0, 40),
                hardware: info.hardware === true,
              };
              this.sendStatus(lease);
            } else if (
              info.type === 'rate' &&
              lease.viewer?.readyState === WebSocket.OPEN &&
              Number.isInteger(info.bps)
            ) {
              lease.viewer.send(
                JSON.stringify({
                  type: 'rate',
                  bps: info.bps,
                  fps: Number.isInteger(info.fps) ? info.fps : null,
                  applied: info.applied === true,
                })
              );
            } else if (info.type === 'error') {
              log('native_video_error', {
                session: lease.sessionId,
                stage: String(info.stage || '').slice(0, 80),
                code: info.code,
              });
              void this.remove(lease);
            }
            return;
          }
          const media = mediaPacket(data);
          lease.lastPacket = Date.now();
          if (media.kind === 1 && (media.width !== lease.width || media.height !== lease.height))
            throw new Error('Unexpected source dimensions');
          if (media.kind === 2 && !lease.audio) return;
          if (lease.viewer?.readyState !== WebSocket.OPEN) return;
          const destination = lease.path === 'rtc' && lease.rtc?.ready ? lease.rtc : lease.viewer;
          // 为队列预留约一个短播放窗口，避免单个大关键帧导致后续参考帧全部被丢弃。
          const budget = Math.max(
            64 * 1024,
            (lease.bitrate * (lease.mode === 'low-latency' ? 160 : 280)) / 8
          );
          if (destination.bufferedAmount > budget) {
            if (media.kind === 1) {
              lease.waitingKey = true;
              this.keyframe(lease);
            }
            if (!lease.congestedAt) lease.congestedAt = Date.now();
            if (Date.now() - lease.congestedAt > 3000 && lease.path === 'rtc')
              this.selectPath(lease, 'wss');
            else if (Date.now() - lease.congestedAt > 10000) {
              lease.viewer.close(1013, 'Media backlog');
              void this.remove(lease);
            }
            return;
          }
          lease.congestedAt = 0;
          if (media.kind === 1 && lease.waitingKey && !media.key) {
            this.keyframe(lease);
            return;
          }
          if (media.kind === 1) lease.waitingKey = false;
          destination.send(data);
        } catch {
          ws.close(1008, 'Invalid media message');
        }
      });
      ws.on('close', () => {
        clearTimeout(deadline);
        lease.authenticating = false;
        if (lease.pendingProducer === ws) lease.pendingProducer = null;
        if (lease.producer === ws) {
          lease.producer = null;
          void this.remove(lease);
        }
      });
    });
  }
  sendStatus(lease) {
    if (lease.viewer?.readyState === WebSocket.OPEN && lease.info)
      lease.viewer.send(JSON.stringify(lease.info));
  }
  viewerUpgrade(req, socket, head, session, actor, id, reauthenticate) {
    const lease = this.owned(session, actor, id);
    if (lease.viewer) throw new HttpError(409, 'video_busy', '视频观看连接已存在');
    this.viewers.handleUpgrade(req, socket, head, (ws) => {
      lease.viewer = ws;
      lease.waitingKey = true;
      this.keyframe(lease);
      this.sendStatus(lease);
      ws.on('error', () => {});
      ws.on('message', (data, binary) => {
        try {
          reauthenticate();
          if (binary || data.length > 1024) throw new Error('Invalid media control');
          const input = JSON.parse(data.toString());
          lease.lastSeen = Date.now();
          if (input.type === 'keyframe') {
            lease.waitingKey = true;
            this.keyframe(lease);
          } else if (input.type === 'media-path' && ['rtc', 'wss'].includes(input.path))
            this.selectPath(lease, input.path);
          else if (input.type === 'rtc-close') lease.rtc?.close();
          else if (input.type === 'bitrate') this.setBitrate(lease, input.kbps);
          else if (input.type === 'ping') ws.send(JSON.stringify({ type: 'pong', at: input.at }));
          else throw new Error('Unknown media control');
        } catch {
          ws.close(1008, 'Media authentication or control rejected');
        }
      });
      ws.on('close', () => {
        if (lease.viewer === ws) {
          lease.viewer = null;
          void this.remove(lease);
        }
      });
    });
  }
  keyframe(lease) {
    if (lease.producer?.readyState === WebSocket.OPEN && Date.now() - (lease.lastKeyRequest || 0) > 200) {
      lease.lastKeyRequest = Date.now();
      lease.producer.send('{"type":"keyframe"}');
    }
  }
  touch(session, actor, id) {
    this.owned(session, actor, id).lastSeen = Date.now();
    return { ok: true };
  }
  async remove(lease) {
    if (!this.leases.delete(lease.id)) return;
    this.emit('leaseRemoved', { sessionId: lease.sessionId, id: lease.id });
    lease.rtc?.close();
    lease.pendingProducer?.terminate();
    lease.producer?.close(1000, 'Capture stopped');
    lease.viewer?.close(1000, 'Video ended');
    await this.rpc
      .call(lease.nodeId, nativeMediaScript, { operation: 'stop', id: lease.id })
      .catch(() => {});
  }
  async stop(session, actor, id) {
    await this.remove(this.owned(session, actor, id));
    return { ok: true };
  }
  sessionClosed(id) {
    for (const lease of this.leases.values()) if (lease.sessionId === id) void this.remove(lease);
  }
  viewerClosed(sessionId, actorId) {
    for (const lease of this.leases.values())
      if (lease.sessionId === sessionId && lease.actorId === actorId) void this.remove(lease);
  }
  actorClosed(id) {
    for (const lease of this.leases.values()) if (lease.actorId === id) void this.remove(lease);
  }
  async close() {
    clearInterval(this.timer);
    await Promise.all([...this.leases.values()].map((lease) => this.remove(lease)));
    for (const ws of [...this.producers.clients, ...this.viewers.clients]) ws.terminate();
    this.producers.close();
    this.viewers.close();
    this.rpc.close();
  }
}
