import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { validateDockerAddress, validateDockerMesh } from '../scripts/docker-entrypoint.mjs';

test('Docker entrypoint warns as root and still processes configuration', () => {
  const main = fileURLToPath(new URL('../scripts/docker-entrypoint.mjs', import.meta.url));
  for (const [uid, euid, gid] of [[0, 0, 0], [0, 1000, 1000], [1000, 0, 1000], [1000, 1000, 1000], [1201, 1201, 0]]) {
    // Simulate Linux identities while executing the real entrypoint on any test host.
    const preload = 'data:text/javascript,' + encodeURIComponent(`
      Object.defineProperty(process, 'platform', { value: 'linux' });
      Object.defineProperty(process, 'getuid', { value: () => ${uid} });
      Object.defineProperty(process, 'geteuid', { value: () => ${euid} });
      Object.defineProperty(process, 'getgid', { value: () => ${gid} });
    `);
    const result = spawnSync(process.execPath, ['--import', preload, main], {
      env: { ...process.env, NODE_OPTIONS: '', NODE_NO_WARNINGS: '', MESH_PUBLIC_HOST: 'not a DNS name' },
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /valid DNS name/);
    const warning = /\[RDP_GATEWAY_ROOT\] Warning: root用户权限，不推荐以root身份执行。/;
    if (uid === 0 || euid === 0) assert.match(result.stderr, warning);
    else assert.doesNotMatch(result.stderr, /RDP_GATEWAY_ROOT/);
  }
});

test('Docker Mesh publication is specific and requires a reachable DNS identity on LAN', () => {
  assert.doesNotThrow(() => validateDockerAddress('localhost', '127.0.0.1'));
  assert.doesNotThrow(() => validateDockerAddress('mesh.example.test', '192.0.2.10'));
  assert.throws(() => validateDockerAddress('localhost', '192.0.2.10'), /DNS name/);
  assert.throws(() => validateDockerAddress('localhost', '0.0.0.0'), /wildcard/);
  assert.throws(() => validateDockerAddress('https://mesh.example.test/', '127.0.0.1'), /DNS name/);
  assert.throws(() => validateDockerAddress('192.0.2.10', '127.0.0.1'), /not an IP/);
});

test('Docker guard does not silently migrate persisted Mesh identity or import auxiliary listeners', () => {
  const settings = {
    cert: 'mesh.example.test', port: 8443, selfUpdate: false, allowLoginToken: false,
    redirPort: 0, mpsPort: 0, WANonly: true, exactPorts: true,
  };
  assert.doesNotThrow(() => validateDockerMesh({ settings }, 'mesh.example.test'));
  assert.throws(() => validateDockerMesh({ settings }, 'different.example.test'), /Persisted Mesh name/);
  assert.throws(() => validateDockerMesh({ settings: { ...settings, port: 9443 } }, settings.cert), /Persisted Mesh name/);
  for (const option of [{ selfUpdate: true }, { agentPort: 4433 }, { portBind: '127.0.0.1' }, { plugins: { enabled: true } }])
    assert.throws(() => validateDockerMesh({ settings: { ...settings, ...option } }, settings.cert), /outside the isolated/);
});
