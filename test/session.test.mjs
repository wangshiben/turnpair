import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { DesktopSession } from '../src/session.mjs';
import { InputWriter } from '../src/kvm.mjs';

const human = { role: 'human', id: 'human-1' }, model = { role: 'model', id: 'model' };
function fixture() {
  const sent = [], desktop = new EventEmitter();
  Object.assign(desktop, { state: 'connected', frame: { canvas: { width: 100, height: 100 }, revision: 1, updatedAt: new Date().toISOString() },
    input: new InputWriter(data => sent.push(data)), close() { this.state = 'disconnected'; this.emit('state'); } });
  return { session: new DesktopSession(desktop, human), sent, desktop };
}

test('human takeover releases a drag and cancels queued actions across a handback', async () => {
  const { session, sent } = fixture();
  session.setOwner('model', human, 1);
  const old = session.generation;
  const drag = session.action(model, old, { type: 'drag', x: 0, y: 0, toX: 99, toY: 99, duration: 400 });
  const queued = session.action(model, old, { type: 'key', keys: ['ENTER'] });
  const assertions = Promise.all([assert.rejects(drag, { code: 'control_changed' }), assert.rejects(queued, { code: 'control_changed' })]);
  await delay(45);
  session.setOwner('human', human, old);
  const count = sent.length;
  assert.equal(sent.at(-1)[5], 4, 'pressed mouse button was released');
  session.setOwner('model', human, session.generation);
  await assertions;
  assert.equal(sent.length, count, 'old generation cannot send after handback');
  assert.throws(() => session.action(model, old, { type: 'click', x: 1, y: 1 }), { code: 'control_changed' });
  await session.action(model, session.generation, { type: 'click', x: 1, y: 1 });
});

test('only human transfers control; active human holder is enforced', async () => {
  const { session } = fixture();
  assert.throws(() => session.setOwner('model', model, 1), { status: 403 });
  assert.throws(() => session.action({ role: 'human', id: 'other' }, 1, { type: 'key', keys: ['A'] }), { code: 'control_changed' });
  assert.throws(() => session.setOwner('model', human, 0), { code: 'control_changed' });
  session.viewerDisconnected(human.id);
  assert.equal(session.holder, null);
  session.setOwner('model', human, session.generation);
  const generation = session.generation;
  session.viewerDisconnected(human.id);
  assert.equal(session.generation, generation, 'model continues when viewer disconnects');
  await session.action(model, generation, { type: 'type', text: '你好🙂' });
  assert.equal(session.history.at(-1).action, 'type');
  assert.ok(!JSON.stringify(session.history).includes('你好'));
});

test('input rejects invalid coordinates, unbounded text and malformed combinations before sending', () => {
  const { session, sent } = fixture();
  for (const action of [
    { type: 'click', x: 100, y: 1 }, { type: 'click', x: 1.5, y: 1 }, { type: 'type', text: 'a'.repeat(4097) },
    { type: 'key', keys: ['DO_SOMETHING'] }, { type: 'drag', x: 0, y: 0, toX: 1, toY: 1, duration: -1 },
  ]) assert.throws(() => session.action(human, 1, action), { status: 400 });
  assert.equal(sent.length, 0);
});
