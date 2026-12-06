import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { createGateway } from '../src/server.mjs';

async function fixture(t) {
  const requests = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    if (req.url.startsWith('/login')) {
      res.writeHead(302, { Location: '/?view=devices', 'Set-Cookie': ['xid=mesh-session; Path=/; HttpOnly; SameSite=Lax; Secure', 'xid.sig=signature; Domain=internal.example; Path=/; HttpOnly; Secure'] });
      res.end(); return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.end(`<html><head><link href="/style.css"><script src="scripts/mesh.js"></script></head><body>
      <form action=/login></form><script>var domainUrl = '/';var serverPublicNamePort = 'internal.example:8443';</script></body></html>`);
  });
  const wss = new WebSocketServer({ noServer: true });
  upstream.on('upgrade', (req, socket, head) => {
    requests.push({ url: req.url, headers: req.headers });
    wss.handleUpgrade(req, socket, head, peer => peer.on('message', (data, isBinary) => peer.send(data, { binary: isBinary })));
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const upstreamBase = `http://127.0.0.1:${upstream.address().port}`;
  const app = createGateway({ appToken: 'human-secret', modelToken: 'model-secret', streamFps: 5, meshUrl: new URL(upstreamBase) }, { mesh: { close() {} } });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => {
    await app.close();
    for (const peer of wss.clients) peer.terminate();
    wss.close();
    await new Promise(resolve => upstream.close(resolve));
  });
  const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'human-secret' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  return { app, base, cookie, requests, upstreamBase };
}

test('management uses a relative entry, requires a human workbench login and rejects foreign origins', async t => {
  const { base, cookie, requests } = await fixture(t);
  const missing = await fetch(base + '/management/', { redirect: 'manual' });
  assert.equal(missing.status, 302); assert.equal(missing.headers.get('location'), '/');
  const model = await fetch(base + '/management/', { headers: { Authorization: 'Bearer model-secret' } });
  assert.equal(model.status, 403);
  const foreign = await fetch(base + '/management/login', { method: 'POST', headers: { Cookie: cookie, Origin: 'https://other.example' } });
  assert.equal(foreign.status, 403);
  assert.equal(requests.length, 0);
  const me = await fetch(base + '/api/me', { headers: { Cookie: cookie } });
  assert.equal((await me.json()).meshUrl, '/management/');
  const canonical = await fetch(base + '/management?tab=devices', { headers: { Cookie: cookie }, redirect: 'manual' });
  assert.equal(canonical.status, 308);
  assert.equal(canonical.headers.get('location'), '/management/?tab=devices');
});

test('management forwards forms and keeps redirects, browser paths and cookies under the current origin', async t => {
  const { base, cookie, requests, upstreamBase } = await fixture(t);
  const response = await fetch(base + '/management/', { headers: {
    Cookie: `${cookie}; xid=mesh-session`, Authorization: 'Bearer human-secret',
    'X-Forwarded-Host': 'untrusted.example',
  } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('referrer-policy'), 'same-origin');
  const html = await response.text();
  assert.match(html, /href="\/management\/style\.css"/);
  assert.match(html, /src="scripts\/mesh\.js"/);
  assert.match(html, /action=\/management\/login/);
  assert.match(html, /var domainUrl = '\/management\/'/);
  assert.match(html, /serverPublicNamePort = window\.location\.host/);
  assert.match(html, /id="shared-desktop-management-theme"/);
  assert.ok(!html.includes('internal.example'));
  assert.equal(requests[0].headers.cookie, 'xid=mesh-session');
  assert.equal(requests[0].headers.authorization, undefined);
  assert.equal(requests[0].headers['x-forwarded-host'], undefined);
  const submitted = await fetch(base + '/management/login?lang=zh', {
    method: 'POST', headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'username=operator&password=test-password', redirect: 'manual',
  });
  assert.equal(submitted.status, 302);
  assert.equal(submitted.headers.get('location'), '/management/?view=devices');
  for (const value of submitted.headers.getSetCookie()) {
    assert.match(value, /Path=\/management\//);
    assert.doesNotMatch(value, /Domain=/);
    assert.doesNotMatch(value, /Secure/i);
  }
  assert.equal(requests[1].url, '/login?lang=zh');
  assert.equal(requests[1].headers.origin, upstreamBase);
  assert.equal(requests[1].body, 'username=operator&password=test-password');
});

test('management WebSocket forwards binary data through the same prefix and denies unauthenticated upgrades', async t => {
  const { base, cookie, requests } = await fixture(t);
  const url = base.replace('http:', 'ws:') + '/management/control.ashx?test=1';
  const denied = new WebSocket(url);
  denied.on('error', () => {});
  const [response] = await once(denied, 'unexpected-response').then(([, response]) => [response]);
  assert.equal(response.statusCode, 401); response.resume(); denied.terminate();
  const socket = new WebSocket(url, { headers: { Cookie: cookie, Origin: base } });
  socket.on('error', () => {});
  await once(socket, 'open');
  const received = once(socket, 'message');
  const bytes = Buffer.from([0, 255, 127, 1, 2, 3]); socket.send(bytes);
  const [data, binary] = await received;
  assert.equal(binary, true); assert.deepEqual(data, bytes);
  assert.equal(requests[0].url, '/control.ashx?test=1');
  assert.ok(!requests[0].headers.cookie?.includes('desktop_session'));
  const closed = once(socket, 'close');
  const logout = await fetch(base + '/api/logout', { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(logout.status, 200);
  await closed;
});
