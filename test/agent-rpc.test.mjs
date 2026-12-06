import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { AgentRPC, clipboardReadScript, fileDirectoryScript, fileLeaseScript } from '../src/agent-rpc.mjs';

function fixture(t, modules = {}, process = { platform: 'win32', env: {} }) {
  const mesh = new EventEmitter();
  const nodeId = 'node//test';
  const handlers = [];
  const replies = [];
  let installations = 0;
  const agent = {
    AddCommandHandler(handler) {
      handlers.push(handler);
    },
    SendCommand(message) {
      replies.push(message);
      mesh.emit('agentMessage', { ...message, nodeid: nodeId });
    },
  };
  const context = vm.createContext({
    global: {},
    process,
    Buffer,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    require(name) {
      if (name === 'MeshAgent') return agent;
      if (Object.hasOwn(modules, name)) return modules[name];
      throw new Error(`Unexpected remote module: ${name}`);
    },
  });
  mesh.agentConsole = async (target, source) => {
    assert.equal(target, nodeId);
    installations++;
    vm.runInContext(source, context);
  };
  mesh.send = (command) => {
    for (const handler of handlers) handler({ ...command, rights: 24, sessionid: 'control-session' });
  };
  const rpc = new AgentRPC(mesh);
  t.after(() => rpc.close());
  return {
    call: (source, args) => rpc.call(nodeId, source, args),
    replies,
    installations: () => installations,
  };
}

test('remote declarations cannot overwrite RPC identity or completion, including cached asynchronous calls', async (t) => {
  const remote = fixture(t);
  const source = `var id = 'business-id', requestId = 'business-request', sessionId = 'business-session';
    var finished = true, agent = null;
    setTimeout(function () { done(a.value); done('duplicate'); }, 0);`;
  assert.equal(await remote.call(source, { value: 'first' }), 'first');
  assert.equal(await remote.call(source, { value: 'second' }), 'second');
  assert.equal(remote.installations(), 1);
  const completed = remote.replies.filter((reply) => reply.type === 'shared-desktop-rpc');
  assert.equal(completed.length, 2);
  for (const reply of completed) {
    assert.match(reply.id, /^[a-f0-9-]{36}$/);
    assert.equal(reply.sessionid, 'control-session');
  }
  assert.notEqual(completed[0].id, completed[1].id);
});

test('remote exceptions still reject the matching RPC after scope isolation', async (t) => {
  const remote = fixture(t);
  await assert.rejects(remote.call("var id = 'local'; throw new Error('remote failure');", {}), {
    code: 'remote_operation_failed',
    message: 'Error: remote failure',
  });
});

test('serialized clipboard and directory functions execute with explicit arguments', async (t) => {
  const created = [];
  const remote = fixture(
    t,
    {
      clipboard: { dispatchRead: async () => '远端 clipboard' },
      fs: {
        existsSync: (directory) => directory === 'C:/Users/Public',
        mkdirSync: (directory) => created.push(directory),
      },
    },
    { platform: 'win32', env: { PUBLIC: 'C:\\Users\\Public' } }
  );
  const clipboard = await remote.call(clipboardReadScript, {});
  assert.equal(clipboard.text, '远端 clipboard');
  const directory = await remote.call(fileDirectoryScript, {});
  assert.equal(directory.path, 'C:/Users/Public/Downloads/SharedDesktop');
  assert.deepEqual(created, ['C:/Users/Public/Downloads', 'C:/Users/Public/Downloads/SharedDesktop']);
});

test('serialized upload leases reserve, rename collisions and release the timer', async (t) => {
  const existing = new Set(['/files/report.txt']);
  const renamed = [];
  const remote = fixture(t, {
    fs: {
      existsSync: (name) => existing.has(name),
      statSync: () => ({ size: 12 }),
      renameSync(from, to) {
        renamed.push([from, to]);
      },
    },
  });
  const args = { directory: '/files', temporary: '.upload.part', name: 'report.txt', size: 12 };
  await remote.call(fileLeaseScript, { ...args, operation: 'reserve' });
  try {
    const completed = await remote.call(fileLeaseScript, { ...args, operation: 'finish' });
    assert.equal(completed.name, 'report (1).txt');
    assert.equal(completed.size, 12);
    assert.deepEqual(renamed, [['/files/.upload.part', '/files/report (1).txt']]);
  } finally {
    await remote.call(fileLeaseScript, { ...args, operation: 'remove' });
  }
});
