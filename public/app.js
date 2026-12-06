import { FrameRateMeter, LatestImageQueue, readFrameMarker } from './frame-meter.js';
import { BrowserGamepad } from './gamepad.js';
import { DesktopSharingUI } from './sharing.js';
import { BrowserVideo } from './video.js';
import { createAiPanel } from './ai-panel.js';

const $ = (id) => document.getElementById(id);
let me,
  current,
  socket,
  devices = [],
  requestId = 0,
  reconnectTimer,
  intentionalClose = false,
  connectionEpoch = 0;
let imageDecoder = null;
let metricsReceivedAt = 0,
  metricsPending = false;
let controlPending = false;
const canvas = $('desktop');
const ctx = canvas.getContext('2d');
const videoElement = $('desktop-video');
const audioToggle = $('audio-toggle');
const audioForwardOption = $('audio-forward-option');
const audioForwardToggle = $('audio-forward-toggle');
const videoModeOption = $('video-mode-option');
const videoModeSelect = $('video-mode-select');
let videoPending = false,
  videoAvailable = false,
  videoStats = null;
let videoTargetFps = 60;
const videoModeLabels = { 'low-latency': '低延迟', 'high-quality': '高画质' };
const displayElement = () => (videoClient.active ? videoElement : canvas);
const desktopPanel = $('desktop-panel');
let pageFullscreen = false,
  fullscreenPending = false;
const nativeFullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement;
const desktopFullscreen = () => pageFullscreen || nativeFullscreenElement() === desktopPanel;
function updateFullscreen() {
  const active = desktopFullscreen();
  desktopPanel.classList.toggle('is-fullscreen', active);
  document.body.classList.toggle('desktop-fullscreen-open', active);
  $('fullscreen').textContent = active ? '退出全屏' : '全屏';
  $('fullscreen').setAttribute('aria-pressed', String(active));
  $('fullscreen').title = active ? '退出全屏（Esc）' : '全屏显示远程桌面';
  $('fullscreen').disabled = fullscreenPending;
}
async function exitDesktopFullscreen() {
  pageFullscreen = false;
  try {
    if (nativeFullscreenElement() === desktopPanel) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      await exit.call(document);
    }
  } catch {
    /* 浏览器可能已响应 Esc 键并退出原生全屏。 */
  }
  updateFullscreen();
}
$('fullscreen').onclick = async () => {
  if (fullscreenPending) return;
  fullscreenPending = true;
  updateFullscreen();
  try {
    if (desktopFullscreen()) await exitDesktopFullscreen();
    else {
      const request = desktopPanel.requestFullscreen || desktopPanel.webkitRequestFullscreen;
      try {
        if (!request) throw new Error('Fullscreen API unavailable');
        await request.call(desktopPanel);
      } catch {
        pageFullscreen = true;
      }
    }
  } finally {
    fullscreenPending = false;
    updateFullscreen();
    if (!displayElement().classList.contains('hidden')) displayElement().focus({ preventScroll: true });
  }
};
for (const event of ['fullscreenchange', 'webkitfullscreenchange'])
  document.addEventListener(event, () => {
    updateFullscreen();
    if (!$('workspace').classList.contains('hidden') && !displayElement().classList.contains('hidden'))
      displayElement().focus({ preventScroll: true });
  });
document.addEventListener(
  'keydown',
  (event) => {
    if (event.key !== 'Escape' || !desktopFullscreen()) return;
    event.preventDefault();
    event.stopPropagation();
    void exitDesktopFullscreen();
  },
  true
);
const markerCanvas = document.createElement('canvas');
markerCanvas.width = markerCanvas.height = 32;
const markerContext = markerCanvas.getContext('2d', { willReadFrequently: true });
const paintMeter = new FrameRateMeter(),
  refreshMeter = new FrameRateMeter(),
  probeMeter = new FrameRateMeter();
let frameDirty = false,
  frameAnimation = 0,
  frameReportedAt = 0,
  probe = null,
  probePending = false;
let markerFrame = null,
  probeFirstAt = null,
  probeFrames = 0,
  probeAverage = null,
  probeInterrupted = false,
  probeDeadline = null;
