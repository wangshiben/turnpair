import test from 'node:test';
import assert from 'node:assert/strict';
import { ResourceSampler, TrafficMeter } from '../src/metrics.mjs';

test('resource rates use elapsed time, support multiple CPU cores and decay at idle', () => {
  let now = 0, cpu = { user: 100_000, system: 20_000 };
  const sampler = new ResourceSampler({ clock: () => now, cpuUsage: () => cpu, memoryUsage: () => ({ rss: 123456 }) });
  assert.equal(sampler.sample().cpuPercentOfOneCore, null);
  now = 2000; cpu = { user: 500_000, system: 120_000 };
  const sample = sampler.sample();
  assert.equal(sample.cpuPercentOfOneCore, 25);
  assert.equal(sample.sampleIntervalMs, 2000);
  assert.equal(sample.memory.rss, 123456);
  now = 3000; cpu = { user: 2_000_000, system: 620_000 };
  assert.equal(sampler.sample().cpuPercentOfOneCore, 200, 'CPU is not capped at one core');
  now = 4000;
  assert.equal(sampler.sample().cpuPercentOfOneCore, 0, 'rates describe the last interval, not lifetime average');
});

test('traffic rates keep directions and cumulative totals separate for each viewer', () => {
  let now = 0;
  const meter = new TrafficMeter(() => now), other = new TrafficMeter(() => now);
  assert.equal(meter.sample('viewer-websocket-payload').toBrowserBytesPerSecond, null);
  meter.toBrowserBytes += 8192; meter.fromBrowserBytes += 256;
  now = 2000;
  const sample = meter.sample('viewer-websocket-payload');
  assert.equal(sample.toBrowserBytesPerSecond, 4096);
  assert.equal(sample.fromBrowserBytesPerSecond, 128);
  assert.equal(sample.toBrowserBytes, 8192);
  assert.equal(other.sample('viewer-websocket-payload').toBrowserBytes, 0);
  now = 3000;
  const idle = meter.sample('viewer-websocket-payload');
  assert.equal(idle.toBrowserBytesPerSecond, 0);
  assert.equal(idle.fromBrowserBytesPerSecond, 0);
  assert.equal(idle.toBrowserBytes, 8192);
});
