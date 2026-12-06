import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { BrowserGamepad, xboxState, pressedButtons } from '../public/gamepad.js';
import { GamepadBridge, normalizeGamepad, gamepadStartScript, gamepadStopScript, gamepadReportCommand } from '../src/gamepad.mjs';
import { DesktopSession } from '../src/session.mjs';
import { GamepadTrace } from '../src/gamepad-trace.mjs';

const neutral = { buttons: 0, triggers: [0, 0], sticks: [0, 0, 0, 0] };

function browserFixture() {
  let now = 100, owns = true, focused = true, pads = [], generation = 1;
  const windowEvents = new EventTarget(), document = new EventTarget(), messages = [], elements = new Map();
  document.hidden = false; document.hasFocus = () => focused;
  const runtime = { document, isSecureContext: true, navigator: { getGamepads: () => pads }, performance: { now: () => now },
    requestAnimationFrame: () => 1, setTimeout: () => 1,
    addEventListener: (...args) => windowEvents.addEventListener(...args) };
  const element = id => {
    if (!elements.has(id)) elements.set(id, { textContent: '', setAttribute() {} });
    return elements.get(id);
  };
  const socket = { readyState: 1, bufferedAmount: 0, send: raw => messages.push(JSON.parse(raw)) };
  const client = new BrowserGamepad({ runtime, element, canControl: () => owns, getSocket: () => socket, getGeneration: () => generation });
  return { client, runtime, socket, messages, elements,
    step(ms = 500) { now += ms; client.tick(now); },
    event(name) { windowEvents.dispatchEvent(new Event(name)); },
    owns(value) { owns = value; }, focus(value) { focused = value; }, generation(value) { generation = value; },
    plug() { pads = [{ id: 'Xbox Test', index: 0, connected: true, mapping: 'standard', axes: [0,0,0,0], buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })) }]; },
    buttons(indices, triggers = [0, 0]) {
      pads[0].buttons.forEach((b, i) => { b.pressed = indices.includes(i); b.value = b.pressed ? 1 : 0; });
      pads[0].buttons[6].value = triggers[0]; pads[0].buttons[7].value = triggers[1];
    },
    axes(value) { pads[0].axes = value; },
    unplug() { pads = []; },
  };
}

test('browser automatically forwards and preserves the same virtual controller across focus changes and unplugging', () => {
  const f = browserFixture();
  assert.equal(f.messages.length, 0);
  f.plug(); f.event('gamepadconnected');
  assert.deepEqual(f.messages.map(m => m.type), ['gamepad-start']);
  for (let n = 0; n < 10; n++) f.step();
  assert.equal(f.messages.length, 1, 'pending start cannot flood the control channel');
  f.client.setRemote({ state: 'running', id: 'first', attached: true }); f.step();
  assert.equal(f.messages.at(-1).type, 'gamepad-state');
  f.focus(false); f.event('blur');
  assert.equal(f.messages.at(-1).type, 'gamepad-suspend');
  f.step(1500); const count = f.messages.length;
  f.focus(true); f.event('focus');
  assert.equal(f.messages.length, count + 1); assert.equal(f.messages.at(-1).type, 'gamepad-state');
  assert.equal(f.messages.at(-1).id, 'first');
  f.unplug(); f.event('gamepaddisconnected');
  assert.equal(f.messages.at(-1).type, 'gamepad-suspend');
  assert.equal(f.messages.filter(m=>m.type==='gamepad-start').length,1);
});

test('automatic controllers respect ownership, per-viewer attachment, manual pause and retry backoff', () => {
  const f = browserFixture(); f.plug(); f.owns(false); f.step();
  assert.equal(f.messages.length, 0, 'view-only and model-controlled pages never attach');
  f.owns(true); f.client.setRemote({ state: 'running', id: 'other-tab', attached: false }); f.step();
  assert.equal(f.messages.length, 0, 'another viewer controller must not be reported to or stopped');
  f.focus(false); f.event('blur'); assert.equal(f.messages.length, 0);
  f.focus(true); f.client.setRemote({ state: 'idle', attached: false }); f.step();
  assert.equal(f.messages.at(-1).type, 'gamepad-start');
  f.client.setRemote({ state: 'running', id: 'own', attached: true });
  f.client.toggle(); assert.equal(f.messages.at(-1).type, 'gamepad-stop');
  const paused = f.messages.length; f.step(60000); assert.equal(f.messages.length, paused);
  f.client.toggle(); assert.equal(f.messages.at(-1).type, 'gamepad-start');
  f.client.setRemote({ state: 'error', id: 'own', code: 'driver_missing', message: 'missing driver' });
  const failed = f.messages.length; f.step(20000); assert.equal(f.messages.length, failed);
  f.step(11000); assert.equal(f.messages.length, failed + 1, 'driver failures retry at a bounded rate');
  f.client.setRemote({ state: 'running', id: 'retry', attached: true }); f.owns(false); f.step();
  assert.equal(f.messages.at(-1).type, 'gamepad-stop');
  f.generation(2); f.owns(true); f.step(1500);
  assert.equal(f.messages.at(-1).generation, 2);
  assert.equal(f.messages.at(-1).type, 'gamepad-start');
});
test('standard Xbox layout preserves buttons, analog triggers, stick endpoints and deadzone with XInput Y direction', () => {
  const pad = { mapping: 'standard', axes: [-1, -1, 1, 1], buttons: Array.from({length:17}, () => ({pressed:false,value:0})) };
  [0, 2, 4, 9, 12, 16].forEach(i => { pad.buttons[i] = {pressed:true,value:1}; });
  pad.buttons[6].value = 0.5; pad.buttons[7].value = 1;
  const state = xboxState(pad);
  assert.deepEqual(state, { buttons: 0x5511, triggers: [128, 255], sticks: [-32768, 32767, 32767, -32768] });
  const packet = normalizeGamepad(state);
  assert.equal(packet.length, 16); assert.equal(packet.subarray(0,4).toString('hex'), '47500101');
  assert.equal(packet.readUInt16LE(4), state.buttons); assert.equal(packet.readInt16LE(14), -32768);
  pad.axes = [0.1, -0.1, 0, NaN]; assert.deepEqual(xboxState(pad).sticks, [0, -0, 0, -0]);
  pad.mapping = ''; assert.equal(xboxState(pad), null);
  for (const value of [{ ...neutral, buttons: 0x0800 }, { ...neutral, triggers: [256, 0] }, { ...neutral, sticks: [NaN,0,0,0] }, { ...neutral, sticks: [] }]) assert.throws(() => normalizeGamepad(value), {code:'invalid_gamepad'});
});

