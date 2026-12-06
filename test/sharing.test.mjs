import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import vm from 'node:vm';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket, { WebSocketServer } from 'ws';
import { AgentRPC, clipboardReadScript, clipboardWriteScript, fileDirectoryScript, fileLeaseScript } from '../src/agent-rpc.mjs';
import { DesktopSharing, validFilename } from '../src/desktop-sharing.mjs';
import { MeshFiles } from '../src/mesh-files.mjs';

const actor = { role: 'human', id: 'human' };
function fixture() {
  const mesh = new EventEmitter(), calls = [], chunks = []; let clipboard = 'remote', cancelCount = 0, closed = 0;
  const session = { id: 's', generation: 1, owner: 'human', desktop: { nodeId: 'node//test', state: 'connected' },
    check(a, g) { if (this.owner !== a.role || a.id !== 'human' || g !== this.generation || this.desktop.state !== 'connected') throw Object.assign(new Error('control changed'), { status: 409 }); } };
  const rpc = { async call(nodeId, source, args, signal) {
    signal?.throwIfAborted(); calls.push({ source, args });
    if (source === clipboardReadScript) return { text: clipboard };
    if (source === clipboardWriteScript) { clipboard = args.text; return { ok: true }; }
    if (source === fileDirectoryScript) return { path: '/home/user/Downloads/SharedDesktop', uid: 1000, gid: 1000 };
    if (source === fileLeaseScript) return args.operation === 'finish' ? { name: args.name, size: args.size } : { ok: true };
  }, close() {} };
  const files = { async connect() {}, async list() { return [{ n: 'safe.txt', t: 3, s: 12 }, { n: '../bad', t: 3 }, { n: '.sd-temp.part', t: 3 }, { n: 'directory', t: 2 }]; },
    async uploadStart() {}, async uploadChunk(chunk) { chunks.push(Buffer.from(chunk)); await delay(1); }, async uploadDone() {}, async cancelUpload() { cancelCount++; }, close() { closed++; } };
  const sharing = new DesktopSharing({ maxFileBytes: 1024 ** 2 }, mesh, { rpc, makeFiles: () => files });
  return { sharing, session, mesh, calls, chunks, files, cancelCount: () => cancelCount, closed: () => closed };
}

test('filenames reject traversal, ADS, device names, hidden staging names and oversized names', () => {
  for (const name of ['../x', 'a/b', 'C:\\evil', 'x:stream', 'CON.txt', 'nul', 'COM1.log', '.sd-foo.part', '.', '..', 'a\0b', 'a\nb', 'trailing.', 'trailing ', '文'.repeat(61)]) assert.throws(() => validFilename(name), { status: 400 }, name);
  for (const name of ['中文 😀.txt', 'a (1).zip', 'file.tar.gz']) assert.equal(validFilename(name), name);
});

test('clipboard is bounded, text only and gated by controlling human and generation', async t => {
  const f = fixture(); t.after(() => f.sharing.close());
  assert.deepEqual(await f.sharing.clipboard(f.session, actor, 1), { text: 'remote' });
  await f.sharing.clipboard(f.session, actor, 1, '中文\n🖱️');
  assert.deepEqual(await f.sharing.clipboard(f.session, actor, 1), { text: '中文\n🖱️' });
  await f.sharing.clipboard(f.session, actor, 1, '');
  assert.deepEqual(await f.sharing.clipboard(f.session, actor, 1), { text: '' });
  for (const text of [null, 1, 'a\0b', '文'.repeat(12000)]) await assert.rejects(f.sharing.clipboard(f.session, actor, 1, text), { status: 400 });
  await assert.rejects(f.sharing.clipboard(f.session, { role: 'model' }, 1), { status: 403 });
  await assert.rejects(f.sharing.clipboard(f.session, actor, 0), { status: 409 });
  assert.equal(f.sharing.active.size, 0);
});

