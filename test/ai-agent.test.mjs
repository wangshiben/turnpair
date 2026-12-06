import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OpenAIComputerAgent } from '../src/ai-agent.mjs';
import { ModelCheckpoints } from '../src/model-checkpoints.mjs';

const operator = { role: 'human', id: 'operator' };

class FakeSession extends EventEmitter {
  id = 'shared-session';
  owner = 'human';
  holder = operator.id;
  generation = 1;
  closed = false;
  actions = [];
  desktop = { nodeId: 'node//test-desktop', state: 'connected', frame: { canvas: { width: 800, height: 600 }, updatedAt: new Date().toISOString() } };

  status() { return { id: this.id, owner: this.owner, generation: this.generation, state: this.desktop.state }; }
  check(actor, generation) {
    if (this.closed || generation !== this.generation || actor.role !== this.owner || (actor.role === 'human' && actor.id !== this.holder)) {
      throw new Error('Control changed');
    }
  }
  setOwner(owner, actor, expectedGeneration) {
    assert.equal(expectedGeneration, this.generation);
    this.generation++;
    this.owner = owner;
    this.holder = owner === 'human' ? actor.id : null;
    this.emit('state', this.status());
    return this.status();
  }
  async action(actor, generation, action) {
    this.check(actor, generation);
    this.actions.push(action);
    this.emit('state', this.status());
  }
}

const responseEvent = (type, values = {}) => ({ type, ...values });
function sse(events) {
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    status: 200, headers: { 'Content-Type': 'text/event-stream' },
  });
}

function completed(output = []) {
  return responseEvent('response.completed', { response: { status: 'completed', output } });
}

function finish(result) {
  return { type: 'function_call', name: 'computer', call_id: 'done', arguments: JSON.stringify({ action: 'finish', result }) };
}

function fixture(fetchImpl) {
  const session = new FakeSession();
  const agent = new OpenAIComputerAgent({ fetchImpl, captureScreenshot: async () => ({ bytes: Buffer.from('jpeg') }) });
  agent.setConfig(operator.id, { provider: 'OpenAI', model: 'gpt-test', apiKey: 'secret-test-key' });
  session.on('state', () => agent.sessionChanged(session));
  return { session, agent };
}

