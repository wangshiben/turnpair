// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { loadEnv } from '../src/config.mjs';

const meshConfigFile = '.local/meshcentral-data/config.json';
const accountMarker = '.local/meshcentral-data/.account-created';
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function validateDockerAddress(host, bind) {
  if (!host || host.length > 253 || isIP(host) || !host.split('.').every(label => dnsLabel.test(label)))
    throw new Error('RDP_MESH_HOST must be localhost or a valid DNS name, not an IP or URL');
  if (isIP(bind) !== 4 || bind === '0.0.0.0')
    throw new Error('RDP_MESH_BIND must be an explicit IPv4 address, not a wildcard');
  if (!bind.startsWith('127.') && (!host.includes('.') || /(?:^|\.)localhost$/i.test(host)))
    throw new Error('A LAN Mesh listener requires a real DNS name reachable by the agents');
}

export function validateDockerMesh(config, host) {
  const settings = config.settings || {};
  if (settings.cert !== host || settings.port !== 8443)
    throw new Error('Persisted Mesh name/port differs from this deployment; restore the old name or migrate the Agent configuration deliberately');
  if (
    settings.selfUpdate !== false ||
    settings.allowLoginToken !== false ||
    settings.redirPort !== 0 ||
    settings.mpsPort !== 0 ||
    settings.WANonly !== true ||
    settings.exactPorts !== true ||
    Object.entries(settings).some(([key, value]) =>
      ['portbind','agentport','relayport','agentportbind','agentporttls','aliasport','agentaliasport','agentaliasdns','tlsoffload','trustedproxy','plugins'].includes(key.toLowerCase()) &&
      value !== false && value !== undefined && value !== null && value !== 0
    )
  )
    throw new Error('Persisted Mesh config is outside the isolated Docker profile; do not import host settings directly');
}

async function main() {
  if (process.platform !== 'linux') throw new Error('The Docker gateway requires a Linux container');
  if (process.getuid() === 0 || process.geteuid() === 0)
    process.emitWarning('root用户权限，不推荐以root身份执行。', { code: 'RDP_GATEWAY_ROOT' });
  process.umask(0o077);
  const host = process.env.MESH_PUBLIC_HOST || 'localhost';
  validateDockerAddress(host, process.env.RDP_MESH_BIND || '127.0.0.1');
  const meshUrl = new URL('https://' + host + ':8443/').href;
  if (fs.existsSync('.local/local-desktop/meshagent') || fs.existsSync('.local/local-desktop/meshagent.msh'))
    throw new Error('Do not import a host desktop Agent into the gateway volume');
  if (fs.existsSync(meshConfigFile)) validateDockerMesh(JSON.parse(fs.readFileSync(meshConfigFile, 'utf8')), host);

  const fixed = {
    HOST: '0.0.0.0',
    PORT: '3000',
    MESH_PUBLIC_HOST: host,
    MESH_PORT: '8443',
    MESH_URL: meshUrl,
    MESH_CA_FILE: '.local/meshcentral-data/root-cert-public.crt',
    LOCAL_VIRTUAL_DISPLAY: '0',
    VIDEO_BACKEND: 'native',
  };
  Object.assign(process.env, fixed);
  loadEnv();
  for (const name of ['TLS_CERT_FILE', 'TLS_KEY_FILE', 'HTTPS_PORT', 'HTTPS_CERT_FILE', 'HTTPS_KEY_FILE'])
    if (process.env[name])
      throw new Error('Do not configure HTTPS listeners inside this profile; use a trusted host HTTPS reverse proxy');

  const haveConfig = fs.existsSync(meshConfigFile);
  const haveEnv = fs.existsSync('.env');
  const haveAccount = fs.existsSync(accountMarker);
  if (haveAccount && (!haveConfig || !haveEnv))
    throw new Error('Persisted gateway state is incomplete; restore gateway.env and MeshCentral config from one backup');
  if (!haveConfig || !haveEnv || !haveAccount) {
    const result = spawnSync(process.execPath, ['scripts/setup.mjs'], {
      encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 180_000,
    });
    if (result.status !== 0)
      throw new Error('Gateway initialization failed. Check the volume permissions and upstream Agent cache; setup output suppressed to avoid credential leaks');
    console.log('Gateway initialized; private credentials are stored in the gateway volume.');
  }
  validateDockerMesh(JSON.parse(fs.readFileSync(meshConfigFile, 'utf8')), host);
  await import('./start.mjs');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => {
    console.error(error instanceof SyntaxError ? 'Invalid persisted gateway configuration JSON' : error.message);
    process.exitCode = 1;
  });
}
