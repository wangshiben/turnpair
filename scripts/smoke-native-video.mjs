// SPDX-License-Identifier: MIT
// 用真实浏览器编码 H.264，经过自研 WSS 网关后用 WebCodecs 解码并绘制，独立验证封包格式和渲染。
import http from 'node:http';
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { NativeVideoBridge } from '../src/native-video.mjs';
const session = {
    id: 'test',
    desktop: {
      nodeId: 'test-node',
      platform: 'win32',
      state: 'connected',
      frame: { canvas: { width: 320, height: 180 } },
    },
  },
  actor = { id: 'test-human' };
const sha = 'a'.repeat(64);
let launch,
  stopped = 0;
const exerciseRtc = process.argv.includes('--rtc');
const bursty = process.argv.includes('--bursty');
const bridge = new NativeVideoBridge(
  {},
  {},
  {
    settings: {
      agentUrl: 'ws://127.0.0.1/',
      rtc: exerciseRtc ? { minPort: 30000, maxPort: 30100 } : null,
      devices: { 'test-node': { sha256: sha, filename: `capture-${sha.slice(0, 16)}.exe` } },
    },
    rpc: {
      async call(node, code, args) {
        if (args.operation === 'start')
          launch = Object.fromEntries(
            args.config.split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])
          );
        else stopped++;
      },
      close() {},
    },
  }
);
const server = http.createServer(async (req, res) => {
  try {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/fixture')
      return res.end(JSON.stringify({ launch, id: [...bridge.leases.keys()][0] }));
    if (req.url === '/api/sessions/test/video' && req.method === 'GET')
      return res.end(JSON.stringify(bridge.status(session)));
    if (req.url === '/api/sessions/test/video' && req.method === 'POST')
      return res.end(JSON.stringify(await bridge.start(session, actor, null, null, 'low-latency', true)));
    if (req.url.endsWith('/rtc') && req.method === 'POST') {
      const data = [];
      for await (const chunk of req) data.push(chunk);
      const { sdp } = JSON.parse(Buffer.concat(data));
      return res.end(JSON.stringify(await bridge.rtcOffer(session, actor, req.url.split('/').at(-2), sdp)));
    }
    if (req.url === '/fixture/interrupt-udp' && exerciseRtc) {
      [...bridge.leases.values()][0].rtc?.close();
      return res.end('{}');
    }
    if (req.method === 'DELETE') {
      await bridge.stop(session, actor, req.url.split('/').at(-1));
      return res.end('{}');
    }
    const file = req.url === '/' ? null : req.url.slice(1);
    if (
      file &&
      !['video.js', 'native-video.js', 'rtc-media.js', 'media-timing.js', 'frame-meter.js'].includes(file)
    ) {
      res.writeHead(404);
      return res.end();
    }
    res.setHeader('Content-Type', file ? 'text/javascript' : 'text/html');
    res.end(
      file
        ? await fs.readFile(new URL('../public/' + file, import.meta.url))
        : '<video id="v" autoplay playsinline></video>'
    );
  } catch (e) {
    res.writeHead(500);
    res.end(JSON.stringify({ error: e.message }));
  }
});
server.on('upgrade', (req, socket, head) => {
  try {
    const id = req.url.split('/').at(req.url.endsWith('/stream') ? -2 : -1);
    if (req.url.startsWith('/api/native-media/')) bridge.producerUpgrade(req, socket, head, id);
    else bridge.viewerUpgrade(req, socket, head, session, actor, id, () => {});
  } catch {
    socket.destroy();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
let browser;
try {
  if (exerciseRtc) assert(bridge.rtcConfig, 'Build native/rtc into .local/runtime before the --rtc smoke');
  if (exerciseRtc || bursty) {
    const upgrade = bridge.viewerUpgrade.bind(bridge);
    bridge.viewerUpgrade = (...args) => {
      upgrade(...args);
      const viewer = bridge.leases.get(args[5]).viewer;
      const send = viewer.send.bind(viewer);
      const pending = [];
      let flush;
      viewer.once('close', () => {
        clearTimeout(flush);
        pending.length = 0;
      });
      viewer.send = (data, ...options) => {
        // 按 TCP 顺序分批集中送达实际的音频和视频数据。
        if (bursty && typeof data !== 'string') {
          pending.push([data, ...options]);
          if (!flush) {
            flush = setTimeout(() => {
              flush = undefined;
              for (const args of pending.splice(0)) if (viewer.readyState === 1) send(...args);
            }, 140);
          }
          return;
        }
        // 测试传输协议选择时，仅延迟 WSS 探测消息。
        if (exerciseRtc && typeof data === 'string' && data.startsWith('{"type":"pong"')) {
          return setTimeout(() => {
            if (viewer.readyState === 1) send(data, ...options);
          }, 240);
        }
        return send(data, ...options);
      };
    };
  }
  browser = await chromium.launch({
    executablePath: process.env.BROWSER_EXECUTABLE || '/usr/bin/google-chrome',
    headless: true,
    args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
  });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const result = await page.evaluate(async (exerciseRtc) => {
    const { BrowserVideo } = await import('/video.js');
    const stats = [];
    let frames = 0,
      ready = 0;
    const owner = new BrowserVideo({
      element: document.querySelector('#v'),
      api: async (p, o) => {
        const r = await fetch('/api' + p, o);
        if (!r.ok) throw new Error('API failed');
        return r.json();
      },
      onReady() {
        ready++;
      },
      onFrame() {
        frames++;
      },
      onStop() {},
      onStats(s) {
        stats.push(s);
      },
    });
    owner.audioForwardEnabled = true;
    const start = owner.start('test');
    let f;
    for (let i = 0; i < 100; i++) {
      f = await fetch('/fixture').then((r) => r.json());
      if (f.id) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const ws = new WebSocket(`ws://${location.host}/api/native-media/${f.id}`);
    await new Promise((r, j) => {
      ws.onopen = r;
      ws.onerror = j;
    });
    ws.send(JSON.stringify({ token: f.launch.token }));
    const packet = (data, type, key, timestamp, sequence) => {
      const b = new ArrayBuffer(24 + data.length),
        v = new DataView(b);
      v.setUint32(0, 0x53444d31);
      v.setUint8(4, type);
      v.setUint8(5, +key);
      v.setUint16(6, type === 1 ? 320 : 48000);
      v.setUint16(8, type === 1 ? 180 : 2);
      v.setBigUint64(12, BigInt(timestamp));
      v.setUint32(20, sequence);
      new Uint8Array(b, 24).set(data);
      ws.send(b);
    };
    let seq = 0,
      key = true,
      encodeError;
    ws.onmessage = (e) => {
      if (JSON.parse(e.data).type === 'keyframe') key = true;
    };
    const encoder = new VideoEncoder({
      output(chunk) {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        packet(data, 1, chunk.type === 'key', chunk.timestamp, seq++);
      },
      error(e) {
        encodeError = String(e);
      },
    });
    encoder.configure({
      codec: 'avc1.42001E',
      width: 320,
      height: 180,
      bitrate: 500000,
      framerate: 30,
      latencyMode: 'realtime',
      avc: { format: 'annexb' },
    });
    const c = document.createElement('canvas');
    c.width = 320;
    c.height = 180;
    const ctx = c.getContext('2d');
    let n = 0;
    const sourceEpoch = performance.now();
    const timer = setInterval(() => {
      const timestamp = Math.round((performance.now() - sourceEpoch) * 1000);
      ctx.fillStyle = n % 60 < 30 ? '#ff0000' : '#00ff00';
      ctx.fillRect(0, 0, 320, 180);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(n % 280, 20, 40, 40);
      const frame = new VideoFrame(c, { timestamp });
      n++;
      encoder.encode(frame, { keyFrame: key });
      key = false;
      frame.close();
      const samples = new Int16Array(3200);
      for (let i = 0; i < 1600; i++)
        samples[i * 2] = samples[i * 2 + 1] = Math.round(
          2500 * Math.sin(((n * 1600 + i) * 2 * Math.PI * 440) / 48000)
        );
      packet(new Uint8Array(samples.buffer), 2, false, timestamp, n);
    }, 33);
    try {
      await start;
      await new Promise((r) => setTimeout(r, 800));
      const native = owner.native;
      const initial = {
        taken: performance.now(),
        received: native.received,
        frames,
        skipped: native.skipped,
      };
      await new Promise((r) => setTimeout(r, 4200));
      const seconds = (performance.now() - initial.taken) / 1000;
      const measurement = {
        seconds,
        receivedFps: (native.received - initial.received) / seconds,
        renderedFps: (frames - initial.frames) / seconds,
        skipped: native.skipped - initial.skipped,
      };
      let udpFrames = 0,
        fallbackFrames = 0;
      if (exerciseRtc) {
        const waitFor = async (test, label) => {
          for (let i = 0; i < 180 && !test(); i++) await new Promise((r) => setTimeout(r, 100));
          if (!test()) throw new Error('Timed out waiting for ' + label);
        };
        await waitFor(() => owner.native.path === 'rtc', 'automatic UDP selection');
        const before = owner.native.decoded;
        await waitFor(() => owner.native.decoded - before > 30, 'UDP video');
        udpFrames = owner.native.decoded - before;
        await fetch('/fixture/interrupt-udp', { method: 'POST' });
        await waitFor(() => owner.native.path === 'wss', 'automatic WSS fallback');
        const after = owner.native.decoded;
        await waitFor(() => owner.native.decoded - after > 30, 'WSS video after fallback');
        fallbackFrames = owner.native.decoded - after;
      }
      const decoded = native.decoded;
      const pixel = [...native.context.getImageData(160, 90, 1, 1).data];
      const audioRunning = native.audio?.state === 'running',
        hasAudio = native.scheduledAudio > 10;
      const value = {
        ready,
        frames,
        decoded,
        measurement,
        stats: stats.at(-1),
        pixel,
        audioRunning,
        hasAudio,
        encodeError,
        transport: owner.transport,
        udpFrames,
        fallbackFrames,
      };
      await owner.setAudioEnabled(false);
      value.audioStopped = native.audioSources.size === 0;
      await owner.stop();
      return value;
    } finally {
      clearInterval(timer);
      encoder.close();
      ws.close();
      await owner.stop();
    }
  }, exerciseRtc);
  assert.equal(result.encodeError, undefined);
  assert.equal(result.ready, 1);
  assert(result.decoded > 30);
  assert(result.frames > 20);
  assert(result.measurement.renderedFps > 15, JSON.stringify(result.measurement));
  assert(result.stats.receivedFps > 15);
  assert(result.stats.playbackFps > 15);
  assert(result.pixel[0] > 180 || result.pixel[1] > 180);
  assert(result.audioRunning);
  assert(result.hasAudio);
  assert(result.audioStopped);
  assert.equal(bridge.leases.size, 0);
  assert(stopped > 0);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, bursty, ...result }));
} finally {
  await browser?.close();
  await bridge.close();
  await new Promise((r) => server.close(r));
}
