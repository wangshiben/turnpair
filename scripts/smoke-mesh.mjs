import assert from 'node:assert/strict';
import { readConfig } from '../src/config.mjs';
import { MeshControl } from '../src/mesh.mjs';

const mesh = new MeshControl(readConfig());
try {
  const devices = await mesh.devices();
  const cookies = await mesh.request('authcookie');
  assert.ok(cookies.cookie && cookies.rcookie);
  console.log(`Live MeshCentral control authentication, device listing, relay cookie: OK (${devices.length} devices)`);
} finally { mesh.close(); }