test('browser preserves sampled combinations and independent trigger presses between analog sampling intervals', () => {
  const f = browserFixture(); f.plug(); f.step(); f.client.setRemote({ state: 'running', id: 'combo', attached: true }); f.step();
  f.messages.length = 0;
  f.buttons([0]); f.step(5);
  f.buttons([0, 1, 4], [1, 1]); f.axes([1, -1, -1, 1]); f.step(5);
  f.buttons([1, 4], [0, 1]); f.step(5);
  f.buttons([]); f.axes([0, 0, 0, 0]); f.step(5);
  assert.deepEqual(f.messages.map(m => m.buttons), [0x1000, 0x3100, 0x2100, 0]);
  assert.deepEqual(f.messages.map(m => m.triggers), [[0, 0], [255, 255], [0, 255], [0, 0]]);
  assert.deepEqual(f.messages[1].sticks, [32767, 32767, -32768, -32768]);
  f.messages.length = 0;
  f.axes([0.5, 0, 0, 0]); f.step(5); assert.equal(f.messages.length, 0, 'analog changes remain rate limited');
  f.step(15); assert.equal(f.messages.length, 1);
});

test('LB and RB remain simultaneously held and remote diagnostics show both inputs', () => {
  const f = browserFixture(); f.plug(); f.step(); f.client.setRemote({ state:'running', id:'shoulders', attached:true }); f.step();
  f.messages.length = 0;
  f.buttons([4,5]); f.step(5); f.step(600);
  assert.ok(f.messages.every(m => m.buttons === 0x300));
  f.client.setRemote({state:'running',id:'shoulders',attached:true,diagnostics:{receivedButtons:0x300,receivedTriggers:[0,0],xinputButtons:0x300,xinputTriggers:[0,0]}});
  assert.equal(f.elements.get('gamepad-remote-input').textContent,'远端收到：LB + RB · Windows 实际：LB + RB');
  f.buttons([5]); f.step(5); assert.equal(f.messages.at(-1).buttons,0x200);
  assert.equal(pressedButtons(0x300,[255,255]),'LB + RB + LT + RT');
});

test('browser trace captures raw simultaneous buttons before throttling and records skipped sends without changing forwarding', () => {
  const f = browserFixture(); f.plug(); f.step();
  f.client.setRemote({ state: 'running', id: 'traced', attached: true,
    trace: { active: true, id: 'capture', until: Date.now() + 60000 } });
  f.step(); f.messages.length = 0;
  f.buttons([4, 5]); f.step(5);
  assert.equal(f.messages.at(-1).buttons, 0x300);
  const sample = f.client.traceEvents.findLast(e => e.event === 'sample');
  assert.equal(sample.mapped.buttons, 0x300);
  assert.deepEqual(sample.pads[0].buttons.slice(4, 6), [[true, 1], [true, 1]]);
  f.socket.bufferedAmount = 70000; f.buttons([4]); f.step(5);
  assert.equal(f.client.traceEvents.at(-1).event, 'send-skipped');
  f.socket.bufferedAmount = 0; f.step(600);
  const batch = f.messages.find(m => m.type === 'gamepad-trace');
  assert.ok(batch.events.some(e => e.event === 'send' && e.buttons === 0x300));
  assert.ok(batch.events.some(e => e.event === 'send-skipped' && e.buttons === 0x100));
  assert.equal(batch.generation, 1);
  assert.match(f.elements.get('gamepad-remote-input').textContent, /双端诊断采集中/);
});

test('one browser sample drives both forwarding and diagnostics even when the next API read changes state', () => {
  const f = browserFixture(); f.plug(); f.step();
  f.client.setRemote({ state: 'running', id: 'snapshot', attached: true,
    trace: { active: true, id: 'capture', until: Date.now() + 60000 } });
  const held = { id: 'Xbox Test', index: 0, connected: true, mapping: 'standard', timestamp: 1, axes: [0,0,0,0],
    buttons: Array.from({ length: 17 }, (_, i) => ({ pressed: i === 4 || i === 5, value: i === 4 || i === 5 ? 1 : 0 })) };
  const released = { ...held, timestamp: 2, buttons: held.buttons.map(() => ({ pressed: false, value: 0 })) };
  let reads = 0;
  f.runtime.navigator.getGamepads = () => [++reads === 1 ? held : released];
  f.client.traceAt = f.runtime.performance.now();
  f.messages.length = 0; f.step(5);
  assert.equal(reads, 1, 'trace and forwarding cannot sample different moments within one tick');
  assert.equal(f.messages.at(-1).buttons, 0x300);
  const raw = f.client.traceEvents.findLast(e => e.event === 'sample');
  assert.deepEqual(raw.pads[0].buttons.slice(4, 6), [[true, 1], [true, 1]]);
  assert.equal(raw.mapped.buttons, 0x300);
  held.buttons[4].pressed = false; held.buttons[4].value = 0;
  assert.deepEqual(raw.pads[0].buttons[4], [true, 1], 'captured values cannot change through a live Gamepad object');
  f.step(20);
  assert.equal(reads, 2); assert.equal(f.messages.at(-1).buttons, 0, 'a real release from the next sample remains immediate');
});

