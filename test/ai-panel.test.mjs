import test from 'node:test';
import assert from 'node:assert/strict';
import { createAiPanel } from '../public/ai-panel.js';

function fixture(t, api) {
  const elements = new Map();
  const previousDocument = globalThis.document;
  const element = id => {
    if (!elements.has(id)) {
      const classes = new Set();
      elements.set(id, { value: '', textContent: '', disabled: false,
        addEventListener() {}, classList: {
          toggle(name, enabled) { enabled ? classes.add(name) : classes.delete(name); },
          contains: name => classes.has(name),
        },
      });
    }
    return elements.get(id);
  };
  globalThis.document = { getElementById: element };
  t.after(() => { globalThis.document = previousDocument; });
  const state = { session: { id: 'first', state: 'connected', owner: 'human' }, actor: { id: 'operator' } };
  const panel = createAiPanel({ api, getSession: () => state.session, getActor: () => state.actor,
    canStart: () => true, notice() {} });
  return { panel, state, element };
}

for (const change of ['session', 'actor', 'run']) {
  test(`AI recovery snapshot cannot overwrite a changed ${change}`, async t => {
    let respond;
    const f = fixture(t, () => new Promise(resolve => { respond = resolve; }));
    f.panel.showEvent({ type: 'error', runId: 'run-one', message: 'provider unavailable' });
    if (change === 'session') f.state.session = { id: 'second' };
    if (change === 'actor') f.state.actor = { id: 'other-operator' };
    if (change === 'run') f.panel.showEvent({ type: 'started', runId: 'run-two' });
    respond({ runId: 'run-one', status: 'error', output: 'stale output',
      recovery: { runId: 'run-one', prompt: 'old goal', steps: 1 } });
    await new Promise(setImmediate);
    assert.notEqual(f.element('ai-output').textContent, 'stale output');
    assert.equal(f.element('ai-recovery').classList.contains('hidden'), true);
  });
}

test('AI panel restores a current checkpoint and clears it on disconnect', async t => {
  const f = fixture(t, async () => ({ runId: 'current', status: 'error', output: 'checkpoint',
    recovery: { runId: 'current', prompt: 'continue task', steps: 2, pending: 'click' } }));
  f.panel.showEvent({ type: 'error', runId: 'current' });
  await new Promise(setImmediate);
  assert.equal(f.element('ai-output').textContent, 'checkpoint');
  assert.equal(f.element('ai-recovery').classList.contains('hidden'), false);
  assert.equal(f.element('ai-resume').disabled, true);
  f.panel.disconnect();
  f.panel.update();
  assert.equal(f.element('ai-recovery').classList.contains('hidden'), true);
});