let probeReadJob = null;
const probeRunning = () => ['starting', 'running'].includes(probe?.state);
const frameValue = (value) => (Number.isFinite(value) ? value.toFixed(1) : '—');
function resetProbeMeter(now = performance.now()) {
  probeMeter.reset(now);
  markerFrame = null;
  probeFirstAt = null;
  probeFrames = 0;
  probeAverage = null;
}
function recordProbeFrame(pixels, now) {
  const frame = readFrameMarker(pixels);
  if (frame === null || frame === markerFrame) return;
  if (probeFirstAt === null) {
    probeFirstAt = now;
    probeMeter.reset(now);
  } else probeMeter.mark(now);
  markerFrame = frame;
  probeFrames++;
}
function readProbeFrame(marker, now) {
  if (!videoClient.active) {
    markerContext.drawImage(canvas, marker.x, marker.y, 32, 32, 0, 0, 32, 32);
    recordProbeFrame(markerContext.getImageData(0, 0, 32, 32).data, now);
    return;
  }
  if (probeReadJob) return;
  const job = (probeReadJob = { epoch: connectionEpoch, id: probe.id });
  const sx = videoElement.videoWidth / canvas.width,
    sy = videoElement.videoHeight / canvas.height;
  // 先异步裁剪，再读取像素。此前同步把整帧视频绘制到 CPU 画布，每次约会阻塞主线程 9 毫秒。
  createImageBitmap(
    videoElement,
    Math.floor(marker.x * sx),
    Math.floor(marker.y * sy),
    Math.max(1, Math.floor(32 * sx)),
    Math.max(1, Math.floor(32 * sy)),
    { resizeWidth: 32, resizeHeight: 32, resizeQuality: 'pixelated' }
  )
    .then((image) => {
      try {
        if (
          job.epoch !== connectionEpoch ||
          job.id !== probe?.id ||
          !probeRunning() ||
          document.hidden ||
          !videoClient.active
        )
          return;
        const at = performance.now();
        if (probeDeadline !== null && at > probeDeadline) return;
        markerContext.drawImage(image, 0, 0);
        recordProbeFrame(markerContext.getImageData(0, 0, 32, 32).data, at);
      } finally {
        image.close();
      }
    })
    .catch(() => {
      /* 切换或关闭视频时，当前帧可能已无法读取。 */
    })
    .finally(() => {
      if (probeReadJob === job) probeReadJob = null;
    });
}
function showFramePanel(now = performance.now()) {
  const connected = socket?.readyState === WebSocket.OPEN;
  const visible = connected && !document.hidden;
  const freshVideoStats = videoStats && now - videoStats.sampledAt < 3000;
  const playback = videoClient.active && freshVideoStats ? videoStats.playbackFps : null;
  $('paint-fps').textContent = visible
    ? frameValue(
        videoClient.active && videoElement.getVideoPlaybackQuality ? playback : paintMeter.rate(now)
      )
    : '—';
  $('paint-detail').textContent = videoClient.active
    ? videoElement.getVideoPlaybackQuality
      ? 'FPS · 浏览器未丢弃帧'
      : 'FPS · 视频回调计数'
    : 'FPS · 兼容画面更新';
  const diagnostics = $('video-diagnostics');
  diagnostics.classList.toggle('hidden', !videoClient.active);
  if (videoClient.active) {
    const stat = freshVideoStats ? videoStats : {};
    const details = [
      `接收 ${frameValue(stat.receivedFps)} FPS`,
      `解码 ${frameValue(stat.decodedFps)} FPS`,
      `播放器丢帧 ${frameValue(stat.droppedPercent)}%`,
      `RTT ${frameValue(stat.rttMs)} ms`,
    ];
    if (stat.mediaSkipped != null) details.push(`接收端累计跳过 ${stat.mediaSkipped} 帧`);
    if (stat.lateAudio != null && videoClient.audioForwardEnabled)
      details.push(`跳过音频 ${stat.lateAudio} 包`);
    if (Number.isFinite(stat.avSkewMs)) details.push(`估计音画差 ${Math.round(stat.avSkewMs)} ms`);
    if (stat.bitrateKbps != null) details.push(`编码目标 ${stat.bitrateKbps} kbps`);
    if (stat.captureTargetFps != null) details.push(`采集目标 ${stat.captureTargetFps} FPS`);
    if (stat.decodeMs != null) details.push(`解码 ${frameValue(stat.decodeMs)} ms/帧`);
    if (stat.remoteAddress) details.push(`媒体 ${stat.remoteAddress}`);
    diagnostics.textContent = details.join(' · ');
  }
  $('refresh-fps').textContent = visible ? frameValue(refreshMeter.rate(now)) : '—';
  $('source-fps').textContent = frameValue(probeRunning() ? probe?.sourceFps : probe?.sourceAverageFps);
  $('source-detail').textContent = probe?.id
    ? `FPS${probeRunning() ? '' : ' · 平均'}${probe.screenRefreshHz ? ` / 显示模式 ${probe.screenRefreshHz.toFixed(1)} Hz` : ''}`
    : '等待双端检测';
  $('probe-fps').textContent = frameValue(
    probeRunning() ? (visible && probeFirstAt !== null ? probeMeter.rate(now) : null) : probeAverage
  );
  $('probe-detail').textContent =
    `${probeRunning() ? 'FPS · 实时' : 'FPS · 测试均值'}${probeInterrupted ? ' · 前台片段' : ''}`;
  const states = {
    starting: '正在打开桌面测试图案…',
    running: '双端检测中 · 15 秒后自动关闭',
    complete: '双端检测完成',
    stopped: '双端检测已停止',
    error: probe?.message,
  };
  $('frame-status').textContent = !connected
    ? '等待连接'
    : document.hidden
      ? '页面在后台 · 浏览器计数暂停'
      : states[probe?.state] ||
        (probe?.available ? '前台实时检测 · 可运行双端对比' : probe?.reason || '前台实时检测');
  $('frame-test').textContent = probeRunning() ? '停止检测' : '双端检测 · 15 秒';
  $('frame-test').disabled =
    probePending ||
    !connected ||
    (!probeRunning() &&
      (!probe?.available || current?.owner !== 'human' || current?.state !== 'connected'));
}
function showProbe(status) {
  if (!status) return;
  const now = performance.now(),
    wasRunning = probeRunning();
  if (status.id !== probe?.id) {
    resetProbeMeter(now);
    probeInterrupted = false;
    probeDeadline = null;
  }
  probe = status;
  if (probeRunning() && Number.isFinite(status.remainingSeconds))
    probeDeadline = now + status.remainingSeconds * 1000;
  if (wasRunning && !probeRunning() && probeFirstAt !== null && !document.hidden) {
    // 源端测试结束后，到下一条状态消息之间的等待时间不计入测量。
    probeAverage =
      ((probeFrames - 1) * 1000) / Math.max(1, Math.min(now, probeDeadline ?? now) - probeFirstAt);
  }
  showFramePanel(now);
}
function frameTick(now) {
  frameAnimation = 0;
  if (socket?.readyState !== WebSocket.OPEN || document.hidden) return;
  refreshMeter.mark(now);
  if (frameDirty) {
    frameDirty = false;
    if (!videoClient.active) paintMeter.mark(now);
    const marker = probeRunning() && (probeDeadline === null || now <= probeDeadline) && probe.marker;
    if (
      marker &&
      marker.x >= 0 &&
      marker.y >= 0 &&
      marker.x + 32 <= canvas.width &&
      marker.y + 32 <= canvas.height
    ) {
      readProbeFrame(marker, now);
    }
  }
  if (now - frameReportedAt >= 500) {
    frameReportedAt = now;
    showFramePanel(now);
  }
  frameAnimation = requestAnimationFrame(frameTick);
}
function startFrameMeter() {
  cancelAnimationFrame(frameAnimation);
  const now = performance.now();
  paintMeter.reset(now);
  refreshMeter.reset(now);
  frameReportedAt = now;
  if (!document.hidden && socket?.readyState === WebSocket.OPEN)
    frameAnimation = requestAnimationFrame(frameTick);
  showFramePanel(now);
}
function stopFrameMeter() {
  cancelAnimationFrame(frameAnimation);
  frameAnimation = 0;
  frameDirty = false;
  showFramePanel();
}
const labels = {
  click: '点击',
  move: '移动',
  drag: '拖拽',
  type: '输入文字',
  key: '组合键',
  scroll: '滚动',
  mouse_down: '鼠标按下',
  mouse_up: '鼠标释放',
  key_down: '键盘按下',
  key_up: '键盘释放',
  release: '释放按键',
  ctrl_alt_delete: 'Ctrl+Alt+Del',
  'control:human': '人工接管',
  'control:model': '交给模型',
  viewer_disconnected: '观看页面断开',
};

