import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { timingSafeEqual, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { MeshControl, MeshDesktop } from './mesh.mjs';
import { DesktopSession } from './session.mjs';
import { HttpError } from './errors.mjs';
import { body, json, withRequestSignal } from './http.mjs';
import { handleVideoRequest, handleSharingRequest } from './desktop-routes.mjs';
import { createViewerInputHandler } from './viewer-input.mjs';
import { Logins } from './logins.mjs';
import { log } from './logging.mjs';
import { ResourceSampler, TrafficMeter } from './metrics.mjs';
import { FrameProbe } from './frame-probe.mjs';
import { GamepadBridge } from './gamepad.mjs';
import { DesktopSharing } from './desktop-sharing.mjs';
import { VideoBridge } from './video-bridge.mjs';
import { NativeVideoBridge } from './native-video.mjs';
import { ManagementProxy, managementPath } from './management-proxy.mjs';
import { OpenAIComputerAgent } from './ai-agent.mjs';
import { ModelCheckpoints } from './model-checkpoints.mjs';
import { GatewaySettings } from './gateway-settings.mjs';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const publicFiles = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  ...Object.fromEntries(
    [
      'app',
      'ai-panel',
      'model-state',
      'video',
      'native-video',
      'rtc-media',
      'media-timing',
      'gamepad',
      'sharing',
      'frame-meter',
    ].map((name) => ['/' + name + '.js', [name + '.js', 'text/javascript; charset=utf-8']])
  ),
};
const equal = (a, b) =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function createGateway(config, dependencies = {}) {
  const mesh = dependencies.mesh || new MeshControl(config);
  const makeDesktop = dependencies.makeDesktop || ((id) => new MeshDesktop(mesh, id, config));
  const frameProbe = dependencies.frameProbe || new FrameProbe(config, mesh);
  const gamepad = dependencies.gamepad || new GamepadBridge(config, mesh);
  const sharing = dependencies.sharing || new DesktopSharing(config, mesh);
  const video =
    dependencies.video ||
    (config.videoBackend === 'legacy' ? new VideoBridge(config) : new NativeVideoBridge(config, mesh));
  const management = new ManagementProxy(config);
  const settings = new GatewaySettings(config.gatewaySettingsFile);
  const localNodeId = () => settings.current.localDesktopNodeId || config.localDesktopNodeId;
  const isLocal = (nodeId) => Boolean(localNodeId()) && nodeId === localNodeId();
  const isLocalDisabled = (nodeId) => isLocal(nodeId) && settings.current.localDesktop === 'off';
  const requireLocalAvailable = (nodeId) => {
    if (isLocalDisabled(nodeId)) throw new HttpError(403, 'local_desktop_disabled', '网关本机桌面已停用');
  };
  const sessions = new Map(),
    streams = new Map(),
    creating = new Map(),
    attempts = new Map();
  const aiAgent =
    dependencies.aiAgent ||
    new OpenAIComputerAgent({
      configFile: config.modelConfigFile,
      checkpoints: config.modelConfigFile
        ? new ModelCheckpoints(config.modelConfigFile, config.appToken)
        : null,
      captureScreenshot: (session, signal, refresh) => screenshot(session, 'jpeg', signal, refresh),
      sendAction: controlAction,
    });
  const cookies = new Logins(config.appToken, config.loginSessionFile);
  const startedAt = Date.now();
  let forwardedBytes = 0,
    forwardedFrames = 0;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 65536 });
  const resourceSampler = new ResourceSampler(),
    traffic = new TrafficMeter();
  let resourceSnapshot = resourceSampler.sample();
  let trafficSnapshot = traffic.sample('all-viewer-websocket-payload');
  function metricsStatus(network = trafficSnapshot) {
    return {
      ...resourceSnapshot,
      uptimeSeconds: (Date.now() - startedAt) / 1000,
      sessions: sessions.size,
      viewers: wss.clients.size,
      forwardedBytes,
      forwardedFrames,
      network,
    };
  }

  function sameOrigin(req) {
    if (!req.headers.origin) return true; // 非浏览器 API 客户端使用 Bearer 令牌鉴权。
    try {
      return new URL(req.headers.origin).host === req.headers.host;
    } catch {
      return false;
    }
  }
  function authenticate(req) {
    const bearer = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (equal(bearer, config.appToken)) return { role: 'human', id: 'api-human' };
    if (equal(bearer, config.modelToken)) return { role: 'model', id: 'model' };
    const token = req.headers.cookie
      ?.split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith('desktop_session='))
      ?.slice(16);
    const session = cookies.get(token);
    if (session?.expires > Date.now() && sameOrigin(req))
      return { role: 'human', id: session.actorId, cookie: token };
    log('auth_rejected', {
      source: bearer ? 'bearer' : token ? 'cookie' : 'missing',
      reason: session ? 'expired' : 'unknown',
      remoteAddress: req.socket.remoteAddress,
    });
    throw new HttpError(401, 'unauthorized', 'Sign in or send an Authorization: Bearer token');
  }
  function human(actor) {
    if (actor.role !== 'human')
      throw new HttpError(403, 'human_required', 'Only the human operator can perform this operation');
  }
  function sessionFor(id) {
    const session = sessions.get(id);
    if (!session) throw new HttpError(404, 'session_not_found', 'Desktop session not found');
    return session;
  }
  function send(ws, value) {
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > 4 * 1024 * 1024) {
      ws.close(1013, 'Viewer too slow; reconnect');
      return false;
    }
    const payload = Buffer.isBuffer(value) ? value : JSON.stringify(value),
      bytes = Buffer.byteLength(payload);
    ws.send(payload);
    traffic.toBrowserBytes += bytes;
    ws.traffic.toBrowserBytes += bytes;
    return true;
  }
  const handleViewerInput = createViewerInputHandler({
    requireHuman: human,
    video,
    gamepad,
    send,
    resyncViewer,
    updateCapture,
    controlAction,
  });
  aiAgent.on('event', ({ sessionId, event }) => {
    for (const ws of streams.get(sessionId)?.clients || []) send(ws, { type: 'model', event });
  });
  function resyncViewer(ws, session, reason = 'client-lag') {
    if (ws.resyncPending || ws.readyState !== WebSocket.OPEN) return;
    ws.resyncPending = true;
    ws.streamReady = false;
    const queuedAt = Date.now();
    const run = async () => {
      ws.resyncTimer = null;
      if (ws.readyState !== WebSocket.OPEN) {
        ws.resyncPending = false;
        return;
      }
      if (ws.bufferedAmount > 128 * 1024) {
        if (Date.now() - queuedAt > 2000) {
          ws.close(1013, 'Desktop backlog; reconnect for latest image');
          return;
        }
        ws.resyncTimer = setTimeout(run, 20);
        return;
      }
      try {
        await session.desktop.frame.snapshot('jpeg', config.jpegQuality, (bytes) => {
          if (ws.readyState !== WebSocket.OPEN || (ws.videoStream && video.leases.has(ws.videoStream)))
            return;
          send(ws, { type: 'frame-reset', updatedAt: session.desktop.frame.updatedAt });
          if (bytes && send(ws, bytes)) {
            forwardedBytes += bytes.length;
            forwardedFrames++;
          }
          ws.jpegPaused = false;
          ws.streamReady = true;
          log('viewer_frame_resync', { session: session.id, reason });
        });
      } catch (error) {
        send(ws, {
          type: 'error',
          error: 'frame_resync_failed',
          message: '最新画面获取失败，请重新连接桌面。',
        });
      } finally {
        ws.resyncPending = false;
        ws.streamReady = true;
        ws.lastResyncAt = Date.now();
      }
    };
    // 合并重复请求，避免慢速观看端触发反复编码。
    ws.resyncTimer = setTimeout(run, Math.max(0, (ws.lastResyncAt || 0) + 200 - Date.now()));
  }
  function watch(session) {
    const clients = new Set();
    const group = { clients, lastRevision: -1 };
    streams.set(session.id, group);
    // 复用原生压缩图块，避免每次画面更新都重新编码整帧 JPEG。
    session.desktop.frame.on('command', (command) => {
      for (const ws of clients) {
        if (ws.videoStream && video.leases.has(ws.videoStream)) {
          ws.jpegPaused = true;
          if (command.readUInt16BE(0) === 7)
            send(ws, {
              type: 'desktop-size',
              width: command.readUInt16BE(4),
              height: command.readUInt16BE(6),
            });
          continue;
        }
        if (ws.jpegPaused || (ws.latestOnly && ws.bufferedAmount > 256 * 1024)) {
          resyncViewer(ws, session, 'send-backlog');
          continue;
        }
        if (!ws.streamReady) continue;
        if (send(ws, command)) {
          forwardedBytes += command.length;
          forwardedFrames++;
        }
      }
    });
    session.on('state', (status) => {
      aiAgent.sessionChanged(session);
      gamepad.sessionChanged(session);
      sharing.sessionChanged(session);
      if (status.state !== 'connected' || status.owner !== 'human') frameProbe.stop(session.id);
      else frameProbe.sessionChanged?.(session);
      for (const ws of clients) send(ws, { type: 'state', session: status });
    });
    session.on('closed', () => {
      aiAgent.sessionChanged(session);
      video.sessionClosed(session.id);
      gamepad.releaseSession(session.id);
      sharing.sessionChanged(session);
      frameProbe.stop(session.id);
      for (const ws of clients) ws.close(1000, 'Desktop session closed');
      streams.delete(session.id);
    });
  }
  function updateCapture(session) {
    const viewers = [...(streams.get(session.id)?.clients || [])].filter(
      (ws) => ws.readyState === WebSocket.OPEN
    );
    const jpegViewers = viewers.some((ws) => !ws.videoStream || !video.leases.has(ws.videoStream));
    const inputHeld = session.desktop.input.keys?.size || session.desktop.input.buttons?.size;
    const needed =
      viewers.length > 0 || session.captureRequests > 0 || session.inputRequests > 0 || Boolean(inputHeld);
    // 原生 Agent 通过同一个 KVM 中继传送采集数据和键盘输入。观看视频时以最低支持的 JPEG 帧率保留该输入中继。
    session.desktop.setCaptureFps?.(jpegViewers || session.captureRequests > 0 ? config.streamFps : 0.2);
    const ready = session.desktop.setCapturePaused?.(!needed);
    if (!viewers.length) frameProbe.stop(session.id);
    return ready;
  }
  async function controlAction(session, actor, generation, action) {
    session.check(actor, generation);
    session.inputRequests = (session.inputRequests || 0) + 1;
    try {
      await updateCapture(session);
      return await session.action(actor, generation, action);
    } finally {
      session.inputRequests--;
      updateCapture(session);
    }
  }
  async function screenshot(session, format, signal, refresh = false) {
    session.captureRequests = (session.captureRequests || 0) + 1;
    try {
      // 先注册监听再恢复采集，空闲时缓存的像素可能已过时数分钟。
      if (
        !refresh &&
        !session.captureRefresh &&
        (session.desktop.capturePaused || session.desktop.captureFps < config.streamFps) &&
        session.desktop.freshFrame
      ) {
        const pending = session.desktop.freshFrame().finally(() => {
          if (session.captureRefresh === pending) session.captureRefresh = null;
        });
        session.captureRefresh = pending;
      }
      const ready = updateCapture(session);
      let confirmed = true;
      if (refresh && session.desktop.freshFrame) {
        await ready;
        try {
          await session.desktop.freshFrame(signal, 2500);
        } catch (error) {
          if (error.code !== 'frame_timeout') throw error;
          confirmed = false;
        }
      }
      if (session.captureRefresh) {
        let onAbort;
        try {
          await Promise.race([
            session.captureRefresh,
            new Promise((resolve, reject) => {
              onAbort = () =>
                reject(new HttpError(499, 'request_cancelled', 'Screenshot request cancelled'));
              signal.addEventListener('abort', onAbort, { once: true });
              if (signal.aborted) onAbort();
            }),
          ]);
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      }
      let result;
      await session.desktop.frame.snapshot(format, config.jpegQuality, (bytes) => {
        result = {
          bytes,
          confirmed,
          revision: session.desktop.frame.revision,
          updatedAt: session.desktop.frame.updatedAt,
        };
      });
      return result;
    } finally {
      session.captureRequests--;
      updateCapture(session);
    }
  }
  const handler = async (req, res) => {
    const requestStarted = Date.now();
    let pathname = 'invalid';
    try {
      pathname = new URL(req.url, 'http://gateway.local').pathname.replace(/(\/files)\/.+$/, '$1/:name');
    } catch {
      /* 由处理函数拒绝 */
    }
    res.once('finish', () => {
      if (
        res.statusCode >= 400 ||
        pathname === '/' ||
        (req.method !== 'GET' && !pathname.endsWith('/actions'))
      ) {
        log('http_request', {
          method: req.method,
          path: pathname,
          status: res.statusCode,
          durationMs: Date.now() - requestStarted,
          remoteAddress: req.socket.remoteAddress,
        });
      }
    });
    res.once('close', () => {
      if (!res.writableFinished)
        log('http_aborted', {
          method: req.method,
          path: pathname,
          durationMs: Date.now() - requestStarted,
          remoteAddress: req.socket.remoteAddress,
        });
    });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    );
    try {
      if (!sameOrigin(req))
        throw new HttpError(403, 'origin_rejected', 'Cross-origin requests are not allowed');
      const url = new URL(req.url, 'http://gateway.local');
      const method = req.method;
      if (url.pathname === '/healthz' && method === 'GET') return json(res, 200, { ok: true });
      if (url.pathname === '/management' || url.pathname.startsWith(managementPath)) {
        let actor;
        try {
          actor = authenticate(req);
        } catch (error) {
          if (error.status === 401 && method === 'GET') {
            res.writeHead(302, { Location: '/' });
            res.end();
            return;
          }
          throw error;
        }
        human(actor);
        if (url.pathname === '/management') {
          res.writeHead(308, { Location: managementPath + url.search });
          res.end();
          return;
        }
        return await management.forward(req, res);
      }
      if (url.pathname === '/api/login' && method === 'POST') {
        const key = req.socket.remoteAddress;
        const entry = attempts.get(key) || { count: 0, until: Date.now() + 60_000 };
        if (entry.until < Date.now()) {
          entry.count = 0;
          entry.until = Date.now() + 60_000;
        }
        attempts.set(key, entry);
        if (++entry.count > 30)
          throw new HttpError(429, 'login_rate_limit', 'Too many login attempts; retry in a minute');
        const input = await body(req);
        if (!equal(input.token, config.appToken))
          throw new HttpError(401, 'unauthorized', 'Invalid human operator token');
        const token = randomBytes(32).toString('hex');
        const actorId = randomBytes(16).toString('hex');
        cookies.set(token, { actorId, expires: Date.now() + 12 * 3600_000 });
        log('login_created', {
          actor: actorId,
          expiresAt: new Date(Date.now() + 12 * 3600_000).toISOString(),
          remoteAddress: req.socket.remoteAddress,
        });
        res.setHeader(
          'Set-Cookie',
          `desktop_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${req.socket.encrypted ? '; Secure' : ''}`
        );
        return json(res, 200, { ok: true });
      }
      if (url.pathname.startsWith('/api/')) {
        const actor = authenticate(req);
        if (url.pathname === '/api/gateway/settings') {
          human(actor);
          if (method === 'GET') {
            return json(res, 200, {
              ...(await settings.read()),
              localDesktopConfigured: Boolean(localNodeId()),
            });
          }
          if (method === 'PUT') {
            if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || ''))
              throw new HttpError(415, 'json_required', 'Settings require application/json');
            const patch = await body(req, 1024);
            if (typeof patch.localDesktopNodeId === 'string') {
              await settings.read();
              if (!(await mesh.devices()).some((device) => device.id === patch.localDesktopNodeId))
                throw new HttpError(404, 'device_not_found', '请先在设备管理中登记这台设备');
            }
            const value = await settings.update(patch, {
              beforeWrite(next, current) {
                const previousId = current.localDesktopNodeId || config.localDesktopNodeId;
                const nextId = next.localDesktopNodeId || config.localDesktopNodeId;
                if (previousId && previousId !== nextId && current.localDesktop === 'off')
                  throw new HttpError(409, 'local_desktop_disabled', '停用期间不能更换网关本机设备');
              },
              afterWrite(applied) {
                if (applied.localDesktop !== 'off') return;
                for (const session of sessions.values()) {
                  if (!isLocal(session.desktop.nodeId)) continue;
                  sessions.delete(session.id);
                  session.close();
                }
              },
            });
            log('gateway_settings_changed', { actor: actor.id, keys: Object.keys(patch) });
            return json(res, 200, {
              ...value,
              localDesktopConfigured: Boolean(localNodeId()),
            });
          }
          throw new HttpError(405, 'method_not_allowed', 'Unsupported settings operation');
        }
        const downloads = {
          '/api/downloads/windows-x64.zip': ['shared-desktop-windows-x64.zip', 'application/zip'],
          '/api/downloads/windows-x64.exe': [
            'shared-desktop-windows-x64.exe',
            'application/vnd.microsoft.portable-executable',
          ],
          '/api/downloads/windows-x64.sha256': [
            'shared-desktop-windows-x64.sha256',
            'text/plain; charset=utf-8',
          ],
        };
        if (method === 'GET' && downloads[url.pathname]) {
          human(actor);
          if (!(await settings.read()).agentDownloads)
            throw new HttpError(403, 'agent_downloads_disabled', '请先由操作员在网关设置中开启被控端下载');
          const [filename, contentType] = downloads[url.pathname];
          let file;
          try {
            file = await fs.open(path.join(config.releaseDirectory || '.local/releases', filename), 'r');
          } catch (error) {
            if (error.code === 'ENOENT')
              throw new HttpError(
                404,
                'package_not_built',
                'Windows 服务包尚未生成，请按被控端分发说明准备测试包。'
              );
            throw error;
          }
          try {
            const stat = await file.stat();
            res.writeHead(200, {
              'Content-Type': contentType,
              'Content-Length': stat.size,
              'Content-Disposition': `attachment; filename="${filename}"`,
            });
            await pipeline(file.createReadStream(), res);
          } finally {
            await file.close();
          }
          return;
        }
        if (url.pathname === '/api/client-events' && method === 'POST') {
          human(actor);
          const { events } = await body(req);
          const types = new Set([
            'api_network_error',
            'api_http_error',
            'ws_open',
            'ws_close',
            'offline',
            'online',
          ]);
          const routes = new Set([
            '/me',
            '/login',
            '/logout',
            '/devices',
            '/metrics',
            '/sessions',
            '/sessions/:id',
            '/sessions/:id/control',
            '/sessions/:id/frame-probe',
            '/sessions/:id/video',
            '/sessions/:id/video/:stream',
          ]);
          if (
            !Array.isArray(events) ||
            !events.length ||
            events.length > 40 ||
            events.some(
              (event) =>
                !event ||
                !types.has(event.event) ||
                typeof event.online !== 'boolean' ||
                typeof event.clientAt !== 'string' ||
                event.clientAt.length > 30 ||
                !Number.isFinite(Date.parse(event.clientAt)) ||
                (event.route !== undefined && !routes.has(event.route)) ||
                (event.kind !== undefined && !['timeout', 'network', 'aborted'].includes(event.kind)) ||
                (event.status !== undefined &&
                  (!Number.isInteger(event.status) || event.status < 100 || event.status > 599)) ||
                (event.code !== undefined &&
                  (!Number.isInteger(event.code) || event.code < 1000 || event.code > 4999))
            )
          )
            throw new HttpError(
              400,
              'invalid_client_events',
              'Expected up to 40 connection diagnostic events'
            );
          for (const event of events)
            log('browser_connection', {
              actor: actor.id,
              remoteAddress: req.socket.remoteAddress,
              clientAt: event.clientAt,
              type: event.event,
              online: event.online,
              route: event.route,
              kind: event.kind,
              status: event.status,
              code: event.code,
            });
          return json(res, 200, { ok: true });
        }
        if (url.pathname === '/api/logout' && method === 'POST') {
          human(actor);
          cookies.delete(actor.cookie);
          log('login_revoked', { actor: actor.id });
          sharing.actorClosed(actor.id);
          video.actorClosed(actor.id);
          aiAgent.actorClosed(actor.id);
          management.actorClosed(actor.id);
          for (const session of sessions.values()) session.viewerDisconnected(actor.id);
          for (const ws of wss.clients) if (ws.actor.id === actor.id) ws.close(1000, 'Signed out');
          res.setHeader('Set-Cookie', 'desktop_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
          return json(res, 200, { ok: true });
        }
        if (url.pathname === '/api/model/config') {
          human(actor);
          if (method === 'GET') return json(res, 200, aiAgent.getConfig(actor.id));
          if (method === 'PUT') return json(res, 200, aiAgent.setConfig(actor.id, await body(req)));
          if (method === 'DELETE') return json(res, 200, aiAgent.clearConfig(actor.id));
          throw new HttpError(405, 'method_not_allowed', 'Unsupported model configuration operation');
        }
        if (url.pathname === '/api/me' && method === 'GET')
          return json(res, 200, {
            ...actor,
            cookie: undefined,
            meshUrl: managementPath,
            streamFps: config.streamFps,
            httpsPort: config.httpsPort || (config.tls ? config.port : null),
          });
        if (url.pathname === '/api/devices' && method === 'GET') {
          await settings.read();
          const all = await mesh.devices();
          return json(res, 200, {
            devices: all.filter((device) => !isLocalDisabled(device.id)),
            localDesktopOnline: all.some((device) => isLocal(device.id) && device.online),
          });
        }
        if (url.pathname === '/api/metrics' && method === 'GET') return json(res, 200, metricsStatus());
        if (url.pathname === '/api/sessions' && method === 'GET')
          return json(res, 200, { sessions: [...sessions.values()].map((s) => s.status()) });
        if (url.pathname === '/api/sessions' && method === 'POST') {
          const { nodeId } = await body(req);
          if (typeof nodeId !== 'string' || !/^node\/[^/]*\/[^/]+$/.test(nodeId))
            throw new HttpError(400, 'invalid_node', 'nodeId must be the full MeshCentral node ID');
          await settings.read();
          requireLocalAvailable(nodeId);
          let existing = [...sessions.values()].find((s) => s.desktop.nodeId === nodeId);
          if (existing?.desktop.state === 'disconnected' && !creating.has(nodeId)) {
            existing.close();
            sessions.delete(existing.id);
            existing = null;
          }
          if (existing) {
            if (creating.has(nodeId)) await creating.get(nodeId);
            requireLocalAvailable(nodeId);
            if (existing.closed) throw new HttpError(409, 'session_closed', 'Desktop session was closed');
            return json(res, 200, existing.status());
          }
          human(actor);
          if (creating.has(nodeId))
            throw new HttpError(409, 'desktop_connecting', '请等待上一条桌面连接结束');
          if (sessions.size >= config.maxSessions)
            throw new HttpError(409, 'session_limit', 'Close another desktop session first');
          const desktop = makeDesktop(nodeId);
          const session = new DesktopSession(desktop, actor);
          sessions.set(session.id, session);
          watch(session);
          const connecting = (async () => {
            try {
              const device = (await mesh.devices()).find((d) => d.id === nodeId);
              if (!device)
                throw new HttpError(404, 'device_not_found', 'Device not found or account lacks access');
              if (!device.online) throw new HttpError(409, 'device_offline', 'MeshAgent is offline');
              requireLocalAvailable(nodeId);
              if (session.closed) throw new HttpError(409, 'session_closed', 'Desktop session was closed');
              desktop.platform =
                device.agentId === 4 || /Windows/i.test(device.os || '') ? 'win32' : 'linux';
              await desktop.connect();
              updateCapture(session);
            } catch (error) {
              if (!session.closed) session.close();
              sessions.delete(session.id);
              throw error;
            } finally {
              creating.delete(nodeId);
            }
          })();
          creating.set(nodeId, connecting);
          await connecting;
          if (session.closed) throw new HttpError(409, 'session_closed', 'Desktop session was closed');
          return json(res, 201, session.status());
        }
        const videoMatch = url.pathname.match(
          /^\/api\/sessions\/([^/]+)\/video(?:\/([a-f0-9-]{36})(\/rtc)?)?$/
        );
        if (videoMatch) {
          human(actor);
          const session = sessionFor(videoMatch[1]),
            id = videoMatch[2];
          return await handleVideoRequest(req, res, {
            video,
            session,
            actor,
            id,
            rtc: Boolean(videoMatch[3]),
            updateCapture,
          });
        }
        const shareMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/(clipboard|files)(?:\/(.+))?$/);
        if (shareMatch) {
          human(actor);
          const session = sessionFor(shareMatch[1]),
            operation = shareMatch[2];
          return await handleSharingRequest(req, res, url, {
            sharing,
            session,
            actor,
            operation,
            encodedName: shareMatch[3],
          });
        }
        const match = url.pathname.match(
          /^\/api\/sessions\/([^/]+)(?:\/(control|actions|screenshot|frame-probe|model))?$/
        );
        if (match) {
          const session = sessionFor(match[1]);
          const operation = match[2];
          if (operation === 'model') {
            human(actor);
            if (method === 'GET') return json(res, 200, aiAgent.statusFor(session, actor));
            if (method === 'POST') {
              const result = aiAgent.start(session, actor, await body(req));
              updateCapture(session);
              return json(res, 202, result);
            }
            if (method === 'DELETE') {
              const result = aiAgent.stop(session, actor);
              updateCapture(session);
              return json(res, 200, result);
            }
          }
          if (operation === 'frame-probe') {
            if (method === 'GET') return json(res, 200, frameProbe.status(session));
            if (method === 'POST') {
              human(actor);
              return json(res, 200, await frameProbe.start(session));
            }
            if (method === 'DELETE') {
              human(actor);
              frameProbe.stop(session.id);
              return json(res, 200, frameProbe.status(session));
            }
          }
          if (!operation && method === 'GET') return json(res, 200, session.status());
          if (!operation && method === 'DELETE') {
            human(actor);
            session.close();
            sessions.delete(session.id);
            return json(res, 200, { ok: true });
          }
          if (operation === 'control' && method === 'POST') {
            const input = await body(req);
            const status = session.setOwner(input.owner, actor, input.generation);
            updateCapture(session);
            return json(res, 200, status);
          }
          if (operation === 'actions' && method === 'POST') {
            const input = await body(req);
            return json(res, 200, await controlAction(session, actor, input.generation, input.action));
          }
          if (operation === 'screenshot' && method === 'GET') {
            if (session.desktop.state !== 'connected')
              throw new HttpError(503, 'desktop_disconnected', 'The remote desktop is disconnected');
            const format = url.searchParams.get('format') || 'png';
            if (!['png', 'jpeg'].includes(format))
              throw new HttpError(400, 'invalid_format', 'format must be png or jpeg');
            return await withRequestSignal(req, res, async (signal) => {
              const image = await screenshot(session, format, signal);
              if (!image?.bytes)
                throw new HttpError(503, 'no_frame', 'Waiting for the first desktop image');
              res.writeHead(200, {
                'Content-Type': `image/${format}`,
                'X-Desktop-Revision': String(image.revision),
                'X-Control-Generation': String(session.generation),
                'X-Desktop-Updated-At': image.updatedAt,
              });
              return res.end(image.bytes);
            });
          }
        }
        throw new HttpError(404, 'not_found', 'API endpoint not found');
      }
      if (method !== 'GET' || !Object.hasOwn(publicFiles, url.pathname))
        throw new HttpError(404, 'not_found', 'Not found');
      const [name, type] = publicFiles[url.pathname];
      res.writeHead(200, { 'Content-Type': type });
      res.end(await fs.readFile(publicDir + name));
    } catch (error) {
      if (req.aborted && !error.status) error = new HttpError(499, 'request_cancelled', '请求已取消');
      log('http_error', {
        method: req.method,
        path: pathname,
        status: error.status || 502,
        error: error.code || 'upstream_error',
      });
      if (res.headersSent) res.destroy();
      else
        json(res, error.status || 502, { error: error.code || 'upstream_error', message: error.message });
    }
  };
  const server = config.tls ? https.createServer(config.tls, handler) : http.createServer(handler);
  server.requestTimeout = 30 * 60_000; // 有大小限制的流式文件上传可能比桌面 API 调用耗时更长。
  server.on('upgrade', (req, socket, head) => {
    try {
      if (!sameOrigin(req)) throw new HttpError(403, 'origin_rejected', 'Origin rejected');
      const url = new URL(req.url, 'http://gateway.local');
      const producer = url.pathname.match(/^\/api\/native-media\/([a-f0-9-]{36})$/);
      if (producer && video.producerUpgrade) {
        // 原生采集端使用单个租约专属的短期密钥，通过首条 WSS 消息鉴权。浏览器 Cookie 不授予采集端权限。
        video.producerUpgrade(req, socket, head, producer[1]);
        return;
      }
      const actor = authenticate(req);
      const nativeViewer = url.pathname.match(
        /^\/api\/sessions\/([^/]+)\/native-video\/([a-f0-9-]{36})\/stream$/
      );
      if (nativeViewer && video.viewerUpgrade) {
        human(actor);
        video.viewerUpgrade(req, socket, head, sessionFor(nativeViewer[1]), actor, nativeViewer[2], () =>
          authenticate(req)
        );
        return;
      }
      if (url.pathname.startsWith(managementPath)) {
        human(actor);
        management.upgrade(req, socket, head, actor.id);
        return;
      }
      const match = url.pathname.match(/^\/api\/sessions\/([^/]+)\/stream$/);
      if (!match) throw new HttpError(404, 'not_found', 'Stream not found');
      const session = sessionFor(match[1]);
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.actor = actor;
        ws.alive = true;
        ws.traffic = new TrafficMeter();
        ws.sessionId = session.id;
        log('viewer_opened', {
          session: session.id,
          actor: actor.id,
          remoteAddress: req.socket.remoteAddress,
        });
        const clients = streams.get(session.id).clients;
        clients.add(ws);
        updateCapture(session);
        ws.on('pong', () => {
          ws.alive = true;
        });
        send(ws, { type: 'state', session: session.status() });
        send(ws, { type: 'frame-probe', probe: frameProbe.status(session) });
        send(ws, { type: 'gamepad', gamepad: gamepad.status(session, ws) });
        send(ws, { type: 'model', event: { type: 'snapshot', status: aiAgent.statusFor(session, actor) } });
        session.desktop.frame
          .snapshot('jpeg', config.jpegQuality, (bytes) => {
            if (ws.videoStream && video.leases.has(ws.videoStream)) return;
            if (bytes) {
              send(ws, {
                type: 'frame',
                updatedAt: session.desktop.frame.updatedAt,
                revision: session.desktop.frame.revision,
              });
              if (send(ws, bytes)) {
                forwardedBytes += bytes.length;
                forwardedFrames++;
              }
            }
            ws.streamReady = true;
          })
          .catch(() => {});
        ws.on('message', async (raw, binary) => {
          traffic.fromBrowserBytes += raw.length;
          ws.traffic.fromBrowserBytes += raw.length;
          let input;
          try {
            // 长连接观看期间也须检查 Cookie 是否过期或已被撤销。
            authenticate(req);
            if (binary) throw new HttpError(400, 'invalid_message', 'Use JSON input messages');
            input = JSON.parse(raw.toString());
            await handleViewerInput(ws, session, input);
          } catch (error) {
            send(ws, {
              type: 'error',
              id: input?.id,
              error: error.code || 'invalid_message',
              message: error.message,
            });
          }
        });
        ws.on('error', (error) =>
          log('viewer_error', { session: session.id, error: error.code || error.name })
        );
        ws.on('close', (code, reason) => {
          clearTimeout(ws.resyncTimer);
          log('viewer_closed', {
            session: session.id,
            code,
            reason: reason.toString().slice(0, 160),
            bufferedBytes: ws.bufferedAmount,
          });
          clients.delete(ws);
          if (ws.videoStream && ![...clients].some((other) => other.videoStream === ws.videoStream)) {
            void video.stop(session, actor, ws.videoStream).catch(() => {});
          }
          gamepad.viewerClosed(ws);
          if (![...clients].some((other) => other.actor.id === actor.id)) {
            video.viewerClosed(session.id, actor.id);
            session.viewerDisconnected(actor.id);
            sharing.sessionChanged(session);
          }
          updateCapture(session);
        });
      });
    } catch (error) {
      log('viewer_rejected', {
        status: error.status || 400,
        error: error.code || 'invalid_request',
        remoteAddress: req.socket.remoteAddress,
      });
      socket.end(`HTTP/1.1 ${error.status || 400} Rejected\r\nConnection: close\r\n\r\n`);
    }
  });
  gamepad.on('state', ({ sessionId }) => {
    const session = sessions.get(sessionId);
    if (session)
      for (const ws of streams.get(sessionId)?.clients || [])
        send(ws, { type: 'gamepad', gamepad: gamepad.status(session, ws) });
  });
  gamepad.on('rumble', ({ sessionId, viewer, large, small, durationMs }) => {
    const session = sessions.get(sessionId);
    const clients = streams.get(sessionId)?.clients;
    // 虚拟手柄仅属于当前控制它的观看端。振动只发给该观看端，其离开后忽略迟到的回调。
    if (!session || !clients?.has(viewer)) return;
    send(viewer, { type: 'gamepad-rumble', large, small, durationMs });
  });
  video.on?.('leaseRemoved', ({ sessionId }) => {
    const session = sessions.get(sessionId);
    if (session && !session.closed) updateCapture(session);
  });
  const httpsServer = config.httpsTls
    ? https.createServer(config.httpsTls, (req, res) => server.emit('request', req, res))
    : null;
  if (httpsServer) httpsServer.requestTimeout = server.requestTimeout;
  httpsServer?.on('upgrade', (...args) => server.emit('upgrade', ...args));
  const broadcast = setInterval(() => {
    for (const [id, group] of streams) {
      const session = sessions.get(id);
      if (!session || !group.clients.size || group.lastRevision === session.desktop.frame.revision)
        continue;
      for (const ws of group.clients)
        send(ws, {
          type: 'frame',
          updatedAt: session.desktop.frame.updatedAt,
          revision: session.desktop.frame.revision,
        });
      group.lastRevision = session.desktop.frame.revision;
    }
  }, 1000 / config.streamFps);
  broadcast.unref();
  const resourceUpdates = setInterval(() => {
    resourceSnapshot = resourceSampler.sample();
    trafficSnapshot = traffic.sample('all-viewer-websocket-payload');
    for (const ws of wss.clients)
      if (ws.readyState === WebSocket.OPEN) {
        send(ws, {
          type: 'metrics',
          metrics: metricsStatus(ws.traffic.sample('viewer-websocket-payload')),
          frameProbe: sessions.has(ws.sessionId) ? frameProbe.status(sessions.get(ws.sessionId)) : null,
        });
        if (sessions.has(ws.sessionId))
          send(ws, { type: 'gamepad', gamepad: gamepad.status(sessions.get(ws.sessionId), ws) });
      }
  }, 1000);
  resourceUpdates.unref();
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) {
        log('viewer_heartbeat_timeout', { actor: ws.actor.id });
        ws.terminate();
      } else {
        ws.alive = false;
        ws.ping();
      }
    }
    try {
      for (const actorId of cookies.expire()) {
        aiAgent.actorClosed(actorId);
        management.actorClosed(actorId);
        for (const ws of wss.clients) if (ws.actor.id === actorId) ws.close(1008, 'Session expired');
      }
    } catch (error) {
      log('login_store_error', { message: error.message });
    }
    for (const [key, value] of attempts) if (value.until < Date.now()) attempts.delete(key);
  }, 30_000);
  heartbeat.unref();
  let previousCpu = process.cpuUsage(),
    previousSample = Date.now();
  const health = setInterval(() => {
    const now = Date.now(),
      cpu = process.cpuUsage();
    log('gateway_health', {
      uptimeSeconds: Math.round((now - startedAt) / 1000),
      rssMiB: Math.round(process.memoryUsage().rss / 1048576),
      cpuPercentOfOneCore: Number(
        (
          (cpu.user - previousCpu.user + cpu.system - previousCpu.system) /
          ((now - previousSample) * 10)
        ).toFixed(2)
      ),
      viewers: wss.clients.size,
      desktops: [...sessions.values()].map((s) => ({
        id: s.id,
        state: s.desktop.state,
        capturePaused: Boolean(s.desktop.capturePaused),
        frameAgeMs: s.desktop.frame.updatedAt ? now - Date.parse(s.desktop.frame.updatedAt) : null,
      })),
    });
    previousCpu = cpu;
    previousSample = now;
  }, 60_000);
  health.unref();
  async function close() {
    clearInterval(broadcast);
    clearInterval(heartbeat);
    clearInterval(health);
    clearInterval(resourceUpdates);
    frameProbe.close();
    aiAgent.close();
    gamepad.close();
    sharing.close();
    management.close();
    await video.close();
    for (const ws of wss.clients) ws.close(1012, 'Gateway restarting');
    for (const session of sessions.values()) session.close();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    mesh.close();
    await Promise.all(
      [server, httpsServer]
        .filter(Boolean)
        .map((listener) => new Promise((resolve) => listener.close(resolve)))
    );
    server.closeAllConnections?.();
    httpsServer?.closeAllConnections?.();
  }
  return { server, httpsServer, sessions, mesh, aiAgent, close, viewers: wss.clients };
}