test('browser preserves a long held combination through unchanged samples, sampling pauses and temporary socket backlog', () => {
  for (const tracing of [false, true]) {
    const f = browserFixture(); f.plug(); f.step();
    f.client.setRemote({ state: 'running', id: 'long-held', attached: true,
      trace: { active: tracing, id: 'capture', until: Date.now() + 60000 } });
    f.messages.length = 0; f.buttons([2, 4, 5]);
    for (let n = 0; n < 1200; n++) {
      if (n === 300) f.socket.bufferedAmount = 70000;
      if (n === 320) f.socket.bufferedAmount = 0;
      f.step(n === 600 ? 500 : 1000 / 60);
    }
    const inputs = f.messages.filter(m => m.type === 'gamepad-state');
    assert.ok(inputs.length >= 70, 'unchanged held state continues to be sent as heartbeats');
    assert.ok(inputs.every(m => m.buttons === 0x4300), 'the browser cannot invent a release during a hold');
    assert.equal(f.messages.filter(m => m.type === 'gamepad-stop').length, 0);
    f.buttons([4]); f.step(5);
    assert.equal(f.messages.at(-1).buttons, 0x100);
    f.buttons([]); f.step(5);
    assert.equal(f.messages.at(-1).buttons, 0);
  }
});

test('holding LB while repeatedly tapping RB never releases LB in either the sampled trace or forwarded state', () => {
  for (const tracing of [false, true]) {
    const f = browserFixture(); f.plug(); f.step();
    f.client.setRemote({ state: 'running', id: 'shoulder-taps', attached: true,
      trace: { active: tracing, id: 'capture', until: Date.now() + 60000 } });
    f.step(); f.messages.length = 0;
    const startedAt = f.runtime.performance.now();
    const expected = [0x100];
    f.buttons([4]); f.step(17);
    for (let tap = 0; tap < 40; tap++) {
      f.buttons([4, 5]); f.step(5 + tap % 5); expected.push(0x300);
      f.step(17 + tap % 7 * 17);
      f.buttons([4]); f.step(5); expected.push(0x100);
      f.step(17 + tap % 11 * 17);
    }
    // 计入每次心跳和每批跟踪事件，保留完整过程。
    f.step(600); f.client.flushTrace(true);
    const inputs = f.messages.filter(m => m.type === 'gamepad-state');
    assert.ok(inputs.every(m => (m.buttons & 0x100) !== 0), 'RB transitions cannot clear held LB');
    const changes = inputs.map(m => m.buttons).filter((value, index, values) => index === 0 || value !== values[index - 1]);
    assert.deepEqual(changes, expected, 'every RB press and release must preserve LB');
    if (tracing) {
      const samples = f.messages.filter(m => m.type === 'gamepad-trace').flatMap(m => m.events)
        .filter(e => e.event === 'sample' && e.t > startedAt);
      assert.ok(samples.length >= expected.length);
      assert.ok(samples.every(e => e.pads[0].buttons[4][0] && (e.mapped.buttons & 0x100)), 'raw and mapped samples agree on held LB');
    }
    f.buttons([]); f.step(5);
    assert.equal(f.messages.at(-1).buttons, 0, 'an actual LB release remains immediate');
  }
});

test('browser returns remote rumble to the connected local controller and ignores it without one', () => {
  const f = browserFixture(); f.plug();
  const pad = f.runtime.navigator.getGamepads()[0], effects = [];
  pad.vibrationActuator = {
    playEffect: (name, effect) => { effects.push({ name, effect }); return Promise.resolve(); },
    reset: () => { effects.push({ reset: true }); return Promise.resolve(); },
  };
  f.client.setRemote({ state: 'running', id: 'rumble', attached: true });
  assert.equal(f.client.rumble({ large: 255, small: 64, durationMs: 250 }), true);
  assert.deepEqual(effects[0], { name: 'dual-rumble', effect: { startDelay: 0, duration: 250, strongMagnitude: 1, weakMagnitude: 64 / 255 } });
  f.unplug(); assert.equal(f.client.rumble({ large: 1, small: 2, durationMs: 20 }), false);
});

test('browser can disable rumble feedback without stopping controller input forwarding', () => {
  const f = browserFixture(); f.plug();
  const pad = f.runtime.navigator.getGamepads()[0], effects = [];
  pad.vibrationActuator = { playEffect: (...args) => { effects.push(args); return Promise.resolve(); }, reset: () => Promise.resolve() };
  f.client.setRemote({ state: 'running', id: 'rumble-toggle', attached: true });
  f.client.setRumbleEnabled(false);
  assert.equal(f.client.rumble({ large: 255, small: 255, durationMs: 100 }), false);
  assert.equal(effects.length, 0);
  f.buttons([0]); f.step(5);
  assert.equal(f.messages.at(-1).type, 'gamepad-state');
  f.client.setRumbleEnabled(true);
  assert.equal(f.client.rumble({ large: 1, small: 2, durationMs: 20 }), true);
  assert.equal(effects.length, 1);
});

test('browser identifies suspension and stop reasons without logging controller button values', () => {
  const cases = [
    ['page-blur', f => { f.focus(false); f.event('blur'); }],
    ['page-hidden', f => { f.runtime.document.hidden = true; f.runtime.document.dispatchEvent(new Event('visibilitychange')); }],
    ['controller-disconnected', f => { f.unplug(); f.event('gamepaddisconnected'); }],
    ['controller-missing', f => { f.unplug(); f.step(); }],
    ['control-lost', f => { f.owns(false); f.step(); }],
    ['manual-pause', f => f.client.toggle()],
  ];
  for (const [reason, action] of cases) {
    const f = browserFixture(); f.plug(); f.step();
    f.client.setRemote({ state: 'running', id: 'stop-reason', attached: true }); f.step();
    f.buttons([4,5]); f.step(17); f.messages.length = 0; action(f);
    const stopping=reason==='control-lost'||reason==='manual-pause';
    const stop = f.messages.find(m => m.type === (stopping?'gamepad-stop':'gamepad-suspend'));
    assert.deepEqual(stop, {type:stopping?'gamepad-stop':'gamepad-suspend',...(stopping?{}:{id:'stop-reason'}),reason,generation:1});
  }
});