test('model configuration survives agent recreation and accepts an omitted key for hot updates', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-desktop-model-'));
  const file = path.join(directory, 'model-config.json');
  const first = new OpenAIComputerAgent({ configFile: file });
  first.setConfig(operator.id, { provider: 'OpenAI', model: 'gpt-persisted', reasoningEffort: 'high', baseUrl: 'https://api.openai.com/v1', apiKey: 'persisted-key' });
  first.close();
  const second = new OpenAIComputerAgent({ configFile: file });
  assert.deepEqual(second.getConfig('new-login'), {
    configured: true, provider: 'OpenAI', model: 'gpt-persisted', reasoningEffort: 'high', baseUrl: 'https://api.openai.com/v1', keyConfigured: true,
  });
  second.setConfig('new-login', { provider: 'OpenAI', model: 'gpt-updated', baseUrl: 'https://api.openai.com/v1', apiKey: '' });
  assert.equal(second.config.apiKey, 'persisted-key');
  assert.throws(() => second.setConfig('new-login', { provider: 'OpenAI', model: 'gpt-updated', reasoningEffort: 'invalid' }), /思考强度/);
  assert.throws(() => second.setConfig('new-login', { provider: 'other', model: 'test', baseUrl: 'https://other.example/v1' }), /API Key/);
  assert.equal(second.config.baseUrl, 'https://api.openai.com/v1');
  assert.throws(() => second.setConfig('new-login', { provider: 'other', model: 'test', apiKey: 'bad\nheader' }), /API Key/);
  second.clearConfig('new-login');
  second.close();
  const third = new OpenAIComputerAgent({ configFile: file });
  assert.equal(third.getConfig('another-login').configured, false);
  third.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test('uses Responses API streaming, assembles function arguments, and returns control after the task', async () => {
  const requests = [];
  const reasoning = { type: 'reasoning', id: 'rs-1', summary: [], encrypted_content: 'opaque-test-item' };
  const call = { type: 'function_call', id: 'item-1', call_id: 'call-1', name: 'computer', arguments: '{"action":"click","x":12,"y":34}' };
  const fetchImpl = async (url, init) => {
    assert.equal(new URL(url).pathname, '/v1/responses');
    assert.equal(init.headers.Authorization, 'Bearer secret-test-key');
    const body = JSON.parse(init.body);
    requests.push(body);
    assert.equal(body.stream, true);
    assert.equal('reasoning' in body, false);
    assert.equal(body.store, false);
    assert.ok(body.instructions);
    assert.ok(Array.isArray(body.input));
    assert.equal('messages' in body, false);
    assert.deepEqual(body.tools[0], {
      type: 'function', name: 'computer', description: body.tools[0].description, parameters: body.tools[0].parameters,
    });
    if (requests.length === 1) {
      const firstUsers = body.input.filter(item => item.role === 'user');
      assert.ok(firstUsers.some(item => item.content.some(part => part.type === 'input_image' && part.image_url.startsWith('data:image/jpeg;base64,'))));
      return sse([
        responseEvent('response.output_item.added', { item: { type: 'function_call', id: call.id, call_id: call.call_id, name: call.name, arguments: '' } }),
        responseEvent('response.function_call_arguments.delta', { item_id: call.id, delta: '{"action":"click",' }),
        responseEvent('response.function_call_arguments.delta', { item_id: call.id, delta: '"x":12,"y":34}' }),
        responseEvent('response.output_item.done', { item: call }),
        completed([reasoning, call]),
      ]);
    }
    assert.ok(body.input.some(item => item.type === 'function_call_output' && item.call_id === 'call-1' && item.output === 'Click completed.'));
    assert.deepEqual(body.input.find(item => item.type === 'reasoning'), reasoning);
    return sse([
      responseEvent('response.output_text.delta', { delta: '任务完成。' }),
      completed([finish('已看到结果。')]),
    ]);
  };
  const { session, agent } = fixture(fetchImpl);
  const started = agent.start(session, operator, { generation: session.generation, prompt: '点击按钮' });
  assert.equal(session.owner, 'model');
  assert.equal(started.generation, session.generation);
  await agent.runs.get(session.id).promise;
  assert.equal(requests.length, 2, JSON.stringify(agent.status(session.id)));
  assert.deepEqual(session.actions, [{ type: 'click', x: 12, y: 34, button: 'left', count: 1 }]);
  assert.equal(session.owner, 'human');
  assert.equal(agent.status(session.id).status, 'completed');
  assert.match(agent.status(session.id).output, /已看到结果。$/);
  assert.equal(JSON.stringify(agent.getConfig(operator.id)).includes('secret-test-key'), false);
  assert.equal(JSON.stringify(agent.status(session.id)).includes('secret-test-key'), false);
  agent.close();
});

test('hot configuration replacement aborts the old request and retries the same Responses input', async () => {
  let firstStarted;
  const started = new Promise(resolve => { firstStarted = resolve; });
  let count = 0;
  const fetchImpl = async (url, init) => {
    count++;
    if (count === 1) {
      firstStarted();
      return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    }
    assert.equal(new URL(url).origin, 'https://provider-two.example');
    assert.equal(init.headers.Authorization, 'Bearer replacement-key');
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'new-model');
    assert.equal(body.stream, true);
    assert.deepEqual(body.reasoning, { effort: 'high' });
    const lastUser = body.input.filter(item => item.role === 'user').at(-1);
    assert.ok(lastUser.content.some(part => part.type === 'input_image'));
    return sse([completed([finish('done')])]);
  };
  const { session, agent } = fixture(fetchImpl);
  agent.start(session, operator, { generation: session.generation, prompt: '检查桌面' });
  await started;
  agent.setConfig(operator.id, { provider: 'New provider', model: 'new-model', reasoningEffort: 'high', apiKey: 'replacement-key', baseUrl: 'https://provider-two.example/v1' });
  await agent.runs.get(session.id).promise;
  assert.equal(count, 2);
  assert.ok(agent.status(session.id).events.some(event => event.type === 'reconfiguring'));
  assert.equal(agent.status(session.id).output, 'done', JSON.stringify(agent.status(session.id)));
  assert.equal(JSON.stringify(agent.status(session.id)).includes('replacement-key'), false);
  agent.close();
});

test('manual takeover aborts the active model request and preserves human control', async () => {
  let firstStarted;
  const started = new Promise(resolve => { firstStarted = resolve; });
  const fetchImpl = async (_url, init) => {
    firstStarted();
    return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  };
  const { session, agent } = fixture(fetchImpl);
  agent.start(session, operator, { generation: session.generation, prompt: '检查桌面' });
  await started;
  session.setOwner('human', operator, session.generation);
  agent.sessionChanged(session);
  await agent.runs.get(session.id).promise;
  assert.equal(agent.status(session.id).status, 'interrupted');
  assert.equal(session.owner, 'human');
  assert.equal(session.actions.length, 0);
  agent.close();
});

