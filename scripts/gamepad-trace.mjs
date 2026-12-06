import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
const directory = '.local/gamepad-trace', command = process.argv[2] || 'status';
await fs.mkdir(directory, { recursive: true, mode: 0o700 });
if (command === 'arm') {
  const now = Date.now();
  // 手柄连接后才开始限时记录，避免等待机器或隧道上线的时间占用采样窗口。
  const state = process.argv.includes('--now')
    ? { id: randomUUID(), armedAt: now, startedAt: now, until: now + 7200000 }
    : { id: randomUUID(), armedAt: now, waitUntil: now + 86400000, durationMs: 7200000 };
  await fs.writeFile(directory + '/armed.next', JSON.stringify(state) + '\n', { mode: 0o600 });
  await fs.rename(directory + '/armed.next', directory + '/armed.json');
  console.log(JSON.stringify({ ...state, file: directory + '/' + state.id + '.jsonl', limitMiB: 64 }));
} else if (command === 'stop') {
  await fs.rm(directory + '/armed.json', { force: true }); console.log('Capture stopped');
} else if (command === 'status') {
  try { const state = JSON.parse(await fs.readFile(directory + '/armed.json', 'utf8'));
    console.log(JSON.stringify({ ...state, active: Date.now() < state.until, pending: !state.until && Date.now() < state.waitUntil }));
  } catch { console.log('Capture is not armed'); }
} else throw Error('Use arm, status, or stop');