test('armed capture waits for a real controller connection before starting its two hour limit', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pad-trace-wait-'));
  const trace = new GamepadTrace(directory), id = randomUUID(), now = Date.now();
  t.after(async () => { trace.close(); await fs.rm(directory, { recursive: true, force: true }); });
  await fs.writeFile(path.join(directory,'armed.json'), JSON.stringify({id, armedAt:now-3*3600000, waitUntil:now+3600000, durationMs:7200000}));
  assert.equal(trace.status().pending, true); assert.equal(trace.status().active, false);
  assert.equal(trace.record('before-connection',{}), false);
  assert.deepEqual(await fs.readdir(directory), ['armed.json'], 'waiting must not create an empty or expired trace');
  const capture = trace.activate(); assert.equal(capture.active, true); assert.equal(capture.pending, false);
  const state = JSON.parse(await fs.readFile(path.join(directory,'armed.json'),'utf8'));
  assert.ok(state.startedAt >= now); assert.equal(state.until-state.startedAt,7200000);
  assert.equal(trace.record('connected',{}),true);
  await new Promise(resolve => trace.stream.write('',resolve));
  assert.equal(JSON.parse((await fs.readFile(path.join(directory,id+'.jsonl'),'utf8')).trim()).stage,'connected');
  const until=state.until; trace.activate();
  assert.equal(JSON.parse(await fs.readFile(path.join(directory,'armed.json'),'utf8')).until,until,'reconnecting must not extend the capture');
});

test('capture is off unless armed, expires, and enforces its disk limit', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pad-trace-'));
  const trace = new GamepadTrace(directory);
  t.after(async () => { trace.close(); await fs.rm(directory, { recursive: true, force: true }); });
  assert.equal(trace.record('unexpected', {}), false); assert.deepEqual(await fs.readdir(directory), []);
  const id = randomUUID();
  await fs.writeFile(path.join(directory, 'armed.json'), JSON.stringify({ id, until: Date.now() + 60000 }));
  trace.checkedAt = 0; assert.equal(trace.record('test', { sequence: 4 }), true);
  const stream = trace.stream;
  await new Promise(resolve => stream.write('', resolve));
  assert.equal(JSON.parse((await fs.readFile(path.join(directory, id + '.jsonl'), 'utf8')).trim()).sequence, 4);
  if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(directory, id + '.jsonl'))).mode & 0o777, 0o600);
  trace.bytes = 64 * 1024 * 1024 - 1; assert.equal(trace.record('would-overflow', {}), false);
  trace.bytes = 0; trace.arm.until = Date.now() - 1; assert.equal(trace.record('expired', {}), false);
  await new Promise(resolve => stream.end(resolve));
});

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gamepad-test-'));
  for (const name of ['shared-desktop-gamepad-linux-x64']) await fs.writeFile(path.join(directory, name), Buffer.alloc(128));
  const mesh = new EventEmitter(); mesh.commands = []; mesh.connect = async () => {};
  mesh.agentConsole = async (nodeId, source) => mesh.commands.push({ nodeId, source });
  mesh.send = command => mesh.commands.push({nodeId:command.nodeid,command});
  const bridge = new GamepadBridge({ releaseDirectory: directory, gamepadTraceDirectory: path.join(directory, 'trace') }, mesh);
  const desktop = new EventEmitter(); Object.assign(desktop, { nodeId:'node//linux', platform:'linux', state:'connected', frame:{canvas:{width:1920,height:1080}}, input:{releaseAll(){}} });
  const actor = {id:'operator',role:'human'}, session = new DesktopSession(desktop, actor), viewer = {};
  session.on('state', () => bridge.sessionChanged(session));
  const sample = (value, nodeid=desktop.nodeId) => mesh.emit('agentConsole', {nodeid, value:'SHARED_DESKTOP_GAMEPAD '+JSON.stringify({id:bridge.active.get(session.id).id,...value})});
  t.after(async () => {bridge.close();await fs.rm(directory,{recursive:true,force:true});});
  return { bridge, mesh, session, actor, viewer, sample };
}
test('trace correlates gateway sequence, Agent metadata and native batches, and rejects other viewers', async t => {
  const { bridge, mesh, session, actor, viewer, sample } = await fixture(t);
  const directory = bridge.trace.directory, capture = randomUUID();
  await fs.mkdir(directory, { mode: 0o700 });
  await fs.writeFile(path.join(directory, 'armed.json'), JSON.stringify({ id: capture, until: Date.now() + 60000 }));
  await bridge.start(session, actor, session.generation, viewer); sample({ type: 'ready' });
  const id = bridge.status(session).id;
  const batch = { capture, id, events: [{ event: 'send', sequence: 7, ...neutral, buttons: 0x300 }] };
  assert.equal(bridge.browserTrace(session, actor, session.generation, {}, batch), undefined);
  assert.equal(bridge.browserTrace(session, actor, session.generation, viewer, batch), true);
  bridge.report(session, actor, session.generation, viewer, { id, sequence: 7, ...neutral, buttons: 0x300 });
  bridge.flush(); await new Promise(setImmediate);
  const command=mesh.commands.at(-1).command, packet=Buffer.from(command.packet,'hex');
  assert.equal(command.type,'shared-desktop-gamepad');assert.equal(command.sequence,7);
  assert.equal(packet.length,32);assert.equal(packet[3],3);assert.equal(packet.readUInt32LE(4),7);
  assert.deepEqual(packet.subarray(16),normalizeGamepad({...neutral,buttons:0x300}));
  sample({ type: 'trace', agentReceived: [[7, 1234]], agentWall: 1250,
    events: [{ event: 'apply', sequence: 7, buttons: 0x300, t: 10 }] });
  bridge.stop(session.id);
  await new Promise(resolve => bridge.trace.stream.end(resolve));
  const rows = (await fs.readFile(path.join(directory, capture + '.jsonl'), 'utf8')).trim().split('\n').map(s => JSON.parse(s));
  assert.equal(rows.filter(r => r.stage === 'browser-batch').length, 1);
  assert.equal(rows.find(r => r.stage === 'gateway-send').sequence, 7);
  assert.equal(rows.find(r => r.stage === 'native-batch').events[0].sequence, 7);
});
test('gamepad binds input to controlling viewer, generation and test; coalesces old reports and stops on handoff', async t => {
  const {bridge,mesh,session,actor,viewer,sample} = await fixture(t);
  await bridge.start(session,actor,session.generation,viewer);
  await assert.rejects(bridge.start(session,actor,session.generation,{}),{code:'gamepad_busy'});
  sample({type:'ready'},'node//other'); assert.equal(bridge.status(session).state,'starting');
  sample({type:'ready'}); const id=bridge.status(session).id;
  const send = (sequence,buttons=0) => bridge.report(session,actor,session.generation,viewer,{id,sequence,...neutral,buttons});
  assert.throws(() => bridge.report(session,actor,session.generation,{}, {id,sequence:0,...neutral}), {code:'gamepad_not_attached'});
  send(1,0x1000);send(2,0x2000);assert.throws(()=>send(2),{code:'invalid_gamepad_sequence'});
  bridge.flush();await Promise.resolve();
  assert.ok(mesh.commands.at(-1).command.packet.includes(normalizeGamepad({...neutral,buttons:0x1000}).toString('hex')));
  await new Promise(setImmediate); bridge.flush(); await new Promise(setImmediate);
  assert.ok(mesh.commands.at(-1).command.packet.includes(normalizeGamepad({...neutral,buttons:0x2000}).toString('hex')));
  const old=session.generation;session.setOwner('model',actor,old);
  assert.equal(bridge.status(session).state,'stopped');
  const remote = { id, child: { stdin: { write() {} } } };
  vm.runInNewContext(mesh.commands.at(-1).source, { global: { _sharedDesktopGamepad: remote }, Buffer, Date, setTimeout: () => 1 });
  assert.equal(remote.stopped, true);
  assert.throws(()=>bridge.report(session,actor,old,viewer,{id,sequence:3,...neutral}),{code:'control_changed'});
});