const clickCall = { type: 'function_call', name: 'computer', call_id: 'click-1', arguments: '{"action":"click","x":1,"y":1}' };

test('stale screenshots cannot authorize a click or confirm completion', async () => {
  let requests = 0;
  const blocked = { ...finish(''), call_id: 'blocked', arguments: JSON.stringify({ action: 'blocked', result: 'Screen unavailable.' }) };
  const responses = [clickCall, finish('done'), blocked];
  const { agent, session } = fixture(async () => sse([completed([responses[requests++]])]));
  agent.captureScreenshot = async () => ({ bytes: Buffer.from('old frame'), confirmed: false });
  agent.start(session, operator, { prompt: 'inspect', generation: 1 });
  await agent.runs.get(session.id).promise;
  assert.equal(requests, 3);
  assert.equal(session.actions.length, 0);
  assert.equal(agent.status(session.id).status, 'blocked');
  assert.equal(session.owner, 'human');
});

for (const interrupt of ['after the action', 'during the action']) {
  test(`restores encrypted progress and the same run ID on restart ${interrupt}`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'model-resume-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const configFile = path.join(directory, 'model.json');
    const store = () => new ModelCheckpoints(configFile, 'gateway-secret');
    const ready = Promise.withResolvers(), actionReturn = Promise.withResolvers();
    let firstRequests = 0;
    const steps = interrupt === 'after the action' ? 25 : 1;
    const first = fixture(async (_url, init) => {
      if (++firstRequests <= steps) return sse([completed([{ ...clickCall, call_id: 'click-' + firstRequests }])]);
      ready.resolve();
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    });
    first.agent.checkpoints = store();
    if (interrupt === 'during the action') first.agent.sendAction = async (_session, actor, generation, action) => {
      await first.session.action(actor, generation, action);
      ready.resolve();
      await actionReturn.promise;
    };
    const prompt = 'private test goal';
    const { runId } = first.agent.start(first.session, operator, { prompt, generation: 1 });
    await ready.promise;
    first.agent.close();
    actionReturn.resolve();
    await first.agent.runs.get(first.session.id).promise;
    assert.equal(first.session.actions.length, steps);
    const bytes = fs.readFileSync(store().file(first.session.desktop.nodeId));
    assert.equal(bytes.includes(prompt), false);

    let nextRequests = 0;
    const second = fixture(async (_url, init) => {
      const input = JSON.parse(init.body).input;
      assert.equal(input[0].content[0].text, prompt);
      assert.match(JSON.stringify(input), /Click completed|Operator verified the action took effect/);
      assert.match(JSON.stringify(input), /input_image/);
      return sse([completed([nextRequests++ ? finish('Verified after restart.') : clickCall])]);
    });
    second.agent.checkpoints = store();
    const other = { role: 'human', id: 'other-login' };
    assert.equal(second.agent.statusFor(second.session, other).recovery, undefined);
    const recovery = second.agent.statusFor(second.session, operator).recovery;
    assert.equal(recovery.runId, runId);
    assert.equal(recovery.steps, steps);
    const request = { resumeRunId: runId, generation: 1 };
    if (interrupt === 'during the action') {
      assert.match(recovery.pending, /click/);
      assert.throws(() => second.agent.start(second.session, operator, request), { code: 'unconfirmed_action' });
      assert.equal(second.session.owner, 'human');
      request.pendingOutcome = 'applied';
    } else assert.equal(recovery.pending, null);
    assert.equal(second.agent.start(second.session, operator, request).runId, runId);
    await second.agent.runs.get(second.session.id).promise;
    assert.equal(second.session.actions.length, 0);
    assert.equal(second.agent.status(second.session.id).status, 'completed');
    assert.equal(store().read(second.session.desktop.nodeId), null);
  });
}

