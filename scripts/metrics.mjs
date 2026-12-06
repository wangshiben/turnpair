import { readConfig } from '../src/config.mjs';
import { setTimeout as delay } from 'node:timers/promises';

const config = readConfig();
const seconds = Number(process.argv[2] || 10);
if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300) throw new Error('Duration must be 1–300 seconds');
const url = `${config.tls ? 'https' : 'http'}://127.0.0.1:${config.port}/api/metrics`;
async function sample() {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${config.modelToken}` } });
  if (!response.ok) throw new Error('Metrics request failed');
  return response.json();
}
const first = await sample();
let last = first, peak = first.memory.rss;
for (let i = 0; i < seconds; i++) { await delay(1000); last = await sample(); peak = Math.max(peak, last.memory.rss); }
const wall = last.uptimeSeconds - first.uptimeSeconds;
const cpu = last.cpuMicroseconds.user + last.cpuMicroseconds.system - first.cpuMicroseconds.user - first.cpuMicroseconds.system;
console.log(JSON.stringify({
  scope: 'gateway-process-only', seconds: Number(wall.toFixed(2)), sessions: last.sessions, viewers: last.viewers,
  rssMiB: Number((last.memory.rss / 1048576).toFixed(2)), peakRssMiB: Number((peak / 1048576).toFixed(2)),
  cpuPercentOfOneCore: Number((cpu / (wall * 1e6) * 100).toFixed(2)),
  browserEgressMbps: Number(((last.forwardedBytes - first.forwardedBytes) * 8 / wall / 1e6).toFixed(3)),
}, null, 2));