test('gateway preserves button and trigger transitions in a burst while coalescing only analog movement', async t => {
  const {bridge,mesh,session,actor,viewer,sample} = await fixture(t);
  await bridge.start(session,actor,session.generation,viewer); sample({type:'ready'});
  const id = bridge.status(session).id; mesh.commands.length = 0;
  const states = [
    {...neutral, buttons:0x1000},
    {...neutral, buttons:0x3100, triggers:[255,255]},
    {...neutral, buttons:0x3100, triggers:[128,255], sticks:[500,600,700,800]},
    {...neutral, buttons:0x3100, triggers:[140,255], sticks:[1000,2000,3000,4000]},
    {...neutral, buttons:0x2100, triggers:[0,255]}, neutral,
  ];
  states.forEach((state, sequence) => bridge.report(session,actor,session.generation,viewer,{id,sequence,...state}));
  for (let n = 0; n < 4; n++) { bridge.flush(); await new Promise(setImmediate); }
  const packets = mesh.commands.map(c => c.command?.packet);
  assert.deepEqual(packets, [states[0],states[3],states[4],states[5]].map(s => normalizeGamepad(s).toString('hex')));
  assert.equal(bridge.active.get(session.id).pending.length, 0);
});

test('gateway releases input instead of accumulating stale presses or replaying after stop', async t => {
  const {bridge,session,actor,viewer,sample} = await fixture(t);
  await bridge.start(session,actor,session.generation,viewer); sample({type:'ready'});
  let id = bridge.status(session).id;
  bridge.report(session,actor,session.generation,viewer,{id,sequence:1,...neutral,buttons:0x3000});
  bridge.active.get(session.id).pending[0].at = Date.now() - 300; bridge.flush();
  assert.equal(bridge.status(session).code, 'input_backlog'); assert.equal(bridge.active.get(session.id).pending.length, 0);
  sample({type:'closed'});
  await bridge.start(session,actor,session.generation,viewer); sample({type:'ready'}); id = bridge.status(session).id;
  for (let sequence=0; sequence<33; sequence++) bridge.report(session,actor,session.generation,viewer,{id,sequence,...neutral,buttons:sequence%2?0x1000:0});
  assert.equal(bridge.status(session).code, 'input_backlog'); assert.equal(bridge.active.get(session.id).pending.length, 0);
});

test('remote input diagnostics match the attached controller and reject malformed samples', async t => {
  const {bridge,session,actor,viewer,sample} = await fixture(t);
  await bridge.start(session,actor,session.generation,viewer); sample({type:'ready'});
  const diagnostics={type:'sample',reports:12,receivedButtons:0x300,receivedTriggers:[255,255],xinputButtons:0x300,xinputTriggers:[255,255],xinputIndex:0};
  sample(diagnostics,'node//other'); assert.equal(bridge.status(session).diagnostics,null);
  sample({...diagnostics,receivedButtons:-1}); assert.equal(bridge.status(session).diagnostics,null);
  sample(diagnostics); const status=bridge.status(session).diagnostics;
  assert.equal(status.receivedButtons,0x300); assert.equal(status.xinputButtons,0x300); assert.deepEqual(status.xinputTriggers,[255,255]);
  bridge.stop(session.id); assert.equal(bridge.status(session).diagnostics,null);
});

test('native rumble reports are validated and emitted only to the owning viewer', async t => {
  const { bridge, session, actor, viewer, sample } = await fixture(t);
  const events = []; bridge.on('rumble', value => events.push(value));
  await bridge.start(session, actor, session.generation, viewer); sample({ type: 'ready' });
  const id = bridge.status(session).id;
  sample({ type: 'rumble', id, large: 300, small: 0, durationMs: 250 });
  assert.equal(events.length, 0);
  sample({ type: 'rumble', id, large: 255, small: 32, durationMs: 500 });
  assert.deepEqual(events[0], { sessionId: session.id, viewer, large: 255, small: 32, durationMs: 500 });
  sample({ type: 'rumble', id, large: 255, small: 32, durationMs: 500 });
  assert.equal(events.length, 1, 'duplicate native reports are throttled');
});
test('gamepad cancels pending launch, releases on timeout or viewer close, and permits retry after driver errors', async t => {
  const {bridge,mesh,session,actor,viewer,sample} = await fixture(t);
  const starting=bridge.start(session,actor,session.generation,viewer);bridge.viewerClosed(viewer);await starting;
  assert.equal(mesh.commands.length,0);
  await bridge.start(session,actor,session.generation,viewer);sample({type:'error',code:'driver_missing'});
  assert.equal(bridge.status(session).code,'driver_missing');assert.equal(bridge.active.get(session.id).live,false);
  await bridge.start(session,actor,session.generation,viewer);sample({type:'ready'});
  bridge.active.get(session.id).lastInput=Date.now()-1600;bridge.flush();
  assert.equal(bridge.status(session).state,'running');
  assert.equal(bridge.status(session).suspended,true);
  assert.equal(bridge.status(session).suspendReason,'input-timeout');
  sample({type:'closed'});await bridge.start(session,actor,session.generation,viewer);sample({type:'ready'});bridge.viewerClosed(viewer);
  assert.equal(bridge.status(session).state,'stopped');
  assert.equal(bridge.active.get(session.id).stopReason,'viewer-closed');
});

