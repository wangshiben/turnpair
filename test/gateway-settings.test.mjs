// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { once, EventEmitter } from 'node:events';
import { createGateway } from '../src/server.mjs';

const local = 'node//gateway-local';
const other = 'node//unrelated-device';
const operator = { Authorization: 'Bearer human-test' };
const model = { Authorization: 'Bearer model-test' };

async function fixture(file, t, options = {}) {
  const desktops = [];
  const mesh = {
    async devices() {
      return [
        { id: local, online: true },
        { id: other, online: true },
      ];
    },
    close() {},
  };
  const app = createGateway(
    {
      meshUrl: new URL('https://mesh.example.test/'),
      appToken: 'human-test',
      modelToken: 'model-test',
      localDesktopNodeId: local,
      gatewaySettingsFile: file,
      maxSessions: 4,
      streamFps: 5,
      ...options,
    },
    {
      mesh,
      makeDesktop(nodeId) {
        const desktop = Object.assign(new EventEmitter(), {
          nodeId,
          state: 'connecting',
          frame: Object.assign(new EventEmitter(), { reset() {} }),
          async connect() {
            this.state = 'connected';
          },
          input: { keys: new Map(), buttons: new Set(), releaseAll() {} },
          close() {
            this.state = 'disconnected';
            this.emit('state');
          },
        });
        desktops.push(desktop);
        return desktop;
      },
    }
  );
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());
  const base = 'http://127.0.0.1:' + app.server.address().port;
  function req(route, headers = operator, method = 'GET', data) {
    return fetch(base + '/api/' + route, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  }
  return { app, req, desktops };
}

test('auto detection does not connect; hot opt-out closes only the registered local desktop and persists', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-settings-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'desktop-policy.json');
  const { req, app, desktops } = await fixture(file, t);
  assert.deepEqual(await (await req('gateway/settings')).json(), {
    localDesktop: 'auto',
    agentDownloads: false,
    localDesktopConfigured: true,
  });
  const devices = await (await req('devices')).json();
  assert.equal(devices.localDesktopOnline, true);
  assert.equal(desktops.length, 0);
  assert.equal((await req('sessions', model, 'POST', { nodeId: other })).status, 403);
  for (const nodeId of [local, other]) {
    const response = await req('sessions', operator, 'POST', { nodeId });
    assert.equal(response.status, 201, await response.text());
  }

  const off = await req('gateway/settings', operator, 'PUT', { localDesktop: 'off' });
  assert.equal(off.status, 200, await off.text());
  assert.equal(desktops[0].state, 'disconnected');
  assert.equal(desktops[1].state, 'connected');
  assert.equal(app.sessions.size, 1);
  assert.equal((await req('sessions', operator, 'POST', { nodeId: local })).status, 403);
  assert.deepEqual(
    (await (await req('devices')).json()).devices.map((device) => device.id),
    [other]
  );
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).localDesktop, 'off');
  const next = await fixture(file, t);
  assert.equal((await (await next.req('gateway/settings')).json()).localDesktop, 'off');
});

test('settings reject unauthenticated, model, cross-origin, and unknown changes, and corrupt state is fail-closed', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-settings-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'desktop-policy.json');
  await fs.writeFile(file, 'not JSON');
  const { req, desktops } = await fixture(file, t, { localDesktopNodeId: null });
  assert.equal((await req('gateway/settings', {})).status, 401);
  assert.equal((await req('gateway/settings', model, 'PUT', { agentDownloads: true })).status, 403);
  assert.equal(
    (
      await req('gateway/settings', { ...operator, Origin: 'https://different.example.test' }, 'PUT', {
        agentDownloads: true,
      })
    ).status,
    403
  );
  assert.equal(
    (
      await req('gateway/settings', { ...operator, 'Content-Type': 'text/plain' }, 'PUT', {
        agentDownloads: true,
      })
    ).status,
    415
  );
  assert.equal(
    (await req('gateway/settings', operator, 'PUT', { configFile: '/tmp/untrusted.json' })).status,
    400
  );
  assert.equal((await req('gateway/settings', operator, 'PUT', { localDesktop: 'force' })).status, 400);
  assert.deepEqual(await (await req('gateway/settings')).json(), {
    localDesktop: 'off',
    agentDownloads: false,
    localDesktopConfigured: false,
  });
  assert.equal(desktops.length, 0);
});
