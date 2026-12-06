import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(`${dir}/${entry.name}`) : /\.(m?js)$/.test(entry.name) ? [`${dir}/${entry.name}`] : []);
}
for (const file of ['src', 'scripts', 'test', 'public'].flatMap(walk)) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (result.status !== 0) { console.error(result.stderr); process.exit(1); }
}
console.log('JavaScript syntax checks passed.');
