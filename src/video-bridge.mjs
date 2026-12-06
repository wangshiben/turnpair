import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { EventEmitter } from 'node:events';
import { HttpError } from './errors.mjs';
import { log } from './logging.mjs';

const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

// 这些值属于浏览器接口约定，应保持较小且稳定。streamDevice() 还会将实际尺寸限制在采集桌面的范围内。
export const VIDEO_MODES = Object.freeze({
  'low-latency': Object.freeze({ label: '低延迟', bitrate: 2000, audio: false }),
  'high-quality': Object.freeze({ label: '高画质', bitrate: 6000, audio: true }),
});
export const DEFAULT_VIDEO_MODE = 'low-latency';

export function normalizeVideoMode(mode) {
  if (mode === undefined || mode === null || mode === '') return DEFAULT_VIDEO_MODE;
  if (typeof mode !== 'string' || !Object.hasOwn(VIDEO_MODES, mode)) {
    throw new HttpError(400, 'invalid_video_mode', '视频模式必须是 low-latency 或 high-quality');
  }
  return mode;
}

export function videoOffer(sdp, device, mode = DEFAULT_VIDEO_MODE) {
  if (typeof sdp !== 'string' || sdp.length > 120000 || !sdp.startsWith('v=0') || !/^m=video /m.test(sdp)) throw new HttpError(400, 'invalid_sdp', 'Invalid video offer');
  mode = normalizeVideoMode(mode);
  // 设备选择和流参数限制由网关决定。移除观看端 SDP 在会话和媒体两层附带的扩展。
  const lines = sdp.split(/\r?\n/).filter(line => line && !/^a=x-moonlight-/i.test(line)
    // 接收端的 mDNS 解析器在多网卡主机上可能出错。让浏览器主动向服务端候选地址发起检查，ICE 可据此发现浏览器实际端点，作为对端反射候选地址。
    && !/^a=candidate:.*\s[^\s]+\.local\s/i.test(line));
  const attributes = [
    `a=x-moonlight-host-id:${device.hostId}`, `a=x-moonlight-app-id:${device.appId}`,
    `a=x-moonlight-mode:${device.width}x${device.height}x${device.fps}`,
    `a=x-moonlight-bitrate:${device.bitrate}`, 'a=x-moonlight-hdr:0',
    ...(/^m=audio /m.test(sdp) ? ['a=x-moonlight-local-audio-play-mode:1'] : []),
    'a=x-moonlight-preferred-codec:1',
  ];
  lines.splice(lines.findIndex(line => line.startsWith('m=')), 0, ...attributes);
  return lines.join('\r\n') + '\r\n';
}

export function videoAnswer(sdp, mapping) {
  if (!mapping) return sdp;
  // 为此版本的接收端传入 UDP 套接字时，它会忽略 NAT 映射。仅通告操作员明确配置的同端口 FRP 映射，并保留用于直连的局域网候选地址。
  const seen = new Set(), lines = sdp.split(/\r?\n/), result = [];
  for (const line of lines) {
    if (line.startsWith('m=')) seen.clear();
    result.push(line);
    const parts = line.split(' ');
    if (!line.startsWith('a=candidate:') || parts[2]?.toLowerCase() !== 'udp' || parts[7] !== 'host') continue;
    const port = Number(parts[5]), key = `${parts[1]}:${port}`;
    if (port < mapping.minPort || port > mapping.maxPort || seen.has(key)) continue;
    seen.add(key);
    result.push(`a=candidate:frp${parts[1]}${port} ${parts[1]} udp 1694498815 ${mapping.address} ${port} typ srflx raddr ${parts[4]} rport ${port}`);
  }
  return result.join('\r\n');
}

