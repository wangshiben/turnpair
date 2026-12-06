import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket, { WebSocketServer } from 'ws';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { createGateway } from '../src/server.mjs';
import { FrameProbe } from '../src/frame-probe.mjs';
import { VideoBridge } from '../src/video-bridge.mjs';
import { NativeVideoBridge } from '../src/native-video.mjs';
import { packet, words } from '../src/kvm.mjs';

const nodeId = 'node//integration-device';
async function fakeMesh() {
  const server = http.createServer(), wss = new WebSocketServer({ server });
  const inputs = [], relays = new Set(), authHeaders = [];
  let captureInterval = 100, capturePaused = false, color = '#f00000';
  let refreshDelay = 10, autoFrames = true;
  wss.on('connection', (ws, req) => {
    if (req.url.startsWith('/control.ashx')) {
      authHeaders.push(req.headers['x-meshauth']);
      ws.send(JSON.stringify({ action: 'userinfo', userinfo: { name: 'operator' } }));
      ws.on('message', raw => {
        const data = JSON.parse(raw.toString());
        if (data.action === 'nodes') ws.send(JSON.stringify({ action: 'nodes', responseid: data.responseid, nodes: { 'mesh//one': [{ _id: nodeId, name: 'Test desktop', conn: 1 }] } }));
        if (data.action === 'authcookie') ws.send(JSON.stringify({ action: 'authcookie', cookie: 'test-cookie', rcookie: 'test-relay-cookie' }));
        if (data.action === 'meshes') ws.send(JSON.stringify({ action: 'meshes', meshes: [{ _id: 'mesh//one', name: 'test' }] }));
      });
    } else if (req.url.startsWith('/meshrelay.ashx')) {
      let captureReady = false;
      const url = new URL(req.url, 'http://mesh.local');
      assert.equal(url.searchParams.get('auth'), 'test-cookie');
      relays.add(ws); ws.send('c');
      const sendFrame = () => {
        // 模拟忽略原生暂停指令的 Agent，验证关闭中继后能停止采集。
        if (ws.readyState !== WebSocket.OPEN || !captureReady) return;
        const image = createCanvas(32, 24), ctx = image.getContext('2d');
        ctx.fillStyle = color; ctx.fillRect(0, 0, 32, 24);
        ws.send(packet(3, Buffer.concat([words(0, 0), image.toBuffer('image/png')])));
      };
      const capture = setInterval(() => { if (autoFrames) sendFrame(); }, 30);
      ws.once('close', () => clearInterval(capture));
      ws.on('message', (raw, binary) => {
        if (!binary && raw.toString() === '2') {
          const image = createCanvas(32, 24), ctx = image.getContext('2d');
          ctx.fillStyle = color; ctx.fillRect(0, 0, 32, 24);
          ws.send(packet(7, words(32, 24)));
          // 原生组件在启动期间上报尺寸后仍可能重置配置。
          setTimeout(() => {
            if (ws.readyState !== WebSocket.OPEN) return;
            captureInterval = 100; captureReady = true;
            ws.send(packet(3, Buffer.concat([words(0, 0), image.toBuffer('image/png')])));
          }, 25);
        } else if (binary) {
          inputs.push(Buffer.from(raw));
          if (captureReady && raw.readUInt16BE(0) === 5 && raw.length >= 10) captureInterval = raw.readUInt16BE(8);
          if (raw.readUInt16BE(0) === 8) capturePaused = Boolean(raw[4]);
          if (raw.readUInt16BE(0) === 6 && captureReady && !capturePaused) setTimeout(sendFrame, refreshDelay).unref();
        }
      });
    }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { server, wss, inputs, relays, authHeaders, captureInterval: () => captureInterval, capturePaused: () => capturePaused,
    setColor(value) { color = value; }, setRefreshDelay(value) { refreshDelay = value; },
    setAutoFrames(value) { autoFrames = value; },
    url: new URL(`http://127.0.0.1:${server.address().port}/`),
    async close() { for (const ws of wss.clients) ws.terminate(); wss.close(); await new Promise(resolve => server.close(resolve)); } };
}

async function until(check, message) {
  for (let i = 0; i < 200 && !check(); i++) await delay(10);
  assert.ok(check(), message);
}

test('capture follows viewers, fresh concurrent screenshots and cancellation while preserving model control', { timeout: 15000 }, async t => {
  const mesh = await fakeMesh();
  const app = createGateway({ meshUrl: mesh.url, meshUsername: 'operator', meshPassword: 'password',
    appToken: 'human-secret', modelToken: 'model-secret', streamFps: 60, jpegQuality: 70, maxSessions: 2 });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  t.after(async () => { await app.close(); await mesh.close(); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const headers = { Authorization: 'Bearer human-secret', 'Content-Type': 'application/json' };
  const session = await (await fetch(base + '/api/sessions', { method: 'POST', headers, body: JSON.stringify({ nodeId }) })).json();
  const path = `/api/sessions/${session.id}`, live = app.sessions.get(session.id);
  await until(() => mesh.capturePaused(), 'new sessions pause after their initial image without a viewer');
  assert.equal(live.desktop.socket, null, 'idle closes native KVM capture even when command 8 is ignored');
  await delay(50);
  const revision = live.desktop.frame.revision;
  await delay(100);
  assert.equal(live.desktop.frame.revision, revision, 'idle native source sends no continuous images');

  mesh.setAutoFrames(false); mesh.setRefreshDelay(120); mesh.setColor('#0044ff');
  let completed = 0;
  const shots = [0, 1].map(() => fetch(base + path + '/screenshot', { headers }).then(r => { completed++; return r; }));
  await until(() => live.captureRequests === 2, 'concurrent screenshots both hold capture demand');
  assert.equal(completed, 0, 'neither screenshot may return the old cached image while the fresh capture is pending');
  assert.equal(live.desktop.capturePaused, false);
  for (const response of await Promise.all(shots)) {
    assert.equal(response.status, 200);
    const image = await loadImage(Buffer.from(await response.arrayBuffer()));
    const canvas = createCanvas(32, 24), ctx = canvas.getContext('2d'); ctx.drawImage(image, 0, 0);
    assert.equal(ctx.getImageData(0, 0, 1, 1).data[2], 255, 'on-demand screenshot sees changes made during idle');
  }
  await until(() => mesh.capturePaused(), 'capture pauses when all screenshot requests finish');
  mesh.setAutoFrames(true); mesh.setRefreshDelay(10);
  const viewer = new WebSocket(base.replace('http', 'ws') + path + '/stream', { headers });
  await once(viewer, 'open');
  await until(() => !mesh.capturePaused(), 'first viewer resumes capture');
  const modelViewer = new WebSocket(base.replace('http', 'ws') + path + '/stream', { headers: { Authorization: 'Bearer model-secret' } });
  await once(modelViewer, 'open');
  const owned = await (await fetch(base + path + '/control', { method: 'POST', headers,
    body: JSON.stringify({ owner: 'model', generation: live.generation }) })).json();
  viewer.close(); await once(viewer, 'close'); await delay(40);
  assert.equal(mesh.capturePaused(), false, 'another viewer still needs the screen');
  modelViewer.close(); await once(modelViewer, 'close');
  await until(() => mesh.capturePaused(), 'last viewer closing pauses capture');
  assert.equal(live.owner, 'model'); assert.equal(live.generation, owned.generation);
  assert.equal(live.desktop.state, 'connected', 'logical control session survives parking the native capture relay');
  const action = type => fetch(base + path + '/actions', { method: 'POST',
    headers: { ...headers, Authorization: 'Bearer model-secret' },
    body: JSON.stringify({ generation: owned.generation, action: { type, keyCode: 65 } }) });
  assert.equal((await action('key_down')).status, 200, 'model input wakes a parked native relay');
  assert.equal(live.desktop.capturePaused, false, 'a held model key keeps the input relay available');
  assert.equal((await action('key_up')).status, 200);
  await until(() => live.desktop.capturePaused && !live.desktop.socket, 'releasing the last held input parks capture again');

  mesh.setAutoFrames(false); mesh.setRefreshDelay(7000);
  const controller = new AbortController();
  const cancelled = fetch(base + path + '/screenshot', { headers, signal: controller.signal }).catch(e => e.name);
  await until(() => live.captureRequests === 1 && !mesh.capturePaused(), 'screenshot resumes capture');
  controller.abort(); assert.equal(await cancelled, 'AbortError');
  await until(() => live.captureRequests === 0 && mesh.capturePaused(), 'aborted screenshots release capture demand');
});

test('video authorization and viewer modes pause duplicate capture without slowing JPEG viewers', { timeout: 15000 }, async t => {
  const mesh = await fakeMesh(), video = new VideoBridge({ videoBridgeFile: '/nonexistent-video-test' });
  video.settings = { devices: { [nodeId]: { hostId: 1, appId: 2, width: 1920, height: 1080, fps: 60, bitrate: 15000 } } };
  video.request = async (path, options) => options.method === 'DELETE' ? new Response(null, { status: 200 })
    : new Response('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n', { status: 201, headers: { location: '/api/host/stream/webrtc/1' } });
  const app = createGateway({ meshUrl: mesh.url, meshUsername: 'operator', meshPassword: 'password', appToken: 'human-secret', modelToken: 'model-secret', streamFps: 50, jpegQuality: 70, maxSessions: 2 }, { video });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  t.after(async () => { await app.close(); await mesh.close(); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const request = (path, role = 'human', body, method = body ? 'POST' : 'GET') => fetch(base + path, { method,
    headers: { Authorization: `Bearer ${role}-secret`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const session = await (await request('/api/sessions', 'human', { nodeId })).json();
  const path = `/api/sessions/${session.id}/video`;
  assert.equal((await request(path, 'model')).status, 403);
  assert.equal((await request(path, 'model', { sdp: 'v=0' })).status, 403);
  const viewer = new WebSocket(base.replace('http', 'ws') + `/api/sessions/${session.id}/stream`, { headers: { Authorization: 'Bearer human-secret' } });
  await once(viewer, 'open');
  const result = await (await request(path, 'human', { sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n' })).json();
  assert(result.id);
  viewer.send(JSON.stringify({ type: 'video-mode', enabled: true, id: result.id }));
  await until(() => mesh.captureInterval() === 5000 && !mesh.capturePaused(), 'video-only viewers retain low-rate native input relay');
  const received = [];
  viewer.on('message', (raw, binary) => { if (binary) received.push(raw); });
  const jpegViewer = new WebSocket(base.replace('http', 'ws') + `/api/sessions/${session.id}/stream`, { headers: { Authorization: 'Bearer model-secret' } });
  await once(jpegViewer, 'open');
  await until(() => !mesh.capturePaused() && mesh.captureInterval() === 20, 'JPEG viewer resumes full-rate capture');
  await delay(100);
  assert.equal(received.length, 0, 'video viewers do not receive hidden JPEG tiles even when another viewer needs them');
  jpegViewer.close(); await once(jpegViewer, 'close');
  await until(() => mesh.captureInterval() === 5000, 'last JPEG viewer closing reduces duplicate capture to minimum rate');
  assert.equal((await request(path + '/' + result.id, 'human', null, 'DELETE')).status, 200);
  await until(() => mesh.captureInterval() === 20, 'expired/deleted video lease resumes full-rate fallback capture');
  const reopened = await (await request(path, 'human', { sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n' })).json();
  viewer.send(JSON.stringify({ type: 'video-mode', enabled: true, id: reopened.id }));
  await until(() => mesh.captureInterval() === 5000, 'video mode reduces JPEG rate again');
  viewer.close(); await once(viewer, 'close');
  for (let i = 0; i < 100 && video.leases.size; i++) await delay(10);
  assert.equal(video.leases.size, 0, 'closing the last viewer immediately frees its video lease');
  await until(() => app.sessions.get(session.id).desktop.capturePaused && !app.sessions.get(session.id).desktop.socket, 'no viewers parks native capture');
});

test('latest-only viewers recover a complete baseline before subsequent native deltas', { timeout: 10000 }, async t => {
  const mesh = await fakeMesh(); mesh.setAutoFrames(false);
  const app = createGateway({ meshUrl: mesh.url, meshUsername: 'operator', meshPassword: 'password',
    appToken: 'human-secret', modelToken: 'model-secret', streamFps: 50, jpegQuality: 70, maxSessions: 2 });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  t.after(async () => { await app.close(); await mesh.close(); });
  const base = `http://127.0.0.1:${app.server.address().port}`, headers = { Authorization: 'Bearer human-secret', 'Content-Type': 'application/json' };
  const session = await (await fetch(base + '/api/sessions', { method: 'POST', headers, body: JSON.stringify({ nodeId }) })).json();
  const viewer = new WebSocket(base.replace('http', 'ws') + `/api/sessions/${session.id}/stream`, { headers });
  const messages = [];
  viewer.on('message', (raw, binary) => messages.push(binary ? Buffer.from(raw) : JSON.parse(raw)));
  await once(viewer, 'open');
  await until(() => messages.some(Buffer.isBuffer), 'initial baseline arrives');
  await delay(60); messages.length = 0;
  viewer.send(JSON.stringify({ type: 'frame-resync' }));
  await until(() => messages.some(m => m.error === 'viewer_options_required'), 'unnegotiated resync is rejected');
  viewer.send(JSON.stringify({ type: 'viewer-options', latestOnly: true }));
  await until(() => messages.some(m => m.type === 'viewer-options'), 'latest-only mode acknowledged');
  messages.length = 0;
  for (let i = 0; i < 20; i++) viewer.send(JSON.stringify({ type: 'frame-resync' }));
  await until(() => messages.some(m => m.type === 'frame-reset') && messages.some(Buffer.isBuffer), 'resync baseline arrives');
  const reset = messages.findIndex(m => m.type === 'frame-reset');
  assert.ok(Buffer.isBuffer(messages[reset + 1]), 'reset and full JPEG are adjacent');
  assert.equal((await loadImage(messages[reset + 1])).width, 32);
  assert.equal(messages.filter(m => m.type === 'frame-reset').length, 1, 'a burst of requests shares one baseline');
  // 首个快照回调完成后还可能收到下一批 TCP 消息。等整批请求和限频后的重新同步全部完成，再发送无关的新图像增量。
  viewer.send(JSON.stringify({ type: 'viewer-options', latestOnly: true }));
  await until(() => messages.some(m => m.type === 'viewer-options'), 'resync request burst processed');
  await until(() => [...app.viewers].every(ws => !ws.resyncPending && ws.streamReady), 'pending baselines finished');
  const tile = createCanvas(32, 24), context = tile.getContext('2d');
  context.fillStyle = '#00ff00'; context.fillRect(0, 0, 32, 24);
  await app.sessions.get(session.id).desktop.frame.accept(packet(3, Buffer.concat([words(0, 0), tile.toBuffer('image/png')])));
  await until(() => messages.slice(reset + 2).some(m => Buffer.isBuffer(m) && m.readUInt16BE(0) === 3), 'new deltas follow the complete baseline');
  const delta = messages.slice(reset + 2).find(m => Buffer.isBuffer(m) && m.readUInt16BE(0) === 3);
  assert.equal(delta.readUInt16BE(0), 3);
  viewer.close(); await once(viewer, 'close');
});

test('browser + model share a persistent Mesh relay, screenshot and enforced takeover', { timeout: 20_000 }, async t => {
  const mesh = await fakeMesh();
  const app = createGateway({ meshUrl: mesh.url, meshUsername: 'operator', meshPassword: 'password',
    appToken: 'human-secret', modelToken: 'model-secret', streamFps: 50, jpegQuality: 70, maxSessions: 2 });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { await app.close(); await mesh.close(); });
  const humanHeaders = { Authorization: 'Bearer human-secret', 'Content-Type': 'application/json' };
  const modelHeaders = { Authorization: 'Bearer model-secret', 'Content-Type': 'application/json' };
  const request = async (path, headers, data, method = data ? 'POST' : 'GET') => {
    const response = await fetch(base + path, { method, headers, body: data ? JSON.stringify(data) : undefined });
    return { response, data: await response.json() };
  };
  assert.equal((await fetch(base + '/api/metrics')).status, 401);
  assert.equal((await request('/api/me', { ...humanHeaders, Origin: 'http://evil.invalid' })).response.status, 403);
  const login = await request('/api/login', { 'Content-Type': 'application/json' }, { token: 'human-secret' });
  const cookie = login.response.headers.get('set-cookie').split(';')[0];
  const cookieHeaders = { Cookie: cookie, 'Content-Type': 'application/json' };
  const clientEvent = { event: 'api_network_error', clientAt: new Date().toISOString(), online: true, route: '/devices', kind: 'network' };
  assert.equal((await request('/api/client-events', {}, { events: [clientEvent] })).response.status, 401);
  assert.equal((await request('/api/client-events', modelHeaders, { events: [clientEvent] })).response.status, 403);
  assert.equal((await request('/api/client-events', cookieHeaders, { events: [clientEvent] })).response.status, 200);
  assert.equal((await request('/api/client-events', cookieHeaders, { events: [{ ...clientEvent, route: '/devices?token=must-not-log' }] })).response.status, 400);
  assert.equal((await request('/api/client-events', cookieHeaders, { events: Array(41).fill(clientEvent) })).response.status, 400);
  assert.equal((await app.mesh.request('meshes')).meshes[0]._id, 'mesh//one');
  assert.equal((await request('/api/me', cookieHeaders)).data.role, 'human');
  assert.equal((await request('/api/devices', modelHeaders)).data.devices[0].meshId, 'mesh//one');
  const created = await request('/api/sessions', cookieHeaders, { nodeId });
  assert.equal(created.response.status, 201, JSON.stringify(created.data));
  assert.ok(created.data.capturePaused, 'a session with no viewers parks native capture after initialization');
  let session = created.data;
  const path = `/api/sessions/${session.id}`;
  assert.equal((await fetch(base + path + '/frame-probe')).status, 401);
  assert.equal((await request(path + '/frame-probe', modelHeaders, {})).response.status, 403);
  assert.equal((await request(path + '/frame-probe', modelHeaders, null, 'DELETE')).response.status, 403);
  assert.equal((await request(path + '/frame-probe', cookieHeaders)).data.available, false);
  assert.equal((await fetch(base + path + '/clipboard?generation=' + session.generation)).status, 401);
  assert.equal((await request(path + '/clipboard?generation=' + session.generation, modelHeaders)).response.status, 403);
  assert.equal((await request(path + '/files?generation=' + session.generation, modelHeaders)).response.status, 403);
  assert.equal((await request(path + '/clipboard?generation=0', cookieHeaders)).response.status, 409);
  assert.equal((await request(path + '/files?generation=0', cookieHeaders)).response.status, 409);
  assert.equal((await request(path + '/clipboard?generation=' + session.generation, humanHeaders)).response.status, 409, 'another human cannot read the holder clipboard');
  assert.equal((await request(path + '/files/bad%2Fpath?generation=' + session.generation, cookieHeaders)).response.status, 400);
  assert.equal((await request(path + '/files', cookieHeaders)).response.status, 400, 'generation is mandatory');

  assert.equal((await request(path + '/frame-probe', cookieHeaders, {})).response.status, 409);
  assert.equal((await request('/api/sessions', modelHeaders, { nodeId })).data.id, session.id);
  assert.equal((await request(path + '/control', modelHeaders, { owner: 'model', generation: session.generation })).response.status, 403);
  assert.equal((await request(path + '/actions', modelHeaders, { generation: session.generation, action: { type: 'key', keys: ['A'] } })).response.status, 409);
  for (let i = 0; i < 100 && !app.sessions.get(session.id).desktop.frame.updatedAt; i++) await delay(10);
  const screenshot = await fetch(base + path + '/screenshot', { headers: modelHeaders });
  assert.equal(screenshot.status, 200);
  const decoded = await loadImage(Buffer.from(await screenshot.arrayBuffer()));
  assert.equal(decoded.width, 32); assert.equal(decoded.height, 24);
  const sample = createCanvas(32, 24); sample.getContext('2d').drawImage(decoded, 0, 0);
  assert.equal(sample.getContext('2d').getImageData(0, 0, 1, 1).data[0], 240);
  assert.ok(screenshot.headers.get('x-control-generation'));
  const ws = new WebSocket(base.replace('http', 'ws') + path + '/stream', { headers: { Cookie: cookie, Origin: base } });
  let binaryFrames = 0, pushedMetrics;
  ws.on('message', (raw, binary) => {
    if (binary) binaryFrames++;
    else { const data = JSON.parse(raw.toString()); if (data.type === 'metrics') pushedMetrics = data.metrics; }
  });
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'action', id: 'traffic-check', generation: session.generation, action: { type: 'move', x: 1, y: 1 } }));
  for (let i = 0; i < 100 && !pushedMetrics; i++) await delay(20);
  assert.ok(pushedMetrics, 'resource metrics arrive without an HTTP polling request');
  assert.equal(pushedMetrics.scope, 'gateway-process-only');
  assert.ok(pushedMetrics.memory.rss > 0);
  assert.ok(Number.isFinite(pushedMetrics.cpuPercentOfOneCore));
  assert.equal(pushedMetrics.network.scope, 'viewer-websocket-payload');
  assert.ok(pushedMetrics.network.toBrowserBytes > 0);
  assert.ok(pushedMetrics.network.fromBrowserBytes > 0);
  assert.ok(pushedMetrics.network.toBrowserBytesPerSecond > 0);
  session = (await request(path + '/control', cookieHeaders, { owner: 'model', generation: session.generation })).data;
  for (let i = 0; i < 50 && !binaryFrames; i++) await delay(10);
  assert.ok(binaryFrames, 'browser receives the same headless framebuffer');
  ws.close(); await once(ws, 'close'); await delay(20);
  assert.equal((await request(path, modelHeaders)).data.generation, session.generation, 'model survives closing browser');
  const oldGeneration = session.generation;
  const dragRequest = request(path + '/actions', modelHeaders, { generation: oldGeneration, action: { type: 'drag', x: 1, y: 1, toX: 20, toY: 20, duration: 500 } });
  for (let i = 0; i < 100 && !mesh.inputs.some(p => p[1] === 2 && p[5] === 2); i++) await delay(5);
  session = (await request(path + '/control', cookieHeaders, { owner: 'human', generation: oldGeneration })).data;
  assert.equal((await dragRequest).response.status, 409, 'in-flight model drag is aborted');
  assert.ok(mesh.inputs.some(p => p[1] === 2 && p[5] === 4), 'takeover releases held mouse');
  assert.equal((await request(path + '/actions', modelHeaders, { generation: oldGeneration, action: { type: 'click', x: 2, y: 2 } })).response.status, 409);
  assert.equal((await request(path + '/actions', cookieHeaders, { generation: session.generation, action: { type: 'type', text: '你好' } })).response.status, 200);
  const metrics = (await request('/api/metrics', modelHeaders)).data;
  assert.equal(metrics.scope, 'gateway-process-only'); assert.equal(metrics.sessions, 1);
  assert.equal(metrics.network.scope, 'all-viewer-websocket-payload');
  assert.equal(mesh.authHeaders[0], `${Buffer.from('operator').toString('base64')},${Buffer.from('password').toString('base64')}`);
  const disconnectedViewer = new WebSocket(base.replace('http', 'ws') + path + '/stream', { headers: modelHeaders });
  await once(disconnectedViewer, 'open');
  await until(() => app.sessions.get(session.id).desktop.socket?.readyState === WebSocket.OPEN && !app.sessions.get(session.id).desktop.connecting, 'native relay is active before simulating an unexpected failure');
  for (const relay of mesh.relays) relay.close();
  await delay(30);
  assert.equal((await fetch(base + path + '/screenshot', { headers: modelHeaders })).status, 503);
  disconnectedViewer.close(); await once(disconnectedViewer, 'close');
  assert.equal((await request(path, cookieHeaders, null, 'DELETE')).response.status, 200);
});

test('model configuration persists across logout and gateway streams Responses API task status', { timeout: 15000 }, async t => {
  const mesh = await fakeMesh();
  let requestBody, firstImage;
  const app = createGateway({ meshUrl: mesh.url, meshUsername: 'operator', meshPassword: 'password',
    appToken: 'human-secret', modelToken: 'model-secret', streamFps: 50, jpegQuality: 70, maxSessions: 2 });
  const aiAgent = app.aiAgent;
  aiAgent.fetch = async (url, init) => {
    assert.equal(new URL(url).pathname, '/v1/responses');
    requestBody = JSON.parse(init.body);
    const image = requestBody.input.filter(item => item.role === 'user').at(-1).content.find(part => part.type === 'input_image').image_url;
    let args;
    if (!firstImage) {
      firstImage = image;
      mesh.setAutoFrames(false);
      mesh.setColor('#e70000');
      mesh.setRefreshDelay(150);
      args = { action: 'click', x: 2, y: 2 };
    } else {
      assert.notEqual(image, firstImage, 'model waits for a refreshed image after clicking');
      args = { action: 'finish', result: '已看到测试图案。' };
    }
    const call = { type: 'function_call', name: 'computer', call_id: args.action, arguments: JSON.stringify(args) };
    return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [call] } }) + '\n\n');
  };
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  t.after(async () => { await app.close(); await mesh.close(); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'human-secret' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const headers = { Cookie: cookie, 'Content-Type': 'application/json' };
  const actor = await (await fetch(base + '/api/me', { headers })).json();
  const config = { provider: 'OpenAI', model: 'gpt-test', baseUrl: 'https://api.openai.com/v1', apiKey: 'never-return-this-key' };
  assert.equal((await fetch(base + '/api/model/config', { headers: { Authorization: 'Bearer model-secret' } })).status, 403);
  const applied = await fetch(base + '/api/model/config', { method: 'PUT', headers, body: JSON.stringify(config) });
  assert.equal(applied.status, 200);
  const sanitized = await applied.json();
  assert.equal(sanitized.configured, true);
  assert.equal(JSON.stringify(sanitized).includes(config.apiKey), false);

  const created = await fetch(base + '/api/sessions', { method: 'POST', headers, body: JSON.stringify({ nodeId }) });
  const session = await created.json(), path = `/api/sessions/${session.id}`;
  await until(() => app.sessions.get(session.id)?.desktop.frame.updatedAt, 'test desktop has a frame');
  const socket = new WebSocket(base.replace('http', 'ws') + path + '/stream', { headers: { Cookie: cookie, Origin: base } });
  const modelEvents = [];
  socket.on('message', raw => { if (!Buffer.isBuffer(raw) || raw[0] === 123) {
    try { const message = JSON.parse(raw.toString()); if (message.type === 'model') modelEvents.push(message.event); } catch { /* 二进制图像帧 */ }
  } });
  await once(socket, 'open');
  const started = await fetch(base + path + '/model', { method: 'POST', headers, body: JSON.stringify({ prompt: '检查桌面状态', generation: session.generation }) });
  assert.equal(started.status, 202);
  await until(() => modelEvents.some(event => event.type === 'completed'), 'client receives the final model event');
  assert.equal(aiAgent.status(session.id).status, 'completed');
  assert.equal(requestBody.stream, true);
  assert.equal(requestBody.store, false);
  assert.equal('messages' in requestBody, false);
  assert.equal(requestBody.input.some(item => item.role === 'user' && item.content.some(part => part.type === 'input_image')), true);
  assert.ok(modelEvents.some(event => event.type === 'delta'));
  assert.match(aiAgent.status(session.id).output, /已看到测试图案。$/);
  assert.equal(app.sessions.get(session.id).owner, 'human');
  assert.equal(JSON.stringify(aiAgent.status(session.id)).includes(config.apiKey), false);
  await fetch(base + path, { method: 'DELETE', headers });
  socket.close();
  await fetch(base + '/api/logout', { method: 'POST', headers });
  assert.equal(aiAgent.getConfig(actor.id).configured, true, 'logout keeps the saved model configuration');
});

test('a restarted gateway offers the original operator the same model task on the reconnected desktop', { timeout: 15000 }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-model-restart-'));
  const mesh = await fakeMesh();
  const config = { meshUrl: mesh.url, meshUsername: 'operator', meshPassword: 'password',
    appToken: 'human-secret', modelToken: 'model-secret', streamFps: 50, jpegQuality: 70, maxSessions: 2,
    modelConfigFile: path.join(directory, 'model.json'), loginSessionFile: path.join(directory, 'logins.json') };
  let app, base, cookie;
  t.after(async () => { await app?.close(); await mesh.close(); await fs.rm(directory, { recursive: true, force: true }); });
  async function boot() {
    app = createGateway(config);
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    base = 'http://127.0.0.1:' + app.server.address().port;
  }
  async function request(route, data) {
    const response = await fetch(base + '/api/' + route, { method: data ? 'POST' : 'GET',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: data ? JSON.stringify(data) : undefined });
    assert.ok(response.ok, route + ' returned ' + response.status);
    return response.json();
  }
  await boot();
  const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"token":"human-secret"}' });
  cookie = login.headers.get('set-cookie').split(';')[0];
  app.aiAgent.setConfig('test', { provider: 'test', model: 'test', apiKey: 'fake' });
  app.aiAgent.fetch = async () => new Response(null, { status: 503, headers: { 'Retry-After': '600' } });
  const first = await request('sessions', { nodeId });
  const task = await request('sessions/' + first.id + '/model', { prompt: 'verify desktop', generation: first.generation });
  await until(() => app.aiAgent.status(first.id).retryAt, 'first gateway backed off');
  await app.close(); app = null;

  await boot();
  const next = await request('sessions', { nodeId });
  const route = 'sessions/' + next.id + '/model';
  const { recovery } = await request(route);
  assert.equal(recovery.prompt, 'verify desktop');
  assert.equal(recovery.runId, task.runId);
  app.aiAgent.fetch = async () => new Response('data: ' + JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [
    { type: 'function_call', name: 'computer', call_id: 'done', arguments: '{"action":"finish","result":"Desktop verified."}' },
  ] } }) + '\n\n');
  const resumed = await request(route, { resumeRunId: recovery.runId, generation: next.generation });
  assert.equal(resumed.runId, task.runId);
  await until(() => app.aiAgent.status(next.id).status === 'completed', 'resumed task completed');
  assert.equal(app.sessions.get(next.id).owner, 'human');
  assert.equal((await request(route)).recovery, undefined);
});

test('desktop frame tests refuse other devices and model-controlled or disconnected sessions', () => {
  const probe = new FrameProbe({ localDesktopNodeId: nodeId });
  const session = { id: 'probe-test', owner: 'model', desktop: { nodeId, state: 'connected' } };
  assert.throws(() => probe.start(session), { status: 409 });
  session.owner = 'human'; session.desktop.state = 'disconnected';
  assert.throws(() => probe.start(session), { status: 409 });
  session.desktop.nodeId = 'node//other';
  assert.equal(probe.status(session).available, false);
  assert.throws(() => probe.start(session), { status: 409 });
  probe.close();
});

test('native media gateway requires distinct producer credentials and an owning human viewer', { timeout: 15000 }, async t => {
  const mesh = await fakeMesh(), sha256 = 'a'.repeat(64);
  const video = new NativeVideoBridge({}, {}, { rpc: { async call() {}, close() {} }, settings: {
    agentUrl: 'ws://127.0.0.1/', devices: { [nodeId]: { sha256, filename: `capture-${sha256.slice(0, 16)}.exe` } },
  } });
  const app = createGateway({ meshUrl: mesh.url, meshUsername: 'operator', meshPassword: 'password',
    appToken: 'human-secret', modelToken: 'model-secret', streamFps: 5, jpegQuality: 70, maxSessions: 2 }, { video });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  t.after(async () => { await app.close(); await mesh.close(); });
  const base = `http://127.0.0.1:${app.server.address().port}`, wsBase = base.replace('http', 'ws');
  const headers = { Authorization: 'Bearer human-secret', 'Content-Type': 'application/json' };
  const created = await (await fetch(base + '/api/sessions', { method: 'POST', headers, body: JSON.stringify({ nodeId }) })).json();
  app.sessions.get(created.id).desktop.platform = 'win32';
  const path = `/api/sessions/${created.id}/video`;
  assert.equal((await fetch(base + path, { method: 'POST', headers, body: '{"audio":"true"}' })).status, 400);
  const result = await (await fetch(base + path, { method: 'POST', headers, body: '{"audio":false}' })).json();
  assert.equal(result.backend, 'native'); assert.equal(result.audio, false);
  const rejectUpgrade = (route, options = {}) => new Promise((resolve, reject) => {
    const ws = new WebSocket(wsBase + route, options);
    ws.on('error', () => {});
    ws.once('open', () => { ws.terminate(); reject(new Error('Unauthorized upgrade accepted')); });
    ws.once('unexpected-response', (_req, response) => { response.resume(); ws.terminate(); resolve(response.statusCode); });
  });
  assert.equal(await rejectUpgrade(result.streamPath), 401);
  assert.equal(await rejectUpgrade(result.streamPath, { headers: { Authorization: 'Bearer model-secret' } }), 403);
  assert.equal(await rejectUpgrade(result.streamPath, { headers: { ...headers, Origin: 'https://foreign.example' } }), 403);
  const login = await fetch(base + '/api/login', { method: 'POST', headers, body: '{"token":"human-secret"}' });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal(await rejectUpgrade(result.streamPath, { headers: { Cookie: cookie } }), 404, 'another human login cannot watch an owned lease');
  const producerPath = `/api/native-media/${result.id}`;
  const invalid = new WebSocket(wsBase + producerPath, { headers }); await once(invalid, 'open');
  const invalidClosed = once(invalid, 'close'); invalid.send('{"token":"human-secret"}');
  assert.equal((await invalidClosed)[0], 1008, 'operator bearer never authenticates the media source');
  const source = new WebSocket(wsBase + producerPath); await once(source, 'open');
  const sourceReady = once(source, 'message'); source.send(JSON.stringify({ token: video.leases.get(result.id).token })); await sourceReady;
  const viewer = new WebSocket(wsBase + result.streamPath, { headers }); await once(viewer, 'open');
  const frame = Buffer.alloc(30); frame.write('SDM1'); frame[4] = 1; frame[5] = 1; frame.writeUInt16BE(result.width, 6); frame.writeUInt16BE(result.height, 8);
  const received = once(viewer, 'message'); source.send(frame);
  assert.deepEqual((await received)[0], frame);
  const closed = once(source, 'close'); viewer.close(); await closed;
  assert.equal(video.leases.size, 0);
});
