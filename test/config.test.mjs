import test from 'node:test';
import assert from 'node:assert/strict';
import { readConfig } from '../src/config.mjs';

test('incomplete gateway TLS configuration fails before starting a listener', t => {
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = {
    APP_TOKEN: 'test-human', MODEL_TOKEN: 'test-model', MESH_URL: 'http://localhost/',
    MESH_USERNAME: 'test', MESH_PASSWORD: 'test', MESH_CA_FILE: '', VIDEO_BACKEND: 'native',
    TLS_CERT_FILE: 'certificate-only', TLS_KEY_FILE: '',
  };
  assert.throws(readConfig, /TLS_CERT_FILE and TLS_KEY_FILE/);
  process.env.TLS_CERT_FILE = '';
  process.env.TLS_KEY_FILE = 'key-only';
  assert.throws(readConfig, /TLS_CERT_FILE and TLS_KEY_FILE/);
});
