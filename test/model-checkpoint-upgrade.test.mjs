import assert from 'node:assert/strict';
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ModelCheckpoints } from '../src/model-checkpoints.mjs';

test('checkpoint upgrade reads a configured previous domain and never revives a completed run', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turnpair-checkpoints-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'model.json'), secret = 'test-secret';
  const nodeId = 'node-test', domain = 'previous-release/checkpoints/v1';
  const old = { id: 'old-run', actorId: 'user-test', prompt: 'old prompt', calls: [], output: '', pendingId: null };
  const key = createHash('sha256').update(domain + '\0').update(secret).digest();
  const oldDir = path.join(dir, 'model-checkpoints');
  const oldFile = path.join(oldDir, createHmac('sha256', key).update(nodeId).digest('hex') + '.bin');
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(nodeId));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(old), 'utf8'), cipher.final()]);
  const oldBytes = Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
  fs.mkdirSync(oldDir);
  fs.writeFileSync(oldFile, oldBytes);

  const clean = new ModelCheckpoints(config, secret);
  const upgraded = new ModelCheckpoints(config, secret, { previousDomain: domain });
  assert.equal(clean.read(nodeId), null);
  assert.deepEqual(upgraded.read(nodeId), old);
  assert.equal(upgraded.read('another-node'), null);

  const run = { id: 'new-run', actor: { id: 'user-test' }, prompt: 'new prompt', calls: [],
    output: '', session: { desktop: { nodeId } } };
  upgraded.save(run);
  assert.equal(clean.read(nodeId).id, run.id);
  assert.equal(upgraded.read(nodeId).id, run.id);
  assert.deepEqual(fs.readFileSync(oldFile), oldBytes);
  upgraded.remove({ ...run, id: old.id });
  assert.equal(upgraded.read(nodeId).id, run.id);
  upgraded.remove(run);
  assert.equal(upgraded.read(nodeId), null);
  assert.equal(fs.existsSync(oldFile), false);

  fs.writeFileSync(oldFile, oldBytes);
  upgraded.remove({ ...run, id: old.id });
  assert.equal(upgraded.read(nodeId), null);
});
