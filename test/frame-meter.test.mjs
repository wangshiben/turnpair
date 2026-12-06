import test from 'node:test';
import assert from 'node:assert/strict';
import { FrameRateMeter, readFrameMarker, VideoStatsMeter, LatestImageQueue } from '../public/frame-meter.js';

function marker(frame) {
  const pixels = new Uint8ClampedArray(32 * 32 * 4);
  const gray = frame ^ (frame >> 1);
  for (let bit = 0; bit < 16; bit++) {
    const white = ((gray >> (bit % 8)) & 1) ^ Number(bit >= 8);
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      const offset = (((bit >> 2) * 8 + y) * 32 + (bit % 4) * 8 + x) * 4;
      pixels.fill(white ? 245 : 10, offset, offset + 3); pixels[offset + 3] = 255;
    }
  }
  return pixels;
}

test('rolling frame rates warm up, decay to zero on an idle desktop, and reset after pauses', () => {
  const meter = new FrameRateMeter(0);
  for (let at = 50; at <= 1000; at += 50) meter.mark(at);
  assert.equal(meter.rate(400), null);
  assert.equal(meter.rate(1000), 20);
  assert.equal(meter.rate(1500), 10);
  assert.equal(meter.rate(2001), 0);
  meter.reset(5000);
  assert.equal(meter.rate(5010), null);
  for (let at = 5020; at <= 6000; at += 20) meter.mark(at);
  assert.equal(meter.rate(6000), 50);
  assert.ok(meter.times.length <= 50);
});

test('frame markers survive compression contrast and wrap correctly through all 256 sequence numbers', () => {
  for (let frame = 0; frame < 256; frame++) assert.equal(readFrameMarker(marker(frame)), frame);
  assert.equal(readFrameMarker(marker(0)), 0);
});

test('frame markers reject obscured, incomplete and ambiguous images', () => {
  assert.equal(readFrameMarker(new Uint8ClampedArray(32 * 32 * 4)), null);
  assert.equal(readFrameMarker(new Uint8ClampedArray(16)), null);
  assert.equal(readFrameMarker(null), null);
  const corrupt = marker(53), offset = (4 * 32 + 4) * 4;
  corrupt.fill(corrupt[offset] > 200 ? 0 : 255, offset, offset + 3);
  assert.equal(readFrameMarker(corrupt), null);
  const ambiguous = marker(53); ambiguous.fill(120, offset, offset + 3);
  assert.equal(readFrameMarker(ambiguous), null);
});

test('video rates use decoded/playback counter deltas and exclude dropped frames', () => {
  const meter = new VideoStatsMeter();
  const inbound = { framesReceived: 100, framesDecoded: 90, bytesReceived: 1000,
    totalDecodeTime: 0.2, jitterBufferDelay: 0.9, jitterBufferEmittedCount: 90 };
  assert.equal(meter.sample(1000, inbound, { totalVideoFrames: 80, droppedVideoFrames: 4 }).playbackFps, null);
  const sample = meter.sample(3000, { framesReceived: 220, framesDecoded: 210, bytesReceived: 401000,
    totalDecodeTime: 0.44, jitterBufferDelay: 2.1, jitterBufferEmittedCount: 210 },
  { totalVideoFrames: 200, droppedVideoFrames: 10 });
  assert.equal(sample.receivedFps, 60); assert.equal(sample.decodedFps, 60);
  assert.equal(sample.playbackFps, 57); assert.equal(sample.droppedPercent, 5);
  assert.equal(sample.bytesPerSecond, 200000); assert.equal(sample.decodeMs, 2);
  assert.ok(Math.abs(sample.jitterBufferMs - 10) < 0.00001);
});

test('video counter resets and missing playback APIs do not produce bogus rates', () => {
  const meter = new VideoStatsMeter();
  meter.sample(1000, { framesDecoded: 100 }, { totalVideoFrames: 100, droppedVideoFrames: 10 });
  const reset = meter.sample(2000, { framesDecoded: 5 }, { totalVideoFrames: 5, droppedVideoFrames: 0 });
  assert.equal(reset.decodedFps, null); assert.equal(reset.playbackFps, null);
  const missing = meter.sample(3000, { framesDecoded: 65 });
  assert.equal(missing.decodedFps, 60); assert.equal(missing.receivedFps, null); assert.equal(missing.playbackFps, null);
});

const flush = () => new Promise(resolve => setImmediate(resolve));
const entry = (id, size = 1) => ({ id, size });
test('slow image decoding skips obsolete batches and paints a fresh baseline before new deltas', async () => {
  let now = 0, finish, resets = 0;
  const painted = [];
  const queue = new LatestImageQueue({ clock: () => now, resync: () => resets++,
    apply: async (data, valid) => {
      if (data.id === 'old') await new Promise(resolve => { finish = resolve; });
      if (valid()) painted.push(data.id);
    } });
  queue.push(entry('old'));
  now = 101; queue.push(entry('old-delta'));
  assert.equal(resets, 1); assert.equal(queue.pending.length, 0);
  queue.push(entry('ignored-until-reset')); assert.equal(resets, 1);
  queue.reset(); queue.push(entry('baseline', 2 * 1024 * 1024)); queue.push(entry('new-delta'));
  finish(); await flush();
  assert.deepEqual(painted, ['baseline', 'new-delta']);
  assert.equal(resets, 1, 'a fresh baseline may be larger than the delta queue budget');
});

test('image queue bounds pending bytes and resumes only after an explicit baseline reset', async () => {
  let finish, resets = 0;
  const painted = [];
  const queue = new LatestImageQueue({ maxBytes: 10, resync: () => resets++,
    apply: async (data, valid) => {
      if (data.id === 'slow') await new Promise(resolve => { finish = resolve; });
      if (valid()) painted.push(data.id);
    } });
  queue.push(entry('slow')); queue.push(entry('large-delta', 11));
  assert.equal(resets, 1); assert.equal(queue.bytes, 0);
  queue.pause(); queue.reset(); queue.push(entry('video-ignored'));
  queue.resume(); queue.push(entry('pre-baseline-ignored'));
  queue.reset(); queue.push(entry('current'));
  finish(); await flush();
  assert.deepEqual(painted, ['current']);
});

test('a stale decode error cannot invalidate a newer baseline', async () => {
  let fail, resets = 0; const painted = [];
  const queue = new LatestImageQueue({ resync: () => resets++, apply: async data => {
    if (data.id === 'old') await new Promise((resolve, reject) => { fail = reject; });
    painted.push(data.id);
  } });
  queue.push(entry('old')); queue.reset(); queue.push(entry('baseline'));
  fail(new Error('old decoder closed')); await flush();
  assert.deepEqual(painted, ['baseline']); assert.equal(resets, 0);
});
