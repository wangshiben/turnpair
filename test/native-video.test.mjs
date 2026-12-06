// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import WebSocket from 'ws';
import { NativeVideoBridge, mediaPacket, nativeMediaScript } from '../src/native-video.mjs';

const hash = 'a'.repeat(64), nodeId = 'windows';
const settings = { agentUrl: 'ws://127.0.0.1/', devices: { [nodeId]: { filename: `capture-${hash.slice(0, 16)}.exe`, sha256: hash } } };
const actor = { id: 'human' }, session = { id: 's', desktop: { nodeId, platform: 'win32', state: 'connected', frame: { canvas: { width: 1920, height: 1080 } } } };
function packet(key = true, kind = 1) { const p = Buffer.alloc(kind === 1 ? 30 : 28); p.write('SDM1'); p[4] = kind; p[5] = +key; p.writeUInt16BE(kind === 1 ? 1280 : 48000, 6); p.writeUInt16BE(kind === 1 ? 720 : 2, 8); p.writeBigUInt64BE(123456789n, 12); return p; }
async function fixture() {
  const calls = [], bridge = new NativeVideoBridge({}, {}, { settings, rpc: { async call(node, source, args) { calls.push({ node, args }); }, close() {} } });
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => {
    try {
      if (req.url.startsWith('/producer/')) bridge.producerUpgrade(req, socket, head, req.url.split('/')[2]);
      else bridge.viewerUpgrade(req, socket, head, session, actor, req.url.split('/')[2], () => {});
    } catch { socket.end('HTTP/1.1 403 Rejected\r\nConnection: close\r\n\r\n'); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const connect = async (kind, id) => { const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/${kind}/${id}`); await once(ws, 'open'); return ws; };
  const close = async () => { await bridge.close(); await new Promise(r => server.close(r)); };
  return { calls, bridge, connect, close };
}

test('native frame protocol rejects malformed and oversized media', () => {
  assert.deepEqual(mediaPacket(packet()), { kind: 1, key: true, width: 1280, height: 720, timestamp: 123456789, sequence: 0 });
  for (const p of [Buffer.alloc(24), Buffer.alloc(40), Buffer.alloc(4 * 1024 * 1024 + 1)]) assert.throws(() => mediaPacket(p));
  const p = packet(); p.writeUInt16BE(1279, 6); assert.throws(() => mediaPacket(p));
  const a = packet(false, 2); assert.equal(mediaPacket(a).kind, 2); a.writeUInt16BE(44100, 6); assert.throws(() => mediaPacket(a));
  const t = packet(); t.writeBigUInt64BE(2n ** 63n, 12); assert.throws(() => mediaPacket(t));
});

test('native leases bind actor/session/device, transmit private stdin config, and stop the matching job', async () => {
  const f = await fixture();
  try {
    const v = await f.bridge.start(session, actor, undefined, undefined, 'low-latency', false);
    assert.equal(v.backend, 'native'); assert.equal(v.bitrate, 2000); assert.equal(v.width, 1280);
    assert.throws(() => f.bridge.owned(session, { id: 'other' }, v.id), { code: 'video_not_found' });
    await assert.rejects(f.bridge.start(session, actor), { code: 'video_busy' });
    const config = f.calls[0].args.config;
    assert(config.includes('\nwidth=1280\n')); assert(!config.includes('\\n')); assert(!v.streamPath.includes(f.bridge.leases.get(v.id).token));
    await f.bridge.stop(session, actor, v.id); assert.equal(f.bridge.leases.size, 0); assert.equal(f.calls.at(-1).args.operation, 'stop');
  } finally { await f.close(); }
});

test('native source and viewer exchange frames; disabled audio is dropped; congestion requires a new keyframe', async () => {
  const f = await fixture();
  try {
    const v = await f.bridge.start(session, actor), lease = f.bridge.leases.get(v.id);
    const producer = await f.connect('producer', v.id); const ready = once(producer, 'message'); producer.send(JSON.stringify({ token: lease.token })); await ready;
    const viewer = await f.connect('viewer', v.id); const messages = []; viewer.on('message', (b, binary) => { if (binary) messages.push(b); });
    let received = once(viewer, 'message'); producer.send(packet()); await received;
    assert.equal(messages.length, 1);
    producer.send(packet(false, 2));
    Object.defineProperty(lease.viewer, 'bufferedAmount', { configurable: true, value: 100000 });
    producer.send(packet(false)); await new Promise(r => setTimeout(r, 20)); assert.equal(lease.waitingKey, true); assert.equal(messages.length, 1);
    Object.defineProperty(lease.viewer, 'bufferedAmount', { configurable: true, value: 0 });
    producer.send(packet(false)); await new Promise(r => setTimeout(r, 20)); assert.equal(messages.length, 1);
    received = once(viewer, 'message'); producer.send(packet()); await received; assert.equal(messages.length, 2);
    const gone = once(producer, 'close'); viewer.close(); await gone; assert.equal(f.bridge.leases.size, 0);
  } finally { await f.close(); }
});

test('invalid producer token is rejected without granting a producer connection', async () => {
  const f = await fixture();
  try {
    const v = await f.bridge.start(session, actor), producer = await f.connect('producer', v.id);
    const closed = once(producer, 'close'); producer.send(JSON.stringify({ token: 'b'.repeat(64) })); const [code] = await closed;
    assert.equal(code, 1008); assert(!f.bridge.leases.get(v.id).producer);
  } finally { await f.close(); }
});

test('path selection preserves lease ownership and bitrate feedback stays within the profile', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { id } = await f.bridge.start(session, actor);
  const lease = f.bridge.owned(session, actor, id);
  await assert.rejects(f.bridge.rtcOffer(session, { id: 'other' }, id, ''), { code: 'video_not_found' });
  await assert.rejects(f.bridge.rtcOffer(session, actor, id, ''), { code: 'rtc_unavailable' });
  const producer = await f.connect('producer', id);
  const authenticated = once(producer, 'message');
  producer.send(JSON.stringify({ token: lease.token }));
  await authenticated;
  const viewer = await f.connect('viewer', id);
  const selected = once(viewer, 'message');
  viewer.send('{"type":"media-path","path":"rtc"}');
  assert.deepEqual(JSON.parse((await selected)[0]), { type: 'media-path', path: 'wss' });
  const rate = new Promise(resolve => producer.on('message', data => {
    const msg = JSON.parse(data);
    if (msg.type === 'bitrate') resolve(msg.bps);
  }));
  viewer.send('{"type":"bitrate","kbps":500000}');
  assert.equal(await rate, lease.bitrate * 1000);
  assert.equal(f.bridge.leases.size, 1);
});

test('cancelled starts stop remote capture and release exclusivity; invalid config is rejected', async () => {
  const f = await fixture();
  try {
    const controller = new AbortController(); controller.abort();
    await assert.rejects(f.bridge.start(session, actor, undefined, controller.signal)); assert.equal(f.bridge.leases.size, 0);
    assert.equal(f.calls.at(-1).args.operation, 'stop');
    assert.throws(() => new NativeVideoBridge({}, {}, { settings: { ...settings, agentUrl: 'ws://example.com/' } }), /requires WSS/);
    assert.throws(() => new NativeVideoBridge({}, {}, { settings: { ...settings, devices: { x: { ...settings.devices.windows, profiles: { 'low-latency': { fps: 9999 } } } } } }), /profile/);
  } finally { await f.close(); }
});

test('agent rejects a delayed start after stop and isolates cancellation from a newer capture', () => {
  const children = [];
  const context = vm.createContext({ process: { platform: 'win32', env: { ProgramFiles: 'C:/Program Files' } },
    require(name) {
      if (name === 'fs') return { existsSync: () => true, readFileSync: () => Buffer.alloc(0) };
      if (name === 'SHA256Stream') return { create: () => ({ syncHash: () => Buffer.from(hash, 'hex') }) };
      if (name === 'user-sessions') return { consoleUid: () => 1 };
      if (name === 'child_process') return { execFile() {
        const child = new EventEmitter(); Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { write() {} },
          killed: false, kill() { this.killed = true; } }); children.push(child); return child;
      } };
      throw new Error(`Unexpected module ${name}`);
    }, done(value) { context.result = value; }
  });
  context.global = context;
  const script = new vm.Script(`(function(){${nativeMediaScript}})()`);
  const run = (operation, id) => { context.a = { operation, id, filename: settings.devices.windows.filename, sha256: hash, config: 'start\n' }; script.runInContext(context); };
  run('stop', 'old');
  assert.throws(() => run('start', 'old'), /lease was cancelled/); assert.equal(children.length, 0);
  run('start', 'new'); assert.equal(children.length, 1);
  run('stop', 'old'); assert.equal(children[0].killed, false);
  run('stop', 'new'); assert.equal(children[0].killed, true);
  assert.throws(() => run('start', 'new'), /lease was cancelled/);
});

test('native cancellation bookkeeping preserves the enclosing Agent RPC correlation id', () => {
  const replies = [];
  const context = vm.createContext({ process: { platform: 'win32' }, require: () => ({}),
    reply: value => replies.push(value), global: { _sharedDesktopNativeVideoCancelled: { previousLease: Date.now() } } });
  // 使用实际 RPC 包装器的作用域，done() 通过闭包读取请求标识。
  const script = new vm.Script(`(function(a, sessionid, id) {
    function done(value) { reply({ id, value }); }
    ${nativeMediaScript}
  })({ operation: 'stop', id: 'currentLease' }, 'control-session', 'rpc-request-id');`);
  script.runInContext(context);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].id, 'rpc-request-id');
  assert.equal(replies[0].value.ok, true);
});