test('gateway tries verified cached assets before a single component installation',async t=>{
  const {bridge,mesh,session,actor,viewer,sample}=await fixture(t);
  await bridge.start(session,actor,session.generation,viewer);
  assert.ok(mesh.commands[0].source.includes("require('SHA256Stream')"));
  sample({type:'assets-needed'});await new Promise(setImmediate);
  assert.equal(mesh.commands.length,2);assert.ok(mesh.commands[1].source.includes('fs.writeFileSync'));
  sample({type:'assets-needed'});assert.equal(mesh.commands.length,2,'installation cannot repeat in a start attempt');
  sample({type:'ready'});assert.equal(bridge.status(session).state,'running');
  assert.equal(bridge.active.get(session.id).files,undefined);
});

test('stop reasons are bound to the controlling viewer and accept only lifecycle reason names', async t => {
  const {bridge,session,actor,viewer,sample}=await fixture(t);
  await bridge.start(session,actor,session.generation,viewer);sample({type:'ready'});
  bridge.stopForViewer(session.id,{},'page-blur'); assert.equal(bridge.status(session).state,'running');
  bridge.stopForViewer(session.id,viewer,'page-blur'); assert.equal(bridge.active.get(session.id).stopReason,'page-blur');
  sample({type:'closed',reason:'stop-command'});
  await bridge.start(session,actor,session.generation,viewer);sample({type:'ready'});
  bridge.stopForViewer(session.id,viewer,'arbitrary-input-text');
  assert.equal(bridge.active.get(session.id).stopReason,'browser-stop');
});

test('suspended and stalled input stays neutral on the same device, resumes fresh state and still releases on handoff', async t => {
  const {bridge,mesh,session,actor,viewer,sample}=await fixture(t);
  await bridge.start(session,actor,session.generation,viewer);sample({type:'ready'});
  const id=bridge.status(session).id;
  bridge.report(session,actor,session.generation,viewer,{id,sequence:1,...neutral,buttons:0x300});
  bridge.flush();await new Promise(setImmediate);mesh.commands.length=0;
  assert.throws(()=>bridge.suspend(session,actor,session.generation,{}, {id,reason:'page-blur'}),{code:'gamepad_not_attached'});
  bridge.suspend(session,actor,session.generation,viewer,{id,reason:'page-blur'});
  for(let n=0;n<12;n++){
    const a=bridge.active.get(session.id);a.lastInput=Date.now()-10000;a.lastForwardedAt=Date.now()-300;
    bridge.flush();await new Promise(setImmediate);
    assert.equal(bridge.status(session).id,id);assert.equal(bridge.status(session).state,'running');assert.equal(a.live,true);
  }
  assert.ok(mesh.commands.length>=12);
  assert.ok(mesh.commands.every(c=>c.command?.packet.includes(normalizeGamepad(neutral).toString('hex'))),'all heartbeat input must be neutral');
  bridge.report(session,actor,session.generation,viewer,{id,sequence:2,...neutral,buttons:0x100});
  bridge.flush();await new Promise(setImmediate);
  assert.equal(bridge.status(session).suspended,false);
  assert.ok(mesh.commands.at(-1).command.packet.includes(normalizeGamepad({...neutral,buttons:0x100}).toString('hex')));
  bridge.suspend(session,actor,session.generation,viewer,{id,reason:'page-blur'});
  bridge.report(session,actor,session.generation,viewer,{id,sequence:3,...neutral,buttons:0x300});
  bridge.flush();await new Promise(setImmediate);
  assert.ok(mesh.commands.at(-1).command.packet.includes(normalizeGamepad(neutral).toString('hex')),'even immediate refocus must first release input');
  bridge.flush();await new Promise(setImmediate);
  assert.ok(mesh.commands.at(-1).command.packet.includes(normalizeGamepad({...neutral,buttons:0x300}).toString('hex')));
  session.setOwner('model',actor,session.generation);
  assert.equal(bridge.status(session).state,'stopped');assert.equal(bridge.active.get(session.id).stopReason,'control-changed');
});
const linuxGamepadBytes = Buffer.from('synthetic Linux helper');
const linuxGamepadFiles = [{ name: 'shared-desktop-gamepad-linux-x64', bytes: linuxGamepadBytes }];