test('uploads stream in bounded chunks, finalize after exact length, and clean partials on cancellation/handoff', async t => {
  const f = fixture(); t.after(() => f.sharing.close());
  const payload = randomBytes(300000);
  const result = await f.sharing.upload(f.session, actor, 1, '中文.bin', payload.length, Readable.from([payload]));
  assert.equal(result.size, payload.length); assert.deepEqual(Buffer.concat(f.chunks), payload);
  assert.ok(f.chunks.every(c => c.length <= 65536));
  assert.ok(f.calls.some(c => c.args?.operation === 'finish' && c.args.uid === 1000));
  assert.equal(f.cancelCount(), 0);
  await f.sharing.upload(f.session, actor, 1, 'empty', 0, Readable.from([]));
  await assert.rejects(f.sharing.upload(f.session, actor, 1, 'bad', 10, Readable.from([Buffer.alloc(9)])), { status: 400 });
  await delay(0); assert.ok(f.calls.some(c => c.args?.operation === 'remove'));
  const finished = f.calls.filter(c => c.args?.operation === 'finish').length;
  const stream = Readable.from((async function* () { yield Buffer.alloc(100); f.session.generation++; f.sharing.sessionChanged(f.session); yield Buffer.alloc(100); })());
  await assert.rejects(f.sharing.upload(f.session, actor, 1, 'cancelled', 200, stream), { status: 409 });
  assert.equal(f.calls.filter(c => c.args?.operation === 'finish').length, finished);
  assert.equal(f.sharing.active.size, 0); assert.ok(f.cancelCount() >= 2);
  await assert.rejects(f.sharing.upload(f.session, actor, 2, '../escape', 1, Readable.from([])), { status: 400 });
  await assert.rejects(f.sharing.upload(f.session, actor, 2, 'large', 1024 ** 3, Readable.from([])), { status: 413 });
});

test('listing only exposes completed files with safe names', async t => {
  const f = fixture(); t.after(() => f.sharing.close());
  const result = await f.sharing.list(f.session, actor, 1);
  assert.deepEqual(result.files.map(f => f.name), ['safe.txt']);
});

test('Agent RPC sends arguments outside console logs, targets responses and releases aborted calls', async t => {
  const mesh = new EventEmitter(), consoleSources = [], commands = [];
  mesh.agentConsole = async (nodeId, source) => {
    consoleSources.push(source);
    vm.runInNewContext(source, { global: {}, require: () => ({
      AddCommandHandler() {},
      SendCommand: message => mesh.emit('agentMessage', { ...message, nodeid: nodeId }),
    }) });
  };
  mesh.send = command => { commands.push(command); queueMicrotask(() => mesh.emit('agentMessage', { ...command, value: { ok: true } })); };
  const rpc = new AgentRPC(mesh); t.after(() => rpc.close());
  assert.deepEqual(await rpc.call('node//test', clipboardWriteScript, { text: 'private-clipboard-marker' }), { ok: true });
  assert.ok(!consoleSources.join('').includes('private-clipboard-marker'));
  assert.ok(!consoleSources.join('').includes(Buffer.from('private-clipboard-marker').toString('base64')));
  assert.equal(commands[0].args.text, 'private-clipboard-marker');
  mesh.send = () => {};
  const controller = new AbortController(), pending = rpc.call('node//test', clipboardReadScript, {}, controller.signal);
  controller.abort(new Error('cancelled')); await assert.rejects(pending, /cancelled/); assert.equal(rpc.pending.size, 0);
});

