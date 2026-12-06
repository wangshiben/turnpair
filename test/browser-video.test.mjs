import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserVideo } from '../public/video.js';

test('stopping during native startup deletes the late lease without activating the viewer', async t => {
  const originals = new Map(['VideoDecoder', 'HTMLCanvasElement', 'isSecureContext'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  globalThis.VideoDecoder = class {};
  globalThis.HTMLCanvasElement = class { captureStream() {} };
  globalThis.isSecureContext = true;
  t.after(() => { for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  } });
  let respond, started = 0;
  const deleted = [];
  const video = new BrowserVideo({ element: { pause() {} }, onStop() {}, onReady() { started++; },
    api: async (path, options) => {
      if (!options) return { backend: 'native' };
      if (options.method === 'POST') return new Promise(resolve => { respond = resolve; });
      if (options.method === 'DELETE') deleted.push(path);
    },
  });
  const start = video.start('session');
  await new Promise(setImmediate);
  assert.equal(typeof respond, 'function');
  await video.stop();
  respond({ id: 'late-lease', transport: 'WSS / H.264' });
  await start;
  assert.deepEqual(deleted, ['/sessions/session/video/late-lease']);
  assert.equal(video.active, false);
  assert.equal(video.id, null);
  assert.equal(started, 0);
});
