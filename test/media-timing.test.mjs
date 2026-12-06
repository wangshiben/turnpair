import test from 'node:test';
import assert from 'node:assert/strict';
import { LinkPolicy, MediaClock } from '../public/media-timing.js';
import { RtcMedia } from '../public/rtc-media.js';

test('audio and video keep a common deadline across jitter and audio device latency', () => {
  const clock = new MediaClock('low-latency');
  clock.observe(2_000_000, 100, true);
  clock.observe(2_020_000, 128, false);
  clock.setAudioLead(83);
  clock.observe(2_033_000, 168, true);
  assert.equal(Math.round(clock.deadline(2_033_000) - clock.deadline(2_020_000)), 13);
  assert.ok(clock.deadline(2_000_000) >= 183);
  clock.observe(5_000_000, 5000, true);
  assert.ok(clock.deadline(5_000_000) - 5000 <= 240);
});

test('a decoded burst retains frame spacing while the jitter buffer drains', () => {
  const clock = new MediaClock('low-latency');
  clock.observe(1_000_000, 2000, true);
  for (let i = 0; i < 4; i++) {
    const pts = 1_000_000 + 33_000 * i;
    clock.observe(pts, 2140, true);
    clock.decoded(pts, 2140);
    assert.ok(clock.deadline(pts) >= 2140 + i * 32);
  }
  const peak = clock.delay;
  for (let i = 4; i < 200; i++) {
    const pts = 1_000_000 + 33_000 * i;
    const arrival = 2000 + 33 * i;
    clock.observe(pts, arrival, true);
    clock.decoded(pts, arrival + 10);
  }
  assert.ok(clock.delay < peak - 50);
});

test('transport decisions require sustained pressure and preserve bitrate on a stable high RTT', () => {
  const policy = new LinkPolicy(2000);
  const sample = (now, options = {}) =>
    policy.sample({
      now,
      rtt: 220,
      tcpRtt: 220,
      rtcRtt: 100,
      jitter: 5,
      drops: 0,
      receivedFps: 30,
      targetFps: 30,
      stalled: false,
      path: 'wss',
      rtcReady: false,
      ...options,
    });
  for (let i = 1; i <= 5; i++) assert.equal(sample(i * 1000), null);
  assert.deepEqual(sample(6000, { rtcReady: true }), { path: 'rtc' });
  for (let i = 7; i < 12; i++) assert.equal(sample(i * 1000, { path: 'rtc', tcpRtt: 50 }), null);
  assert.deepEqual(sample(12000, { path: 'rtc', tcpRtt: 50 }), { path: 'wss' });
  for (let i = 13; i < 18; i++) sample(i * 1000, { jitter: 55, receivedFps: 18 });
  assert.deepEqual(sample(18000, { jitter: 55, receivedFps: 18 }), { bitrate: 1560 });
  // 相同的抖动和较高 RTT 下仍可能流畅播放。媒体到达速度重新跟上采集后，立即探测能否恢复画质。
  for (let i = 19; i < 28; i++) assert.equal(sample(i * 1000, { jitter: 55 }), null);
  assert.deepEqual(sample(28000, { jitter: 55 }), { bitrate: 1872 });
  assert.equal(sample(35000, { drops: 5 }), null);
});

test('WebRTC video fragments restore SDM1 bytes and reject invalid extents', () => {
  const rtc = new RtcMedia({});
  const packet = Uint8Array.from({ length: 20000 }, (_, i) => i % 251);
  const fragment = (start, end) => {
    const bytes = new Uint8Array(8 + end - start),
      view = new DataView(bytes.buffer);
    view.setUint32(0, packet.length);
    view.setUint32(4, start);
    bytes.set(packet.subarray(start, end), 8);
    return bytes.buffer;
  };
  assert.throws(() => rtc.assemble(fragment(1000, 2000)), /Discontinuous/);
  assert.equal(rtc.assemble(fragment(0, 16000)), null);
  assert.deepEqual(new Uint8Array(rtc.assemble(fragment(16000, 20000))), packet);
  assert.throws(() => rtc.assemble(new ArrayBuffer(8)), /Invalid/);
});
