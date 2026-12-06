import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { WindowsFrameProbe, windowsProbeStartScript, windowsProbeStopScript } from '../src/windows-frame-probe.mjs';

const prefix = 'SHARED_DESKTOP_FRAME_PROBE ';
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'windows-frame-probe-'));
  const binary = Buffer.alloc(128); binary.write('MZ');
  await fs.writeFile(path.join(directory, 'SharedDesktopFrameProbe.exe'), binary);
  const mesh = new EventEmitter(); mesh.commands = [];
  mesh.connect = async () => {};
  mesh.agentConsole = async (nodeId, source) => { mesh.commands.push({ nodeId, source }); };
  const probe = new WindowsFrameProbe({ releaseDirectory: directory }, mesh);
  const session = { id: 'test-session', owner: 'human', desktop: { platform: 'win32', nodeId: 'node//windows', state: 'connected', frame: { canvas: { width: 1920, height: 1080 } } } };
  t.after(async () => { probe.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const message = (data, nodeid = session.desktop.nodeId) => mesh.emit('agentConsole', { nodeid, value: prefix + JSON.stringify({ id: probe.current.id, ...data }) });
  return { mesh, probe, session, message };
}

test('Windows source samples are bound to the node and test, with complete results retained after process exit', async t => {
  const { mesh, probe, session, message } = await fixture(t);
  const started = await probe.start(session);
  assert.equal(started.state, 'starting');
  assert.equal(mesh.commands.length, 1);
  await assert.rejects(probe.start(session), { code: 'probe_busy' });
  message({ type: 'ready', marker: {x:64,y:128,size:32}, screenRefreshHz:120 }, 'node//other');
  message({ id: randomUUID(), type: 'ready', marker: {x:64,y:128,size:32} });
  assert.equal(probe.status(session).state, 'starting');
  message({ type: 'ready', marker: {x:64,y:128,size:32}, screenRefreshHz:120 });
  assert.equal(probe.status(session).state, 'running');
  assert.equal(probe.status(session).screenRefreshHz, 120);
  message({ type: 'sample', fps:60, averageFps:59.8, frames:60 });
  assert.equal(probe.status(session).sourceFps, 60);
  message({ type: 'sample', fps:5000, averageFps:59.8, frames:60 });
  assert.equal(probe.status(session).sourceFps, 60);
  message({ type: 'complete', fps:59.9, averageFps:59.9, frames:899 });
  message({ type: 'closed', code:0 });
  assert.equal(probe.status(session).state, 'complete');
  assert.equal(probe.status(session).sourceAverageFps, 59.9);
  assert.equal(probe.current.live, false);
});

test('Windows tests require a human, stop cleanly, and recover after a launch error', async t => {
  const { mesh, probe, session, message } = await fixture(t);
  session.owner = 'model';
  await assert.rejects(probe.start(session), { code: 'probe_requires_human' });
  session.owner = 'human';
  await probe.start(session);
  message({ type:'error',message:'No interactive Windows user is logged in' });
  assert.equal(probe.status(session).state,'error');
  await probe.start(session);
  probe.stop('other-session');
  assert.equal(probe.status(session).state,'starting');
  probe.stop(session.id);
  assert.equal(probe.status(session).state,'stopped');
  assert.ok(mesh.commands.at(-1).source.includes('stop\\n'));
  message({ type:'ready',marker:{x:64,y:128,size:32} });
  assert.equal(probe.status(session).state,'stopped', 'late ready cannot restart a stopped test');
  message({ type:'closed',code:0 });
  assert.equal(probe.current.live,false);
});

test('Windows tests cancel before launch and reject markers outside the captured desktop', async t => {
  const { mesh, probe, session, message } = await fixture(t);
  const starting = probe.start(session);
  probe.stop(session.id);
  await starting;
  assert.equal(mesh.commands.length,0);
  await probe.start(session);
  message({type:'ready',marker:{x:1919,y:128,size:32}});
  assert.equal(probe.status(session).state,'error');
  assert.equal(mesh.commands.length,2, 'invalid coordinates stop the remote child');
});

test('Windows Agent launcher writes the fixed helper, uses the interactive session, streams JSON and targets only its own child', () => {
  const id = randomUUID(), commands = [], writes = [], samples = [], input = [];
  const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  child.stdin = { write: text => input.push(text) }; child.kill = () => {};
  const context = { global:{}, Buffer, process:{platform:'win32',env:{ProgramData:'C:\\ProgramData'}}, setTimeout:()=>1,clearTimeout:()=>{},
    require(name) {
      if (name === 'MeshAgent') return {SendCommand: message => samples.push(JSON.parse(message.value.slice(prefix.length)))};
      if (name === 'user-sessions') return {consoleUid:()=>1};
      if (name === 'fs') return {existsSync:()=>false,mkdirSync:directory=>writes.push(directory),writeFileSync:(file,data)=>writes.push({file,data})};
      if (name === 'child_process') return {execFile:(file,args,options)=>{commands.push({file,args,options});return child;}};
      throw new Error(name);
    } };
  const binary = Buffer.from('MZ-synthetic-native-probe');
  vm.runInNewContext(windowsProbeStartScript({id,width:1920,height:1080,binary}),context);
  assert.equal(commands.length,1);
  assert.match(commands[0].file,/^C:\\ProgramData\\SharedDesktopAgent\\frame-probe-[a-f0-9]{16}\.exe$/);
  assert.equal(commands[0].options.uid,1);
  assert.equal(commands[0].options.type,1, 'Windows must launch in the interactive user session, not session zero');
  assert.deepEqual(writes[1].data,binary);
  child.stdout.emit('data',Buffer.from('{"type":"sample","fps":60'));
  child.stdout.emit('data',Buffer.from(',"averageFps":60,"frames":60}\n'));
  assert.equal(samples[0].fps,60); assert.equal(samples[0].id,id);
  vm.runInNewContext(windowsProbeStopScript(randomUUID()),context);
  assert.equal(input.length,0);
  vm.runInNewContext(windowsProbeStopScript(id),context);
  assert.deepEqual(input,['stop\n']);
  child.emit('exit',0);
  assert.equal(context.global._sharedDesktopFrameProbe,undefined);
});
