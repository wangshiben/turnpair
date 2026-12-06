import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createModelState,
  applyModelEvent,
  modelSnapshot,
  modelStatusText,
} from '../public/model-state.js';

const view = { configured: true, modelHasControl: true, now: 1000 };

test('round and tool progress survive text deltas and repeated UI refreshes', () => {
  let state = applyModelEvent(createModelState(), {
    type: 'round',
    round: 3,
    provider: 'test',
    model: 'model',
  });
  const label = modelStatusText(state, view);
  state = applyModelEvent(state, { type: 'delta', text: 'Working' });
  assert.equal(modelStatusText(state, view), label);
  assert.equal(modelStatusText(state, { ...view, modelHasControl: false }), label);
  state = applyModelEvent(state, { type: 'tool_start', action: 'click' });
  state = applyModelEvent(state, { type: 'delta', text: '…' });
  assert.equal(modelStatusText(state, view), '模型正在操作桌面 · click');
  assert.equal(state.output, 'Working…');
});

test('retry countdown is derived from state and clears when work resumes', () => {
  let state = applyModelEvent(createModelState(), { type: 'started' });
  state = applyModelEvent(state, { type: 'retrying', attempt: 2, waitMs: 5000 }, 1000);
  assert.match(modelStatusText(state, { ...view, now: 2000 }), /4 秒后第 2 次重试/);
  state = applyModelEvent(state, { type: 'text_reset', text: 'Last progress' });
  assert.match(modelStatusText(state, { ...view, now: 3000 }), /3 秒后第 2 次重试/);
  state = applyModelEvent(state, { type: 'round', round: 4 });
  assert.equal(state.retryAt, 0);
  assert.match(modelStatusText(state, view), /第 4 轮/);
});

test('completion and restart clear stale action, error and recovery details', () => {
  let state = applyModelEvent(createModelState(), { type: 'tool_start', action: 'click' });
  state = applyModelEvent(state, { type: 'completed' });
  assert.equal(modelStatusText(state, view), '已完成');
  state = applyModelEvent(state, { type: 'error', message: 'Unavailable' });
  assert.equal(modelStatusText(state, view), 'Unavailable');
  state.recovery = { runId: 'old-run' };
  state = applyModelEvent(state, { type: 'started', output: 'Resumed' });
  assert.equal(state.recovery, null);
  assert.equal(state.output, 'Resumed');
  assert.equal(modelStatusText(state, view), '启动中 · 模型持有控制权');
});

test('reconnected snapshots preserve error and retry information without duplicating output', () => {
  const state = modelSnapshot({
    status: 'error',
    output: 'Unavailable',
    recovery: { runId: 'r' },
    events: [{ type: 'error', message: 'Unavailable' }],
  });
  assert.equal(state.output, 'Unavailable');
  assert.equal(modelStatusText(state, view), 'Unavailable');
  assert.equal(state.recovery.runId, 'r');
  const retrying = modelSnapshot({ active: true, retryAt: 6000 });
  assert.match(modelStatusText(retrying, view), /5 秒后重试/);
});