// Model only the fs subset verified in the pinned Duktape implementation.
function agentLifecycleFixture() {
  const timers = new Map(), children = [], samples = [], handlers = [], writes = [], files = new Map();
  const dirs = new Map([['/', 16877], ['/var', 16877], ['/var/tmp', 17407]]);
  const removed = [];
  const disk = {
    statSync(file) {
      if (dirs.has(file)) return { uid: 0, mode: dirs.get(file) };
      if (files.has(file)) return { uid: 0, mode: files.get(file).mode, size: files.get(file).bytes.length };
      throw new Error('ENOENT');
    },
    mkdirSync(file, mode) {
      assert.equal(mode, 448);
      if (dirs.has(file)) throw new Error('EEXIST');
      dirs.set(file, 16384 + mode);
    },
    writeFileSync(file, bytes) {
      assert.ok(dirs.has(file.slice(0, file.lastIndexOf('/'))));
      files.set(file, { mode: 33188, bytes });
      writes.push({ file, bytes });
    },
    readFileSync(file) { return files.get(file).bytes; },
    chmodSync(file, mode) { files.get(file).mode = 32768 + mode; },
    unlinkSync(file) { files.delete(file); removed.push(file); },
    rmdirSync(file) { dirs.delete(file); removed.push(file); },
  };
  const schedule = (callback, kind) => { const timer = { callback, kind }; timers.set(timer, timer); return timer; };
  const clear = (timer, kind) => {
    assert.equal(timers.get(timer)?.kind, kind, 'expired or invalid Agent timer'); timers.delete(timer);
  };
  const context = { global: {}, Buffer, Date, process: { platform: 'linux' },
    setInterval: callback => schedule(callback, 'interval'), clearInterval: timer => clear(timer, 'interval'),
    setTimeout: callback => schedule(callback, 'timeout'), clearTimeout: timer => clear(timer, 'timeout'),
    require(name) {
      if (name === 'MeshAgent') return { SendCommand: message => samples.push(JSON.parse(message.value.slice('SHARED_DESKTOP_GAMEPAD '.length))), AddCommandHandler:handler=>handlers.push(handler) };
      if (name === 'fs') return disk;
      if (name === 'SHA256Stream') return {create:()=>({syncHash:bytes=>({toString:()=>createHash('sha256').update(bytes).digest('hex').toUpperCase()})})};
      if (name === 'child_process') return { execFile(file, args) {
        assert.match(file, /^\/var\/tmp\/shared-desktop-gamepad-[a-f0-9-]{36}\/shared-desktop-gamepad-linux-x64$/);
        assert.equal(args[0], 'shared-desktop-gamepad-linux-x64');
        assert.equal(disk.statSync(file).mode & 511, 448);
        const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
        child.packets=[];child.stdin = { write:packet=>child.packets.push(packet) }; child.kill = () => child.emit('exit', 1); children.push(child); return child;
      } };
      throw Error(name);
    } };
  const start = (cached=false, id=randomUUID(), edit = script => script) => {
    const count = children.length;
    vm.runInNewContext(edit(gamepadStartScript({ id, cached, platform: 'linux', files: linuxGamepadFiles })), context);
    return { id, child: children.length > count ? children.at(-1) : undefined };
  };
  return { context, samples, timers, start, handlers, writes, dirs, disk, removed,
    report(command,extra={}){for(const handler of handlers)handler({rights:24,sessionid:'mesh-session',...command,...extra});},
    stop(id) { vm.runInNewContext(gamepadStopScript(id), context); },
    expire(timer) { assert.ok(timers.delete(timer)); timer.callback(); },
  };
}

test('Linux Agent never reuses assets, stages only verified bytes for one lease and removes them on exit', () => {
  const f = agentLifecycleFixture(), id = randomUUID();
  assert.equal(f.start(true, id).child, undefined);
  assert.equal(f.samples.at(-1).type, 'assets-needed');
  assert.equal(f.writes.length, 0);
  const first = f.start(false, id);
  assert.ok(first.child);
  assert.deepEqual(f.writes[0].bytes, linuxGamepadBytes);
  first.child.emit('exit', 0);
  assert.deepEqual(f.removed, [f.writes[0].file, f.writes[0].file.slice(0, f.writes[0].file.lastIndexOf('/'))]);
  assert.equal(f.context.global._sharedDesktopGamepad, undefined);
});

test('Linux Agent refuses a pre-existing lease directory or unprotected root without writing/cleaning it', () => {
  const f = agentLifecycleFixture(), id = randomUUID(), staged = '/var/tmp/shared-desktop-gamepad-' + id;
  f.dirs.set(staged, 16832);
  assert.equal(f.start(false, id).child, undefined);
  assert.equal(f.samples.at(-1).type, 'error');
  assert.equal(f.dirs.get(staged), 16832);
  f.dirs.set('/var/tmp', 16895); // world writable, not sticky
  assert.equal(f.start().child, undefined);
  assert.match(f.samples.at(-1).message, /not protected/);
  assert.equal(f.writes.length, 0);
  assert.equal(f.removed.length, 0);
});

test('Linux Agent rejects altered transferred bytes before writing and changed staged bytes before launch', () => {
  const f = agentLifecycleFixture();
  assert.equal(f.start(false, undefined, script => script.replace(linuxGamepadBytes.toString('base64'), Buffer.from('altered').toString('base64'))).child, undefined);
  assert.match(f.samples.at(-1).message, /transfer integrity/);
  assert.equal(f.writes.length, 0);
  f.disk.readFileSync = () => Buffer.from('changed after writing');
  assert.equal(f.start().child, undefined);
  assert.match(f.samples.at(-1).message, /staged integrity/);
  assert.equal(f.removed.length, 2);
});

test('Gateway does not advertise or send gamepad components to Windows', async t => {
  const { bridge, session, actor, viewer, mesh } = await fixture(t);
  session.desktop.platform = 'win32';
  assert.equal(bridge.status(session).available, false);
  await assert.rejects(bridge.start(session, actor, session.generation, viewer), { code: 'gamepad_staging_unsupported' });
  assert.equal(mesh.commands.length, 0);
});

test('Windows Agent fails closed before reading, writing, or launching any gamepad helper', () => {
  const f = agentLifecycleFixture(), original = f.context.require;
  f.context.process.platform = 'win32';
  f.context.require = name => {
    assert.equal(name, 'MeshAgent');
    return original(name);
  };
  for (const cached of [true, false]) {
    vm.runInNewContext(gamepadStartScript({ id: randomUUID(), cached, platform: 'win32', files: [
      { name: 'SharedDesktopGamepad.exe', bytes: Buffer.from('MZ') },
      { name: 'ViGEmClient.dll', bytes: Buffer.from('MZdll') },
    ] }), f.context);
    assert.equal(f.samples.at(-1).code, 'gamepad_staging_unsupported');
  }
  assert.equal(f.writes.length, 0);
});

