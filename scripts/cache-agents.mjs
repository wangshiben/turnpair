import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { fileURLToPath } from 'node:url';

// 这些是上游 legacy-1.2.6 的原始文件，npm 1.2.5 也包含同一版本。流式读取官方归档，按预设 SHA384 校验后只保存所需的两个文件。
async function downloadReleaseAgent(file) {
  const url = `https://github.com/Ylianst/MeshAgent/releases/download/${encodeURIComponent(file.tag)}/${encodeURIComponent(file.filename)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(25_000) });
  if (!response.ok || !response.body) throw new Error('Agent release download failed');
  const chunks = [];
  let size = 0;
  const digest = createHash('sha384');
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > file.size) throw new Error('Agent release exceeded the expected size');
    digest.update(chunk);
    chunks.push(chunk);
  }
  if (size !== file.size || digest.digest('hex') !== file.sha384)
    throw new Error('Agent release checksum mismatch');
  return Buffer.concat(chunks, size);
}

export async function cacheAgents() {
  const meshPath = createRequire(import.meta.url).resolve('meshcentral');
  const manifest = JSON.parse(await fs.readFile(path.join(path.dirname(meshPath), 'agents/agent-defaults.json')));
  const wanted = new Map();
  for (const release of manifest.releases) for (const file of release.files) {
    if (['MeshService64.exe', 'meshagent_x86-64'].includes(file.filename)) wanted.set(`package/agents/${file.filename}`, { ...file, tag: release.tag });
  }
  for (const [name, file] of wanted) {
    file.target = path.resolve('.local/meshcentral-data/agentbuilds', file.tag, file.filename);
    const existing = await fs.readFile(file.target).catch(() => null);
    if (existing && existing.length === file.size && createHash('sha384').update(existing).digest('hex') === file.sha384) wanted.delete(name);
  }
  if (!wanted.size) { console.log('Windows x64 and Linux x64 agents are cached and verified.'); return; }
  // Try the two small official release assets before downloading the full legacy npm archive.
  for (const [name, file] of wanted) {
    let bytes;
    try {
      bytes = await downloadReleaseAgent(file);
    } catch (error) {
      console.log(`Release asset unavailable or invalid (${file.filename}); trying the pinned npm archive.`);
      continue;
    }
    await fs.mkdir(path.dirname(file.target), { recursive: true });
    await fs.writeFile(file.target, bytes, { mode: 0o700 });
    wanted.delete(name);
    console.log(`Cached ${file.filename} (${bytes.length} bytes)`);
  }
  if (!wanted.size) return;
  console.log('Caching remaining x64 agents from the official npm archive (streamed, SHA384 verified)…');
  const response = await fetch('https://registry.npmjs.org/meshcentral/-/meshcentral-1.2.5.tgz', { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Agent archive download failed (${response.status})`);
  const source = Readable.fromWeb(response.body), unzip = createGunzip();
  source.on('error', error => unzip.destroy(error)); source.pipe(unzip);
  let pending = Buffer.alloc(0), remaining = 0, padding = 0, current = null, parts = [];
  download: for await (const chunk of unzip) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length) {
      if (remaining) {
        const count = Math.min(remaining, pending.length);
        if (current) parts.push(Buffer.from(pending.subarray(0, count)));
        pending = pending.subarray(count); remaining -= count;
        if (!remaining && current) {
          const bytes = Buffer.concat(parts);
          if (bytes.length !== current.size || createHash('sha384').update(bytes).digest('hex') !== current.sha384) {
            source.destroy(); throw new Error(`Upstream agent checksum mismatch: ${current.filename}`);
          }
          await fs.mkdir(path.dirname(current.target), { recursive: true });
          await fs.writeFile(current.target, bytes, { mode: 0o700 });
          wanted.delete(`package/agents/${current.filename}`);
          console.log(`Cached ${current.filename} (${bytes.length} bytes)`);
          current = null; parts = [];
          if (!wanted.size) { source.destroy(); break download; }
        }
      } else if (padding) {
        const count = Math.min(padding, pending.length); pending = pending.subarray(count); padding -= count;
      } else {
        if (pending.length < 512) break;
        const header = pending.subarray(0, 512); pending = pending.subarray(512);
        const name = header.subarray(0, 100).toString().split('\0')[0];
        const length = parseInt(header.subarray(124, 136).toString().replace(/\0/g, '').trim() || '0', 8);
        if (!Number.isSafeInteger(length) || length < 0) throw new Error('Invalid official npm tar header');
        remaining = length; padding = (512 - length % 512) % 512;
        current = wanted.get(name) || null;
        if (current && length !== current.size) throw new Error(`Unexpected asset length: ${name}`);
      }
    }
  }
  if (wanted.size) throw new Error(`Required agents missing from pinned npm archive: ${[...wanted.keys()].join(', ')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await cacheAgents();
