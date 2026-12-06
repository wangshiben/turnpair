import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createGateway } from '../src/server.mjs';

test('browser login survives gateway restart, logout stays revoked, APP_TOKEN rotation revokes old cookies', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'rdp-logins-'));
  const file = path.join(directory, 'sessions.json');
  let app;
  t.after(async () => { if (app) await app.close(); await fs.rm(directory, { recursive: true, force: true }); });
  async function start(appToken = 'human-secret') {
    if (app) { await app.close(); app = null; }
    app = createGateway({ appToken, modelToken: 'model-secret', loginSessionFile: file, streamFps: 5, meshUrl: new URL('https://mesh.example/') }, {
      mesh: { close() {} },
    });
    app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
    return `http://127.0.0.1:${app.server.address().port}`;
  }
  let base = await start();
  const login = async token => fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
  const response = await login('human-secret');
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const who = () => fetch(base + '/api/me', { headers: { Cookie: cookie } });
  const before = await who(); assert.equal(before.status, 200);
  const actor = (await before.json()).id;
  assert.equal(typeof actor, 'string');
  const contents = await fs.readFile(file, 'utf8');
  assert.ok(!contents.includes(cookie.split('=')[1]), 'the bearer cookie is not stored in plaintext');
  if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  base = await start();
  const after = await who(); assert.equal(after.status, 200);
  assert.equal((await after.json()).id, actor, 'identity survives a new gateway instance');
  const logout = await fetch(base + '/api/logout', { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(logout.status, 200);
  base = await start();
  assert.equal((await who()).status, 401, 'logged-out cookie stays revoked after restart');
  const second = await login('human-secret');
  const otherCookie = second.headers.get('set-cookie').split(';')[0];
  base = await start('rotated-human-secret');
  assert.equal((await fetch(base + '/api/me', { headers: { Cookie: otherCookie } })).status, 401);
});