test('Agent RPC isolates business variables from reply routing and completes only once', async t => {
  const mesh = new EventEmitter(), handlers = [], replies = [];
  const context = vm.createContext({ global: {}, setTimeout, require: () => ({
    AddCommandHandler: handler => handlers.push(handler),
    SendCommand(message) {
      replies.push(message);
      mesh.emit('agentMessage', { ...message, nodeid: 'node//test' });
    },
  }) });
  mesh.agentConsole = async (nodeId, source) => vm.runInContext(source, context);
  mesh.send = command => {
    for (const handler of handlers) {
      handler({ ...command, rights: 0, sessionid: 'unauthorized' });
      handler({ ...command, rights: 24, sessionid: 'control-session' });
    }
  };
  const rpc = new AgentRPC(mesh);
  t.after(() => rpc.close());
  const source = `var id = 'local-job', sessionid = 'local-session', finished = true;
    setTimeout(function() { done({ value: a.value }); done(null, 'duplicate'); }, 0);`;
  for (const value of [1, 2]) {
    const result = await rpc.call('node//test', source, { value });
    assert.equal(result.value, value);
  }
  const completed = replies.filter(message => message.type === 'shared-desktop-rpc');
  assert.equal(completed.length, 2);
  assert.ok(completed.every(message => message.sessionid === 'control-session'));
  assert.notEqual(completed[0].id, completed[1].id);
  assert.equal(handlers.length, 1);
  assert.equal(rpc.pending.size, 0);
});

test('native file tunnel escapes zero and brace payloads, handles empty files and streams download without JSON decoding', { timeout: 10000 }, async t => {
  const server = http.createServer(), wss = new WebSocketServer({ server }), controls = [], received = [];
  const download = Buffer.from('{"this":"is file content, not a control frame"}\0中文'); let uploaded = Buffer.alloc(0);
  wss.on('connection', ws => {
    let protocol = 0, uploading = false;
    ws.send('c');
    ws.on('message', (data, binary) => {
      if (!protocol && data.toString() === '5') { protocol = 5; return; }
      if (!protocol && data.toString() === '10') { protocol = 10; ws.send(JSON.stringify({ op: 'ok', size: download.length })); ws.send(download); return; }
      if (uploading && binary) {
        assert.equal(data[0], 0); received.push(data.subarray(1)); ws.send(JSON.stringify({ action: 'uploadack', reqid: 1 })); return;
      }
      const v = JSON.parse(data.toString());
      if (v.action === 'upload') { uploading = true; ws.send(Buffer.from(JSON.stringify({ action: 'uploadstart', reqid: 1 }))); }
      if (v.action === 'uploaddone') { uploading = false; uploaded = Buffer.concat(received); ws.send(Buffer.from(JSON.stringify({ action: 'uploaddone', reqid: 1 }))); }
      if (v.action === 'ls') ws.send(Buffer.from(JSON.stringify({ path: v.path, dir: [], reqid: 1 })));
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = new URL(`http://127.0.0.1:${server.address().port}/`);
  const mesh = { async request() { return { cookie: 'cookie', rcookie: 'rcookie' }; }, url(p) { const u = new URL(p, base); u.protocol = 'ws:'; return u; }, options() { return {}; }, send(v) { controls.push(v); } };
  t.after(async () => { for (const ws of wss.clients) ws.terminate(); wss.close(); await new Promise(r => server.close(r)); });
  const files = new MeshFiles(mesh, 'node//test', { meshUrl: base });
  try {
    await files.connect(); assert.deepEqual(await files.list('/tmp/receiving'), []);
    await files.uploadStart('/tmp/receiving', '.sd-test.part');
    await files.uploadChunk(Buffer.from([0, 1, 2])); await files.uploadChunk(Buffer.from('{start}')); await files.uploadDone();
    assert.deepEqual(uploaded, Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from('{start}')]));
  } finally { files.close(); }
  const down = new MeshFiles(mesh, 'node//test', { meshUrl: base });
  try { await down.connect(10, { file: '/tmp/receiving/file' }); assert.equal((await down.expect()).size, download.length); assert.deepEqual(await down.next(), download); }
  finally { down.close(); }
  assert.equal(controls[0].usage, 5); assert.equal(controls[1].usage, 10);
});