export class VideoBridge extends EventEmitter {
  leases = new Map();
  constructor(config) {
    super();
    this.settings = null;
    const filename = config.videoBridgeFile || '.local/video-bridge.json';
    if (fs.existsSync(filename)) {
      const settings = JSON.parse(fs.readFileSync(filename, 'utf8'));
      const url = new URL(settings.baseUrl);
      if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/' || url.username || url.password || url.search || url.hash) throw new Error('Video backend must be bound to localhost');
      if (settings.publicRelay && (isIP(settings.publicRelay.address) !== 4 || !Number.isInteger(settings.publicRelay.minPort) || !Number.isInteger(settings.publicRelay.maxPort)
        || settings.publicRelay.minPort < 1024 || settings.publicRelay.maxPort > 65535 || settings.publicRelay.minPort > settings.publicRelay.maxPort)) throw new Error('Invalid video relay mapping');
      for (const device of Object.values(settings.devices || {})) {
        for (const [key, min, max] of [['hostId', 0, 4294967295], ['appId', 0, 4294967295], ['width', 320, 3840], ['height', 240, 2160], ['fps', 1, 120], ['bitrate', 1000, 100000]]) {
          if (!Number.isInteger(device[key]) || device[key] < min || device[key] > max) throw new Error(`Invalid video ${key}`);
        }
        if (device.profiles !== undefined) this.validateProfiles(device.profiles);
      }
      this.settings = settings;
    }
    this.timer = setInterval(() => {
      for (const lease of this.leases.values()) if (Date.now() - lease.lastSeen > 90000) void this.remove(lease);
    }, 15000); this.timer.unref();
  }
  validateProfiles(profiles) {
    if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) throw new Error('Invalid video profiles');
    for (const [mode, profile] of Object.entries(profiles)) {
      normalizeVideoMode(mode);
      if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Error(`Invalid video profile ${mode}`);
      for (const [key, min, max] of [['width', 320, 3840], ['height', 240, 2160], ['fps', 1, 120], ['bitrate', 1000, 100000]]) {
        if (profile[key] !== undefined && (!Number.isInteger(profile[key]) || profile[key] < min || profile[key] > max)) throw new Error(`Invalid video profile ${mode}.${key}`);
      }
      if (profile.audio !== undefined && typeof profile.audio !== 'boolean') throw new Error(`Invalid video profile ${mode}.audio`);
    }
  }
  streamDevice(session, requestedMode = DEFAULT_VIDEO_MODE) {
    const configured = this.settings?.devices?.[session.desktop.nodeId];
    if (!configured) return null;
    const mode = normalizeVideoMode(requestedMode);
    const defaults = VIDEO_MODES[mode];
    const profile = configured.profiles?.[mode] || {};
    // 每种模式可覆盖所有媒体参数，旧配对文件即使没有模式配置段也可继续使用。
    const selected = {
      ...configured,
      ...profile,
      bitrate: profile.bitrate ?? (mode === DEFAULT_VIDEO_MODE ? Math.min(configured.bitrate, defaults.bitrate) : Math.max(configured.bitrate, defaults.bitrate)),
      audio: profile.audio ?? defaults.audio,
      mode,
    };
    // 向 Sunshine 传入桌面宽高比，避免放大已配置的小尺寸视频。将 1920×1080 的旧配对参数用于 1024×768 采集会造成黑边或拉伸，使浏览器坐标错位。主动选择较小尺寸可节省带宽。
    const canvas = session.desktop.frame?.canvas;
    const actualWidth = Number.isInteger(canvas?.width) && canvas.width >= 320 ? canvas.width : selected.width;
    const actualHeight = Number.isInteger(canvas?.height) && canvas.height >= 240 ? canvas.height : selected.height;
    const scale = Math.min(1, selected.width / actualWidth, selected.height / actualHeight);
    const even = value => Math.max(2, Math.floor(value / 2) * 2);
    const width = even(actualWidth * scale), height = even(actualHeight * scale);
    return { ...selected, width, height };
  }
  status(session, requestedMode = DEFAULT_VIDEO_MODE) {
    const device = this.streamDevice(session, requestedMode);
    if (!device) return { available: false };
    const modes = Object.fromEntries(Object.keys(VIDEO_MODES).map(mode => {
      const selected = this.streamDevice(session, mode);
      return [mode, { label: VIDEO_MODES[mode].label, width: selected.width, height: selected.height, fps: selected.fps, bitrate: selected.bitrate, audio: selected.audio }];
    }));
    return { available: true, mode: device.mode, width: device.width, height: device.height, fps: device.fps, bitrate: device.bitrate, audio: device.audio, modes, transport: 'WebRTC / H.264' };
  }
  async request(path, options = {}, retry = true) {
    if (!this.cookie) {
      const res = await fetch(this.settings.baseUrl + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: this.settings.username, password: this.settings.password }), signal: AbortSignal.timeout(5000) });
      if (!res.ok || !res.headers.get('set-cookie')) throw new HttpError(503, 'video_login_failed', '视频服务暂不可用');
      this.cookie = res.headers.get('set-cookie').split(';')[0];
    }
    const res = await fetch(this.settings.baseUrl + path, { ...options,
      headers: { ...options.headers, Cookie: this.cookie }, signal: options.signal || AbortSignal.timeout(20000) });
    if (res.status === 401 && retry) { this.cookie = null; return this.request(path, options, false); }
    return res;
  }
  async start(session, actor, sdp, signal, requestedMode = DEFAULT_VIDEO_MODE) {
    const mode = normalizeVideoMode(requestedMode);
    if (!this.status(session, mode).available) throw new HttpError(409, 'video_unavailable', '该设备尚未安装视频组件');
    if (session.desktop.state !== 'connected') throw new HttpError(409, 'desktop_disconnected', '请先连接桌面');
    const device = this.streamDevice(session, mode);
    const offer = videoOffer(sdp, device, mode);
    if ([...this.leases.values()].some(l => l.nodeId === session.desktop.nodeId)) throw new HttpError(409, 'video_busy', '该桌面已有视频观看连接，可使用兼容画面或关闭原视频连接');
    const lease = { id: randomUUID(), sessionId: session.id, actorId: actor.id, nodeId: session.desktop.nodeId, lastSeen: Date.now(), starting: true };
    this.leases.set(lease.id, lease);
    try {
      let response, location, responseBody;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (signal?.aborted) throw new HttpError(409, 'video_cancelled', '视频连接已取消');
        response = await this.request('/api/host/stream/webrtc', { method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: offer });
        location = response.headers.get('location');
        responseBody = await response.text();
        const upstreamPath = location && /^\/api\/host\/stream\/webrtc\/\d+$/.test(location) ? location : null;
        if (response.ok && upstreamPath) { lease.path = upstreamPath; break; }
        if (attempt === 0 && response.status >= 500) {
          if (upstreamPath) await this.request(upstreamPath, { method: 'DELETE', signal: AbortSignal.timeout(5000) }).catch(() => {});
          log('video_upstream_retry', { session: session.id, nodeId: session.desktop.nodeId, hostId: device.hostId, status: response.status });
          await delay(300);
          continue;
        }
        if (upstreamPath) lease.path = upstreamPath;
        break;
      }
      if (!response.ok || !lease.path) {
        log('video_upstream_error', {
          session: session.id, nodeId: session.desktop.nodeId, hostId: device.hostId,
          status: response.status, body: responseBody.slice(0, 512), location: location || undefined,
        });
        throw new HttpError(502, 'video_start_failed', `视频启动失败（${response.status}）`);
      }
      const answer = videoAnswer(responseBody, this.settings.publicRelay);
      if (!answer.startsWith('v=0') || answer.length > 150000) throw new HttpError(502, 'video_invalid_answer', '视频协商失败');
      if (signal?.aborted || !this.leases.has(lease.id) || session.desktop.state !== 'connected') throw new HttpError(409, 'video_cancelled', '视频连接已取消');
      lease.starting = false;
      log('video_started', { session: session.id, stream: lease.id, fps: device.fps });
      return { id: lease.id, sdp: answer, ...this.status(session, mode) };
    } catch (error) { await this.remove(lease); throw error; }
  }
  owned(session, actor, id) {
    const lease = this.leases.get(id);
    if (!lease || lease.sessionId !== session.id || lease.actorId !== actor.id) throw new HttpError(404, 'video_not_found', '视频连接不存在');
    return lease;
  }
  touch(session, actor, id) { this.owned(session, actor, id).lastSeen = Date.now(); return { ok: true }; }
  async remove(lease) {
    if (this.leases.delete(lease.id)) this.emit('leaseRemoved', { sessionId: lease.sessionId, id: lease.id });
    if (lease.path) {
      const path = lease.path; delete lease.path;
      try { await this.request(path, { method: 'DELETE', signal: AbortSignal.timeout(5000) }); }
      catch { log('video_stop_failed', { session: lease.sessionId, stream: lease.id }); }
    }
  }
  async stop(session, actor, id) { await this.remove(this.owned(session, actor, id)); return { ok: true }; }
  sessionClosed(id) { for (const l of this.leases.values()) if (l.sessionId === id) void this.remove(l); }
  viewerClosed(sessionId, actorId) { for (const l of this.leases.values()) if (l.sessionId === sessionId && l.actorId === actorId) void this.remove(l); }
  actorClosed(id) { for (const l of this.leases.values()) if (l.actorId === id) void this.remove(l); }
  async close() { clearInterval(this.timer); await Promise.all([...this.leases.values()].map(l => this.remove(l))); }
}