function notice(message = '') {
  $('notice').textContent = message;
  $('notice').classList.toggle('hidden', !message);
}
function formatBytes(value, rate = false) {
  if (!Number.isFinite(value)) return '—';
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(unit ? 1 : 0)} ${units[unit]}${rate ? '/s' : ''}`;
}
function showMetrics(metrics, stream = false) {
  metricsReceivedAt = performance.now();
  $('resources').classList.remove('stale');
  $('resource-status').textContent = stream ? '实时 · 每秒更新' : '网关 · 每 2 秒更新';
  $('resource-status').title = `采样时间：${new Date(metrics.sampledAt).toLocaleTimeString()}`;
  $('cpu').textContent = Number.isFinite(metrics.cpuPercentOfOneCore)
    ? `${metrics.cpuPercentOfOneCore.toFixed(1)}%`
    : '采样中';
  $('memory').textContent = formatBytes(metrics.memory.rss);
  const network = stream && metrics.network?.scope === 'viewer-websocket-payload' ? metrics.network : null;
  $('network-receive').textContent = formatBytes(
    network ? network.toBrowserBytesPerSecond + (videoStats?.bytesPerSecond || 0) : null,
    true
  );
  $('network-send').textContent = formatBytes(network?.fromBrowserBytesPerSecond, true);
  $('network-received-total').textContent = formatBytes(
    network ? network.toBrowserBytes + (videoStats?.bytes || 0) : null
  );
  $('network-sent-total').textContent = formatBytes(network?.fromBrowserBytes);
}
function staleMetrics(message = '等待连接') {
  metricsReceivedAt = 0;
  $('resource-status').textContent = message;
  $('resources').classList.add('stale');
  for (const id of ['network-receive', 'network-send']) $(id).textContent = '—';
}
async function refreshMetrics() {
  if (!me || metricsPending) return;
  const age = performance.now() - metricsReceivedAt;
  if (socket?.readyState === WebSocket.OPEN && metricsReceivedAt && age < 3500) return;
  metricsPending = true;
  const actor = me,
    epoch = connectionEpoch;
  try {
    const metrics = await api('/metrics', { signal: AbortSignal.timeout(4000) });
    if (me === actor && epoch === connectionEpoch && socket?.readyState !== WebSocket.OPEN)
      showMetrics(metrics);
    else if (
      me === actor &&
      epoch === connectionEpoch &&
      (!metricsReceivedAt || performance.now() - metricsReceivedAt >= 3500)
    )
      staleMetrics('数据延迟');
  } catch {
    if (me === actor && epoch === connectionEpoch) staleMetrics('更新中断');
  } finally {
    metricsPending = false;
  }
}
const diagnosticsKey = 'desktop.connection-events.v1';
let connectionEvents = [],
  reportingConnection = false;
try {
  const stored = JSON.parse(sessionStorage.getItem(diagnosticsKey) || '[]');
  if (Array.isArray(stored)) connectionEvents = stored.slice(-40);
} catch {
  /* 隐私浏览模式下可能无法访问存储空间。 */
}
function persistConnectionEvents() {
  try {
    sessionStorage.setItem(diagnosticsKey, JSON.stringify(connectionEvents));
  } catch {
    /* 保留内存中的缓冲数据。 */
  }
}
function connectionEvent(event, details = {}) {
  connectionEvents.push({
    clientAt: new Date().toISOString(),
    event,
    online: navigator.onLine,
    ...details,
  });
  connectionEvents = connectionEvents.slice(-40);
  persistConnectionEvents();
}
async function reportConnectionEvents() {
  if (!me || reportingConnection || !connectionEvents.length) return;
  reportingConnection = true;
  const events = connectionEvents.slice();
  try {
    const response = await fetch('/api/client-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events }),
      signal: AbortSignal.timeout(5000),
    });
    if (response.ok) {
      const sent = new Set(events);
      connectionEvents = connectionEvents.filter((event) => !sent.has(event));
      persistConnectionEvents();
    }
  } catch {
    /* 后续 API 请求成功时再试，避免上报失败触发递归上报。 */
  } finally {
    reportingConnection = false;
  }
}
async function api(path, options = {}) {
  let response;
  const route = path
    .split('?')[0]
    .replace(/^\/sessions\/[^/]+/, '/sessions/:id')
    .replace(/(\/video)\/[^/]+$/, '$1/:stream');
  try {
    response = await fetch(`/api${path}`, {
      ...options,
      signal: options.signal || AbortSignal.timeout(20_000),
      headers: { 'Content-Type': 'application/json', ...options.headers },
    });
  } catch (error) {
    const kind =
      error.name === 'TimeoutError' ? 'timeout' : error.name === 'AbortError' ? 'aborted' : 'network';
    connectionEvent('api_network_error', { route, kind });
    const message = !navigator.onLine
      ? '浏览器当前处于离线状态，请恢复网络后重试。'
      : kind === 'timeout'
        ? `连接服务超时（${location.host}），请稍后重试。`
        : `无法连接服务（${location.host}），请检查网络或服务状态。`;
    throw Object.assign(new Error(message, { cause: error }), { network: true });
  }
  const data = await response.json();
  if (!response.ok) {
    if (response.status >= 500 || response.status === 401)
      connectionEvent('api_http_error', { route, status: response.status });
    if (response.status === 401) showLogin();
    throw Object.assign(new Error(data.message || data.error), { status: response.status });
  }
  void reportConnectionEvents();
  return data;
}
const post = (path, data) => api(path, { method: 'POST', body: JSON.stringify(data) });
const controlling = () =>
  !controlPending &&
  current &&
  current.state === 'connected' &&
  current.owner === 'human' &&
  current.holder === me?.id &&
  socket?.readyState === WebSocket.OPEN;
const aiPanel = createAiPanel({
  api,
  getSession: () => current,
  getActor: () => me,
  canStart: controlling,
  notice,
});
const gamepadClient = new BrowserGamepad({
  canControl: controlling,
  getSocket: () => socket,
  getGeneration: () => current?.generation,
});
const sharing = new DesktopSharingUI({ canControl: controlling, getSession: () => current, input });
const videoClient = new BrowserVideo({
  element: videoElement,
  api,
  onReady(response) {
    imageDecoder?.pause();
    socket?.readyState === WebSocket.OPEN &&
      socket.send(JSON.stringify({ type: 'video-mode', enabled: true, id: videoClient.id }));
    canvas.classList.add('hidden');
    videoElement.classList.remove('hidden');
    $('placeholder').classList.add('hidden');
    $('video-toggle').textContent = '返回兼容画面';
    $('video-toggle').setAttribute('aria-pressed', 'true');
    $('transport').textContent = videoClient.transport || 'H.264';
    const modeLabel = videoModeLabels[videoClient.mode] || videoClient.mode;
    $('video-status').textContent =
      `${modeLabel} · ${videoClient.transport} · ${response.width} × ${response.height} · ${response.fps} FPS 目标 · ${response.bitrate} kbps`;
    audioForwardOption.classList.toggle('hidden', !videoClient.audioForwardEnabled);
    paintMeter.reset(performance.now());
    updateInput();
  },
  onStop(message) {
    if (imageDecoder?.paused) imageDecoder.resume();
    socket?.readyState === WebSocket.OPEN &&
      socket.send(JSON.stringify({ type: 'video-mode', enabled: false }));
    videoStats = null;
    videoElement.classList.add('hidden');
    if (current && socket?.readyState === WebSocket.OPEN) canvas.classList.remove('hidden');
    $('video-toggle').textContent =
      `${videoModeLabels[selectedVideoMode()] || 'GPU 视频'} · ${videoTargetFps} FPS`;
    $('video-toggle').setAttribute('aria-pressed', 'false');
    if (socket?.readyState === WebSocket.OPEN)
      $('transport').textContent = `${location.protocol === 'https:' ? 'WSS' : 'WS'} · 已连接`;
    $('video-status').textContent = message || '当前为兼容画面';
    $('video-diagnostics').classList.add('hidden');
    audioToggle.classList.add('hidden');
    audioToggle.setAttribute('aria-pressed', 'false');
    audioForwardOption.classList.add('hidden');
    paintMeter.reset(performance.now());
    if (message) notice(message);
  },
  onAudioState(state) {
    audioForwardOption.classList.toggle('hidden', !videoClient.active || state.available === false);
    if (!videoClient.active && !state.blocked) {
      audioToggle.classList.add('hidden');
      return;
    }
    if (state.available === false) {
      audioToggle.classList.add('hidden');
      return;
    }
    audioToggle.classList.remove('hidden');
    audioToggle.textContent = state.enabled ? '关闭声音' : state.blocked ? '点击开启声音' : '开启声音';
    audioToggle.disabled = false;
    audioToggle.setAttribute('aria-pressed', String(Boolean(state.enabled)));
    if (state.enabled)
      $('video-status').textContent = $('video-status').textContent.replace(' · 点击开启声音', '');
    else if (state.blocked && !$('video-status').textContent.includes('点击开启声音'))
      $('video-status').textContent += ' · 点击开启声音';
  },
  onFrame(now) {
    if (!document.hidden) {
      paintMeter.mark(now);
      frameDirty = true;
    }
  },
  onStats(stats) {
    videoStats = stats;
    showFramePanel();
  },
  onTransport({ transport, width, height }) {
    $('transport').textContent = transport;
    $('video-status').textContent =
      `${videoModeLabels[videoClient.mode]} · ${transport} · ${width} × ${height}`;
  },
});
audioToggle.onclick = () => {
  void videoClient.toggleAudio().then(() => audioPreference(videoClient.audioEnabled ? 'on' : 'off'));
};
audioForwardToggle.onchange = () => {
  audioForwardPreference(audioForwardToggle.checked ? 'on' : 'off');
  if (videoClient.active && !videoPending) void restartVideo();
};
function videoPreference(mode) {
  const key = `desktop.video-mode.${current?.nodeId}`;
  try {
    if (mode) sessionStorage.setItem(key, mode);
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
function audioPreference(mode) {
  const key = `desktop.audio-mode.${current?.nodeId}`;
  try {
    if (mode) sessionStorage.setItem(key, mode);
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
function videoModePreference(mode) {
  const key = `desktop.video-quality.${current?.nodeId}`;
  try {
    if (mode && Object.hasOwn(videoModeLabels, mode)) sessionStorage.setItem(key, mode);
    return Object.hasOwn(videoModeLabels, sessionStorage.getItem(key))
      ? sessionStorage.getItem(key)
      : 'low-latency';
  } catch {
    return 'low-latency';
  }
}
function selectedVideoMode() {
  const mode = videoModeSelect?.value;
  return Object.hasOwn(videoModeLabels, mode) ? mode : videoModePreference();
}
function audioForwardPreference(mode = selectedVideoMode()) {
  const key = `desktop.audio-forward.${current?.nodeId}`;
  try {
    if (mode === 'on' || mode === 'off') sessionStorage.setItem(key, mode);
    const saved = sessionStorage.getItem(key);
    return saved === 'on' || saved === 'off' ? saved : mode === 'high-quality' ? 'on' : 'off';
  } catch {
    return mode === 'high-quality' ? 'on' : 'off';
  }
}
async function restartVideo() {
  if (!videoClient.active || videoPending) return;
  await switchVideo(false);
  if (current && videoAvailable) await switchVideo(true);
}
async function switchVideo(enabled) {
  if (!current || !videoAvailable || videoPending) return;
  const epoch = connectionEpoch;
  videoPending = true;
  $('video-toggle').disabled = true;
  videoModeSelect.disabled = true;
  try {
    if (!enabled) await videoClient.stop();
    else {
      $('video-toggle').textContent = '正在连接视频…';
      videoClient.mode = selectedVideoMode();
      videoClient.audioForwardEnabled = audioForwardPreference(videoClient.mode) !== 'off';
      videoClient.audioEnabled = audioPreference() !== 'off';
      await videoClient.start(current.id, videoClient.mode);
      if (epoch === connectionEpoch) notice();
    }
  } catch (error) {
    if (epoch === connectionEpoch) {
      $('video-status').textContent = `当前为兼容画面 · ${error.message}`;
      notice(error.message);
    }
  } finally {
    if (epoch === connectionEpoch) {
      videoPending = false;
      $('video-toggle').disabled = !videoAvailable;
      videoModeSelect.disabled = false;
    }
  }
}
videoModeSelect.onchange = () => {
  const mode = selectedVideoMode();
  videoModePreference(mode);
  audioForwardToggle.checked = audioForwardPreference(mode) !== 'off';
  $('video-toggle').textContent = `${videoModeLabels[mode]} · ${videoTargetFps} FPS`;
  if (videoClient.active && !videoPending) void restartVideo();
};
$('video-toggle').onclick = () => {
  if (videoPending) return;
  const enabled = !videoClient.active;
  videoPreference(enabled ? 'auto' : 'compat');
  void switchVideo(enabled);
};
function showLogin() {
  void exitDesktopFullscreen();
  document.body.classList.remove('authenticated');
  $('login').classList.remove('hidden');
  $('workspace').classList.add('hidden');
  $('logout').classList.add('hidden');
  me = null;
  disconnect();
  aiPanel.reset();
}
function disconnect() {
  aiPanel.disconnect();
  void videoClient.stop();
  videoAvailable = false;
  videoPending = false;
  videoModeSelect.disabled = false;
  $('video-toggle').classList.add('hidden');
  videoModeOption.classList.add('hidden');
  imageDecoder?.pause();
  imageDecoder = null;
  gamepadClient.reset();
  sharing.reset();
  connectionEpoch++;
  clearTimeout(reconnectTimer);
  intentionalClose = true;
  if (socket) {
    socket.onclose = null;
    socket.close();
    socket = null;
  }
  probe = null;
  resetProbeMeter();
  stopFrameMeter();
  $('transport').textContent = '未连接';
  staleMetrics();
  aiPanel.update();
}
function retryConnection(state, attempt = 0, epoch = connectionEpoch) {
  if (!me || intentionalClose || epoch !== connectionEpoch || current?.id !== state.id) return;
  $('transport').textContent = `连接中断 · 正在重连（${attempt + 1}）`;
  reconnectTimer = setTimeout(
    async () => {
      let restored;
      try {
        try {
          restored = await api(`/sessions/${state.id}`, { signal: AbortSignal.timeout(10_000) });
        } catch (error) {
          if (error.status !== 404) throw error;
        }
        if (!me || intentionalClose || epoch !== connectionEpoch) return;
        if (!restored || restored.state === 'disconnected')
          restored = await post('/sessions', { nodeId: state.nodeId });
        if (!me || intentionalClose || epoch !== connectionEpoch) return;
        notice();
        attach(restored);
      } catch (error) {
        if (!me || intentionalClose || epoch !== connectionEpoch) return;
        notice(`连接暂时不可用，将继续重试：${error.message}`);
        retryConnection(state, attempt + 1, epoch);
      }
    },
    Math.min(1000 * 2 ** Math.min(attempt, 4), 10_000)
  );
}
function showState(state) {
  current = state;
  const human = state.owner === 'human';
  $('owner-label').textContent = human ? '人工控制' : '模型控制';
  $('owner-help').textContent = human
    ? state.holder === me.id
      ? '你已持有控制权，点击画面开始操作。'
      : '点击「我来接管」后，即可操作桌面。'
    : '你正在观看。可随时接管并中断模型操作。';
  $('owner-dot').className = `dot ${human ? 'active' : 'model'}`;
  $('state').textContent =
    { connected: '已连接', connecting: '连接中', disconnected: '已断开' }[state.state] || state.state;
  $('resolution').textContent = state.width ? `${state.width} × ${state.height}` : '等待画面';
  $('updated').textContent = state.updatedAt ? new Date(state.updatedAt).toLocaleTimeString() : '—';
  $('take').disabled = state.state !== 'connected';
  $('handoff').disabled = state.state !== 'connected' || !human;
  $('end').disabled = false;
  $('connection-dot').className = `dot ${state.state === 'connected' ? 'active' : ''}`;
  $('view-mode').textContent = human ? '人工操作' : '模型操作 · 观看中';
  $('desktop-name').textContent = devices.find((d) => d.id === state.nodeId)?.name || '远程桌面';
  $('history').replaceChildren(
    ...state.history
      .slice(-8)
      .reverse()
      .map((event) => {
        const li = document.createElement('li'),
          label = document.createElement('span'),
          time = document.createElement('time');
        label.textContent = `${event.actor === 'model' ? '模型' : '人'} · ${labels[event.action] || event.action}${event.result === 'control_changed' ? '（已中断）' : ''}`;
        time.textContent = new Date(event.at).toLocaleTimeString();
        li.append(label, time);
        return li;
      })
  );
  if (state.message) notice(state.message);
  updateInput();
  aiPanel.update();
  showFramePanel();
}
function updateInput() {
  const active = controlling();
  canvas.classList.toggle('controlling', Boolean(active));
  videoElement.classList.toggle('controlling', Boolean(active));
  $('send-text').disabled = !active;
  $('cad').disabled = !active;
  gamepadClient.update();
  sharing.update();
  $('input-hint').textContent = active
    ? '点击画面后，可使用鼠标与键盘。中文可通过下方发送文字。'
    : '当前仅观看，接管后可操作桌面。';
}
function input(action) {
  if (!controlling()) return;
  if (socket.bufferedAmount > 65536) {
    notice('网络拥堵，请稍后操作。');
    return;
  }
  socket.send(JSON.stringify({ type: 'action', id: ++requestId, generation: current.generation, action }));
}
function attach(state) {
  disconnect();
  intentionalClose = false;
  current = state;
  localStorage.setItem('desktopId', state.id);
  showState(state);
  const ws = (socket = new WebSocket(
    `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/api/sessions/${state.id}/stream`
  ));
  let latestOnlySupported = false;
  const decoder = (imageDecoder = new LatestImageQueue({
    resync() {
      if (socket !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (!latestOnlySupported) {
        ws.close(4000, 'Refresh desktop backlog');
        return;
      }
      $('video-status').textContent = '当前为兼容画面 · 已跳过积压，正在获取最新画面';
      ws.send(JSON.stringify({ type: 'frame-resync' }));
    },
    async apply(blob, valid) {
      const bytes = await blob.arrayBuffer();
      if (socket !== ws || !valid()) return;
      const view = new DataView(bytes),
        command = view.getUint16(0);
      if (command === 7) {
        const width = view.getUint16(4),
          height = view.getUint16(6);
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
        }
        return;
      }
      if (command === 4) {
        const [sx, sy, dx, dy, width, height] = Array.from({ length: 6 }, (_, i) =>
          view.getUint16(4 + i * 2)
        );
        ctx.putImageData(ctx.getImageData(sx, sy, width, height), dx, dy);
        frameDirty = true;
        return;
      }
      const tile = command === 3;
      const image = await createImageBitmap(tile ? new Blob([bytes.slice(8)]) : blob);
      try {
        if (socket !== ws || !valid()) return;
        if (!tile && (canvas.width !== image.width || canvas.height !== image.height)) {
          canvas.width = image.width;
          canvas.height = image.height;
        }
        ctx.drawImage(image, tile ? view.getUint16(4) : 0, tile ? view.getUint16(6) : 0);
        frameDirty = true;
        $('placeholder').classList.add('hidden');
        canvas.classList.toggle('hidden', videoClient.active);
      } finally {
        image.close();
      }
    },
  }));
  ws.binaryType = 'blob';
  ws.onopen = () => {
    $('transport').textContent = `${location.protocol === 'https:' ? 'WSS' : 'WS'} · 已连接`;
    updateInput();
    connectionEvent('ws_open');
    void reportConnectionEvents();
    ws.send(JSON.stringify({ type: 'viewer-options', latestOnly: true }));
    aiPanel.update();
    startFrameMeter();
    api(`/sessions/${state.id}/video`)
      .then((status) => {
        if (socket !== ws) return;
        videoTargetFps = status.fps || 60;
        videoAvailable =
          status.available &&
          Boolean(status.backend === 'native' ? window.VideoDecoder : window.RTCPeerConnection) &&
          window.isSecureContext;
        $('video-toggle').classList.toggle('hidden', !status.available);
        videoModeOption.classList.toggle('hidden', !videoAvailable);
        videoModeSelect.value = videoModePreference();
        audioForwardOption.classList.toggle('hidden', !videoAvailable);
        audioForwardToggle.checked = audioForwardPreference(videoModeSelect.value) !== 'off';
        $('video-toggle').disabled = !videoAvailable;
        $('video-toggle').title = videoAvailable
          ? 'H.264 视频，键鼠使用当前控制通道'
          : '视频需要通过 HTTPS 打开网页';
        $('video-toggle').textContent =
          `${videoModeLabels[selectedVideoMode()] || 'GPU 视频'} · ${videoTargetFps} FPS`;
        if (status.available && !videoAvailable) {
          $('video-status').textContent =
            '当前为兼容画面 · 视频需要浏览器支持相应解码能力，并使用已信任证书的 HTTPS 入口';
        } else if (videoAvailable && videoPreference() !== 'compat') {
          void switchVideo(true);
        }
      })
      .catch(() => {});
  };
  ws.onmessage = (event) => {
    if (socket !== ws || !me) return;
    if (event.data instanceof Blob) {
      decoder.push(event.data);
    } else {
      const data = JSON.parse(event.data);
      if (data.type === 'viewer-options') latestOnlySupported = data.latestOnly === true;
      if (data.type === 'frame-reset') {
        decoder.reset();
        if (!videoClient.active) $('video-status').textContent = '当前为兼容画面 · 低延迟优先';
      }
      if (data.type === 'desktop-size') {
        if (canvas.width !== data.width || canvas.height !== data.height) {
          canvas.width = data.width;
          canvas.height = data.height;
        }
      }
      if (data.type === 'metrics') {
        showMetrics(data.metrics, true);
        showProbe(data.frameProbe);
      }
      if (data.type === 'frame-probe') showProbe(data.probe);
      if (data.type === 'gamepad') gamepadClient.setRemote(data.gamepad);
      if (data.type === 'gamepad-rumble') gamepadClient.rumble(data);
      if (data.type === 'gamepad-trace-clock')
        gamepadClient.traceEvent('clock', {
          sent: data.browserMono,
          serverWall: data.serverWall,
          receivedWall: Date.now(),
        });
      if (data.type === 'state') showState(data.session);
      if (data.type === 'model') aiPanel.showEvent(data.event);
      if (data.type === 'frame' && data.updatedAt)
        $('updated').textContent = new Date(data.updatedAt).toLocaleTimeString();
      if (data.type === 'error' && data.error !== 'control_changed') {
        if (/^(gamepad_|invalid_gamepad)/.test(data.error || '')) gamepadClient.error();
        notice(data.message);
      }
      if (data.error === 'control_changed')
        api(`/sessions/${state.id}`)
          .then(showState)
          .catch((error) => notice(error.message));
    }
  };
  ws.onerror = () => notice('观看连接异常，请检查网络和设备状态。');
  ws.onclose = (event) => {
    if (socket !== ws) return;
    connectionEvent('ws_close', { code: event.code });
    void reportConnectionEvents();
    $('transport').textContent = '连接已断开';
    updateInput();
    aiPanel.update();
    staleMetrics('连接中断');
    stopFrameMeter();
    void videoClient.stop();
    if (event.code === 1000 && event.reason === 'Desktop session closed') {
      notice('桌面会话已结束。');
      return;
    }
    if (!intentionalClose && current?.id === state.id) retryConnection(state);
  };
}
let gatewaySettings = null;
let localDesktopOnline = false;
let gatewaySaving = false;
function showGatewaySettings() {
  const local = $('local-desktop-enable');
  const downloads = $('agent-downloads-enable');
  if (!gatewaySaving) {
    local.checked = gatewaySettings?.localDesktop === 'auto';
    downloads.checked = gatewaySettings?.agentDownloads === true;
  }
  local.disabled = gatewaySaving || !gatewaySettings?.localDesktopConfigured;
  downloads.disabled = gatewaySaving || !gatewaySettings;
  $('mark-local-desktop').disabled =
    gatewaySaving ||
    !gatewaySettings ||
    !$('device').value ||
    (gatewaySettings.localDesktopConfigured && gatewaySettings.localDesktop === 'off');
  $('windows-download').classList.toggle('hidden', gatewaySettings?.agentDownloads !== true);
  $('gateway-config-status').textContent = !gatewaySettings
    ? '设置暂不可用'
    : !gatewaySettings.localDesktopConfigured
      ? '未登记网关本机桌面，不会连接'
      : gatewaySettings.localDesktop === 'off'
        ? '网关本机桌面已停用'
        : localDesktopOnline
          ? '网关本机桌面在线，等待手动连接'
          : '网关本机桌面未上线';
}
async function saveGatewaySettings(patch) {
  if (gatewaySaving) return;
  gatewaySaving = true;
  showGatewaySettings();
  try {
    gatewaySettings = await api('/gateway/settings', { method: 'PUT', body: JSON.stringify(patch) });
    await refreshDevices();
  } catch (error) {
    notice(error.message);
  } finally {
    gatewaySaving = false;
    showGatewaySettings();
  }
}
$('local-desktop-enable').onchange = (event) =>
  saveGatewaySettings({ localDesktop: event.target.checked ? 'auto' : 'off' });
$('agent-downloads-enable').onchange = (event) =>
  saveGatewaySettings({ agentDownloads: event.target.checked });
$('mark-local-desktop').onclick = () => {
  const selected = devices.find((device) => device.id === $('device').value);
  if (!selected) return;
  if (window.confirm('确认「' + selected.name + '」是网关所在宿主机上已获授权的桌面？此操作不会开始采集。'))
    return saveGatewaySettings({ localDesktopNodeId: selected.id });
};
$('device').addEventListener('change', showGatewaySettings);
async function refreshDevices() {
  const result = await api('/devices');
  devices = result.devices;
  localDesktopOnline = result.localDesktopOnline === true;
  const onlineCount = devices.filter((device) => device.online).length;
  $('device-count').textContent = devices.length
    ? `${onlineCount} 台在线 · 共 ${devices.length} 台设备`
    : '尚未添加设备';
  const selected = $('device').value;
  $('device').replaceChildren();
  if (!devices.length) {
    const option = document.createElement('option');
    option.textContent = '尚未添加设备';
    option.value = '';
    $('device').append(option);
  }
  for (const device of devices) {
    const option = document.createElement('option');
    option.value = device.id;
    option.textContent = `${device.online ? '●' : '○'} ${device.name}${device.online ? '' : '（离线）'}`;
    option.disabled = !device.online;
    $('device').append(option);
  }
  if (devices.some((d) => d.id === selected && d.online)) $('device').value = selected;
  else $('device').value = devices.find((d) => d.online)?.id || '';
  $('connect').disabled = !$('device').value;
  showGatewaySettings();
}
async function enter() {
  me = await api('/me');
  gatewaySettings = null;
  showGatewaySettings();
  void api('/gateway/settings')
    .then((value) => {
      gatewaySettings = value;
      showGatewaySettings();
    })
    .catch(() => showGatewaySettings());
  document.body.classList.add('authenticated');
  $('login').classList.add('hidden');
  $('workspace').classList.remove('hidden');
  $('logout').classList.remove('hidden');
  $('mesh-link').href = '/management/';
  if (me.httpsPort) {
    const url = new URL(location.href);
    url.protocol = 'https:';
    url.port = me.httpsPort;
    $('https-workspace').href = url.href;
    $('https-workspace').classList.toggle('hidden', location.protocol === 'https:');
  }
  void aiPanel.refreshConfiguration();
  void refreshMetrics();
  await refreshDevices();
  const { sessions } = await api('/sessions');
  const existing = sessions.find((s) => s.id === localStorage.getItem('desktopId')) || sessions[0];
  if (existing) attach(existing);
}
$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  notice();
  try {
    await post('/login', { token: $('token').value });
    $('token').value = '';
    await enter();
  } catch (error) {
    notice(error.message);
  }
});
$('logout').onclick = async () => {
  try {
    await post('/logout', {});
    showLogin();
  } catch (error) {
    notice(error.message);
  }
};
$('refresh').onclick = () => refreshDevices().catch((error) => notice(error.message));
$('connect').onclick = async () => {
  if (!$('device').value) return;
  $('connect').disabled = true;
  $('connect').textContent = '正在连接…';
  notice();
  try {
    attach(await post('/sessions', { nodeId: $('device').value }));
  } catch (error) {
    notice(error.message);
  } finally {
    $('connect').disabled = false;
    $('connect').textContent = '连接桌面 →';
  }
};
async function transfer(owner) {
  if (!current || controlPending) return;
  controlPending = true;
  updateInput();
  try {
    showState(await post(`/sessions/${current.id}/control`, { owner, generation: current.generation }));
    notice();
  } catch (error) {
    notice(error.message);
    if (current)
      api(`/sessions/${current.id}`)
        .then(showState)
        .catch(() => {});
  } finally {
    controlPending = false;
    updateInput();
  }
}
$('take').onclick = () => transfer('human');
$('handoff').onclick = () => transfer('model');
$('frame-test').onclick = async () => {
  if (!current || probePending) return;
  const epoch = connectionEpoch,
    id = current.id;
  probePending = true;
  showFramePanel();
  try {
    const status = await api(`/sessions/${id}/frame-probe`, { method: probeRunning() ? 'DELETE' : 'POST' });
    if (epoch === connectionEpoch) {
      showProbe(status);
      notice();
    }
  } catch (error) {
    if (epoch === connectionEpoch) notice(error.message);
  } finally {
    probePending = false;
    showFramePanel();
  }
};
$('end').onclick = async () => {
  if (!current) return;
  try {
    await api(`/sessions/${current.id}`, { method: 'DELETE' });
    disconnect();
    current = null;
    await exitDesktopFullscreen();
    canvas.classList.add('hidden');
    $('placeholder').classList.remove('hidden');
    $('owner-label').textContent = '等待连接';
    $('view-mode').textContent = '等待连接';
    for (const id of ['take', 'handoff', 'end', 'cad', 'send-text']) $(id).disabled = true;
    aiPanel.clearRun();
    $('state').textContent = '—';
    $('connection-dot').className = 'dot';
    notice();
  } catch (error) {
    notice(error.message);
  }
};
$('cad').onclick = () => input({ type: 'ctrl_alt_delete' });
$('text-form').onsubmit = (event) => {
  event.preventDefault();
  input({ type: 'type', text: $('remote-text').value });
  $('remote-text').value = '';
};
function point(event) {
  const surface = event.currentTarget;
  const rect = surface.getBoundingClientRect();
  const targetWidth = Math.max(1, canvas.width),
    targetHeight = Math.max(1, canvas.height);
  let left = rect.left,
    top = rect.top,
    width = rect.width,
    height = rect.height;
  let sourceWidth = targetWidth,
    sourceHeight = targetHeight;
  if (surface === videoElement) {
    sourceWidth = videoElement.videoWidth || targetWidth;
    sourceHeight = videoElement.videoHeight || targetHeight;
    // 视频与桌面宽高比不同时会出现黑边。先按 object-fit: contain 计算有效显示区域，再将指针坐标映射到源画面。
    const scale = Math.min(rect.width / sourceWidth, rect.height / sourceHeight);
    width = sourceWidth * scale;
    height = sourceHeight * scale;
    left += (rect.width - width) / 2;
    top += (rect.height - height) / 2;
  }
  const sourceX = ((event.clientX - left) * sourceWidth) / Math.max(1, width);
  const sourceY = ((event.clientY - top) * sourceHeight) / Math.max(1, height);
  return {
    x: Math.max(0, Math.min(targetWidth - 1, Math.floor((sourceX * targetWidth) / sourceWidth))),
    y: Math.max(0, Math.min(targetHeight - 1, Math.floor((sourceY * targetHeight) / sourceHeight))),
  };
}
const mouseButton = (event) => ['left', 'middle', 'right'][event.button];
for (const surface of [canvas, videoElement]) {
  surface.oncontextmenu = (event) => event.preventDefault();
  surface.onpointerdown = (event) => {
    if (!controlling() || !mouseButton(event)) return;
    event.preventDefault();
    surface.focus();
    surface.setPointerCapture(event.pointerId);
    input({ type: 'mouse_down', ...point(event), button: mouseButton(event) });
  };
  surface.onpointerup = (event) => {
    if (!mouseButton(event)) return;
    event.preventDefault();
    input({ type: 'mouse_up', ...point(event), button: mouseButton(event) });
    if (surface.hasPointerCapture(event.pointerId)) surface.releasePointerCapture(event.pointerId);
  };
  surface.onpointercancel = () => input({ type: 'release' });
  let movedAt = 0;
  surface.onpointermove = (event) => {
    if (performance.now() - movedAt < 16) return;
    movedAt = performance.now();
    input({ type: 'move', ...point(event) });
  };
  surface.addEventListener(
    'wheel',
    (event) => {
      if (!controlling()) return;
      event.preventDefault();
      input({ type: 'scroll', ...point(event), deltaY: Math.sign(event.deltaY) * 120 });
    },
    { passive: false }
  );
  const extended = (event) =>
    [33, 34, 35, 36, 37, 38, 39, 40, 45, 46, 91, 92].includes(event.keyCode) ||
    event.code === 'ControlRight' ||
    event.code === 'AltRight';
  for (const [eventName, type] of [
    ['keydown', 'key_down'],
    ['keyup', 'key_up'],
  ])
    surface.addEventListener(eventName, (event) => {
      if (!controlling() || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      if (event.keyCode === 86 && (event.ctrlKey || event.metaKey) && $('clipboard-sync').checked) {
        if (eventName === 'keydown' && !event.repeat) sharing.paste();
        return;
      }
      input({ type, keyCode: event.keyCode, extended: extended(event) });
    });
  surface.onblur = () => input({ type: 'release' });
}
window.addEventListener('blur', () => input({ type: 'release' }));
window.addEventListener('offline', () => {
  connectionEvent('offline');
  notice('浏览器当前处于离线状态，网络恢复后将尝试重连桌面。');
});
window.addEventListener('online', () => {
  connectionEvent('online');
  void reportConnectionEvents();
});
document.addEventListener('visibilitychange', () => {
  if (probeRunning()) {
    probeInterrupted = true;
    resetProbeMeter();
  }
  if (document.hidden) stopFrameMeter();
  else startFrameMeter();
});
setInterval(() => {
  void refreshMetrics();
}, 2000);
enter().catch((error) => {
  if (error.status !== 401) notice(error.message);
});