test('fixed data receiver rejects missing rights, changed connections, malformed packets and delayed old controller input', () => {
  const f=agentLifecycleFixture(), first=f.start();
  const command=gamepadReportCommand(first.id,normalizeGamepad({...neutral,buttons:0x300}),{sequence:19,remaining:5000});
  for(const extra of [{rights:8},{rights:16},{rights:undefined},{sessionid:undefined},{id:randomUUID()},
    {packet:'00'.repeat(16)},{packet:command.packet+'00'},{packet:'47500102'+'00'.repeat(12)}])f.report(command,extra);
  assert.equal(first.child.packets.length,0);
  f.report(command);
  assert.equal(first.child.packets.length,1);assert.equal(first.child.packets[0].length,32);
  assert.equal(first.child.packets[0].readUInt16LE(20),0x300);
  assert.equal(f.context.global._sharedDesktopGamepad.traceReceives[0][0],19);
  f.report(command,{sessionid:'other-mesh-session'});assert.equal(first.child.packets.length,1);
  f.stop(first.id);f.report(command);assert.equal(first.child.packets.length,2,'only the stop packet is added');
  first.child.emit('exit',0);
  const second=f.start();assert.equal(f.handlers.length,1,'reconnect cannot accumulate input handlers');
  f.report(command);assert.equal(second.child.packets.length,0,'old input cannot reach a replacement controller');
  f.report(gamepadReportCommand(second.id,normalizeGamepad(neutral)),{sessionid:'new-mesh-session'});
  assert.equal(second.child.packets.length,1);
  second.child.emit('exit',0);
});

test('Agent forced stop releases the controller even when its kill timer has already expired', () => {
  for (const emitsExit of [true, false]) {
    const f = agentLifecycleFixture(), first = f.start();
    first.child.stdout.emit('data', Buffer.from('{"type":"rea'));
    first.child.stdout.emit('data', Buffer.from('dy"}\n'));
    assert.equal(f.samples.at(-1).type, 'ready');
    if (!emitsExit) first.child.kill = () => {};
    f.stop(first.id); f.expire(f.context.global._sharedDesktopGamepad.killTimer);
    assert.equal(f.context.global._sharedDesktopGamepad, undefined, 'expired timers cannot leave a stale connection');
    assert.equal(f.timers.size, 0);
    first.child.emit('exit', 1);
    assert.equal(f.samples.filter(s => s.type === 'closed').length, 1, 'late exit must not close a second time');
    const second = f.start();
    assert.equal(f.context.global._sharedDesktopGamepad.id, second.id);
    first.child.emit('exit', 1);
    assert.equal(f.context.global._sharedDesktopGamepad.id, second.id, 'late exit cannot delete the replacement controller');
    second.child.emit('exit', 0); assert.equal(f.timers.size, 0);
  }
});

test('Agent batches native traces below console message limits and flushes the last states on exit', () => {
  const f = agentLifecycleFixture(), first = f.start();
  for (let n = 0; n < 200; n++) first.child.stdout.emit('data', Buffer.from(JSON.stringify({
    type: 'trace', events: [{ event: 'receive', sequence: n, buttons: 0x300 }],
  }) + '\n'));
  assert.equal(f.samples.length, 0, 'native diagnostics cannot flood the Agent console');
  f.context.global._sharedDesktopGamepad.traceTimer.callback();
  assert.equal(f.samples.length, 1); assert.equal(f.samples[0].events.length, 200);
  assert.deepEqual(f.samples[0].events.map(e => e.sequence), Array.from({ length: 200 }, (_, n) => n));
  first.child.stdout.emit('data', Buffer.from('{"type":"trace","events":[{"event":"apply","sequence":200}]}\n'));
  first.child.emit('exit', 0);
  assert.equal(f.samples.at(-2).events[0].sequence, 200); assert.equal(f.samples.at(-1).type, 'closed');
  assert.equal(f.timers.size, 0);
});

test('Agent normal exit deduplicates native closed packets and reports process failures', () => {
  const f = agentLifecycleFixture(), first = f.start();
  first.child.stdout.emit('data', Buffer.from('{"type":"ready"}\n{"type":"closed"}\n'));
  assert.equal(f.samples.filter(s => s.type === 'closed').length, 0, 'wait for actual process exit before releasing the connection');
  f.stop(first.id); first.child.emit('exit', 0);
  assert.equal(f.samples.filter(s => s.type === 'closed').length, 1); assert.equal(f.timers.size, 0);
  const second = f.start(); second.child.emit('exit', 42);
  assert.equal(f.samples.at(-2).code, 'process_exited'); assert.equal(f.samples.at(-2).exitCode, 42);
  assert.equal(f.context.global._sharedDesktopGamepad, undefined);
});

test('Agent retains native timeout exit reasons and forwards neutralization events without trace being armed', () => {
  const f=agentLifecycleFixture(), first=f.start();
  first.child.stdout.emit('data',Buffer.from('{"type":"idle","idleMs":752,"reports":10}\n'));
  assert.equal(f.samples.at(-1).type,'idle');assert.equal(f.samples.at(-1).idleMs,752);
  first.child.stdout.emit('data',Buffer.from('{"type":"closed","reason":"idle-timeout","idleMs":5002,"reports":10}\n'));
  first.child.emit('exit',0);
  const closed=f.samples.at(-1);assert.equal(closed.type,'closed');assert.equal(closed.reason,'idle-timeout');
  assert.equal(closed.idleMs,5002);assert.equal(closed.reports,10);
});

test('Agent recovers a legacy stopped connection with expired timers while preserving active controllers', () => {
  const f = agentLifecycleFixture();
  let kills = 0;
  f.context.global._sharedDesktopGamepad = { stopped: true, last: Date.now() - 20000,
    watchdog: {}, killTimer: {}, child: { kill() { kills++; } } };
  const first = f.start(); assert.equal(kills, 1); assert.equal(f.context.global._sharedDesktopGamepad.id, first.id);
  f.start(); assert.equal(f.samples.at(-1).code, 'already_attached');
  assert.equal(f.context.global._sharedDesktopGamepad.id, first.id);
  first.child.emit('exit', 0); assert.equal(f.timers.size, 0);
});