test('a rejected provider credential preserves progress for the operator after correction', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-recovery-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let requests = 0;
  const { agent, session } = fixture(async (_url, init) => {
    requests++;
    if (requests === 1) return sse([completed([clickCall])]);
    if (requests === 2) return new Response(null, { status: 401 });
    const { input } = JSON.parse(init.body);
    assert.equal(input[0].content[0].text, 'inspect after clicking');
    assert.match(JSON.stringify(input), /Click completed/);
    return sse([completed([finish('verified')])]);
  });
  agent.checkpoints = new ModelCheckpoints(path.join(directory, 'model.json'), 'test-secret');
  const { runId } = agent.start(session, operator, { prompt: 'inspect after clicking', generation: 1 });
  await agent.runs.get(session.id).promise;
  const { recovery, status } = agent.statusFor(session, operator);
  assert.equal(status, 'error');
  assert.equal(recovery.runId, runId);
  assert.equal(recovery.steps, 1);
  agent.start(session, operator, { resumeRunId: runId, generation: session.generation });
  await agent.runs.get(session.id).promise;
  assert.equal(agent.statusFor(session, operator).status, 'completed');
  assert.equal(session.actions.length, 1);
  assert.equal(agent.checkpoints.read(session.desktop.nodeId), null);
});

for (const fault of ['503', '429', 'network', 'partial stream']) {
  test(`a ${fault} between tool calls resumes the same task without repeating input`, async () => {
    let requests = 0;
    const failures = fault === '503' ? 2 : 1;
    const { agent, session } = fixture(async (_url, init) => {
      requests++;
      const observations = JSON.parse(init.body).input.filter(item => JSON.stringify(item).includes('provider connection was interrupted'));
      assert.ok(observations.length <= 1);
      if (requests === 1 || requests === failures + 2) return sse([completed([clickCall])]);
      if (requests <= failures + 1) {
        if (fault === 'network') throw new TypeError('fetch failed');
        if (fault === 'partial stream') return sse([responseEvent('response.output_text.delta', { delta: 'discard partial' })]);
        return new Response(null, { status: Number(fault), headers: { 'Retry-After': '0' } });
      }
      return sse([completed([finish('verified')])]);
    });
    agent.start(session, operator, { prompt: 'click once', generation: 1 });
    await agent.runs.get(session.id).promise;
    const status = agent.status(session.id);
    assert.equal(status.status, 'completed');
    assert.equal(status.output, 'verified');
    assert.equal(requests, failures + 3);
    assert.equal(session.actions.length, 1);
    assert.equal(status.events.filter(e => e.type === 'retrying').length, failures);
    assert.equal(session.owner, 'human');
  });
}

test('takeover cancels Retry-After without a later request', async () => {
  let requests = 0;
  const { agent, session } = fixture(async () => {
    requests++;
    return new Response(null, { status: 429, headers: { 'Retry-After': '600' } });
  });
  agent.on('event', ({ event }) => {
    if (event.type !== 'retrying') return;
    assert.equal(event.waitMs, 600_000);
    session.setOwner('human', operator, session.generation);
  });
  agent.start(session, operator, { prompt: 'inspect screen', generation: 1 });
  await agent.runs.get(session.id).promise;
  assert.equal(agent.status(session.id).status, 'interrupted');
  assert.equal(requests, 1);
});

test('long tasks retain goal and action history within the image budget, including after a context error', async () => {
  let calls = 0, rejected = false;
  const { agent, session } = fixture(async (_url, init) => {
    const { input } = JSON.parse(init.body);
    assert.equal(input[0].content[0].text, 'test 25 steps');
    const images = input.flatMap(item => item.content || []).filter(part => part.type === 'input_image');
    assert.ok(images.length >= 1 && images.length <= 2);
    if (calls === 5 && !rejected) {
      rejected = true;
      return Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 });
    }
    if (calls === 5) {
      assert.equal(images.length, 1);
      assert.match(JSON.stringify(input), /Click completed/);
    }
    if (calls === 25) return sse([completed([finish('verified')])]);
    return sse([completed([{ ...clickCall, call_id: 'click-' + ++calls }])]);
  });
  agent.start(session, operator, { prompt: 'test 25 steps', generation: 1 });
  await agent.runs.get(session.id).promise;
  assert.equal(agent.status(session.id).status, 'completed');
  assert.equal(session.actions.length, 25);
  assert.equal(rejected, true);
});

test('an empty response or a plan alone never reports success', async () => {
  let requests = 0;
  const { agent, session } = fixture(async () => sse([completed(requests++ ? [
    { type: 'message', content: [{ type: 'output_text', text: 'I will inspect the screen.' }] },
  ] : [])]));
  agent.start(session, operator, { prompt: 'click', generation: 1 });
  await agent.runs.get(session.id).promise;
  assert.equal(agent.status(session.id).status, 'error');
  assert.equal(requests, 2);
  assert.equal(session.actions.length, 0);
  assert.equal(session.owner, 'human');
});
