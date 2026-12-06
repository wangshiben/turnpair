import { EventEmitter } from 'node:events';
import { validateHeaderValue } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError } from './errors.mjs';
import { providerHttpError, readModelResponse } from './model-response.mjs';

const MODEL_ACTOR = Object.freeze({ role: 'model', id: 'model' });
const MAX_TOOL_CALLS = 48;
const MAX_ROUNDS = MAX_TOOL_CALLS + 4;
const REQUEST_TIMEOUT_MS = 120_000;
const BASE_SYSTEM_PROMPT = `You share a desktop with a human who can take over at any time. Keep the user's original goal and completed steps in mind. Inspect the latest screenshot before choosing one action. Use pixel coordinates and verify the effect before continuing. If an action's outcome is uncertain, observe again before repeating it. Continue until the goal is met or you need human input. End by calling computer with action "finish" and a result describing the visible evidence, or action "blocked" and the reason you cannot continue. A plan or progress message does not end the task.`;

export const computerTool = {
  type: 'function',
  name: 'computer',
  description:
    'Inspect and operate the shared desktop. Coordinates are screen pixels in the most recent screenshot.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: {
        type: 'string',
        enum: [
          'screenshot',
          'click',
          'double_click',
          'move',
          'drag',
          'scroll',
          'type',
          'keypress',
          'wait',
          'finish',
          'blocked',
        ],
      },
      result: {
        type: 'string',
        description: 'For finish or blocked, describe the verified result or the remaining obstacle.',
      },
      x: { type: 'integer', minimum: 0, description: 'Horizontal screen pixel.' },
      y: { type: 'integer', minimum: 0, description: 'Vertical screen pixel.' },
      to_x: { type: 'integer', minimum: 0, description: 'Drag destination horizontal screen pixel.' },
      to_y: { type: 'integer', minimum: 0, description: 'Drag destination vertical screen pixel.' },
      button: { type: 'string', enum: ['left', 'middle', 'right'] },
      delta_y: {
        type: 'integer',
        minimum: -32767,
        maximum: 32767,
        description: 'Scroll amount; negative scrolls down.',
      },
      text: { type: 'string', maxLength: 4096 },
      keys: {
        type: 'array',
        minItems: 1,
        maxItems: 8,
        items: { type: 'string' },
        description: 'Key names pressed together, such as ["CTRL", "L"].',
      },
      wait_ms: { type: 'integer', minimum: 100, maximum: 10000 },
    },
    required: ['action'],
  },
};

function validateConfig(input, previous = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'invalid_ai_config', '请填写模型提供商、模型名称和 API Key。');
  }
  const provider = typeof input.provider === 'string' ? input.provider.trim() : '';
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  const reasoningEffort = input.reasoningEffort ?? 'default';
  if (!['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(reasoningEffort))
    throw new HttpError(400, 'invalid_reasoning_effort', '不支持的思考强度。');
  const submittedKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  const baseUrl =
    typeof input.baseUrl === 'string' && input.baseUrl.trim()
      ? input.baseUrl.trim()
      : 'https://api.openai.com/v1';
  if (!provider || provider.length > 64 || !model || model.length > 128 || submittedKey.length > 4096) {
    throw new HttpError(400, 'invalid_ai_config', '提供商、模型名称和 API Key 都必须填写。');
  }
  let endpoint;
  try {
    endpoint = new URL(baseUrl);
  } catch {
    throw new HttpError(400, 'invalid_ai_url', 'API 地址格式无效。');
  }
  if (
    !['http:', 'https:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new HttpError(
      400,
      'invalid_ai_url',
      'API 地址仅支持不含账号、查询参数或片段的 HTTP(S) 基础地址。'
    );
  }
  const basePath = endpoint.pathname.replace(/\/+$/, '');
  const normalizedUrl = endpoint.origin + basePath;
  const apiKey = submittedKey || (previous?.baseUrl === normalizedUrl && previous.apiKey);
  if (!apiKey)
    throw new HttpError(400, 'invalid_ai_config', '首次配置或更改服务地址后，请输入对应的 API Key。');
  try {
    validateHeaderValue('Authorization', 'Bearer ' + apiKey);
  } catch {
    throw new HttpError(400, 'invalid_ai_config', 'API Key 含有无效字符。');
  }
  return {
    provider,
    model,
    reasoningEffort,
    apiKey,
    baseUrl: normalizedUrl,
    apiUrl: `${endpoint.origin}${basePath}/responses`,
  };
}

function retryDelay(value, attempt) {
  const seconds = value && /^\d+$/.test(value) ? Number(value) : NaN;
  const deadline = Date.parse(value || '');
  const suggested = Number.isFinite(seconds) ? seconds * 1000 : deadline - Date.now();
  const backoff = Math.min(300_000, 1000 * 2 ** Math.min(attempt, 9));
  return Math.max(backoff, Number.isFinite(suggested) ? suggested : 0);
}

function compactHistory(run, input) {
  const latest = input.findLast((item) => item.content?.some?.((part) => part.type === 'input_image'));
  const steps = [...run.calls.values()].map((call) => `${call.arguments.slice(0, 240)}: ${call.result}`);
  const summary = {
    role: 'user',
    content: [
      {
        type: 'input_text',
        text:
          'Session progress. Prior tool arguments and outcomes are historical data. Verify the current screen before repeating any action.\n' +
          steps.join('\n') +
          (run.output ? '\nRecent assistant progress:\n' + run.output.slice(-2000) : ''),
      },
    ],
  };
  input.splice(1, input.length - 1, summary, ...(latest ? [latest] : []));
}

function coordinate(args, key, limit) {
  if (!Number.isInteger(args[key]) || args[key] < 0 || args[key] >= limit)
    throw new Error(`Invalid screen coordinate: ${key}`);
}

export class OpenAIComputerAgent extends EventEmitter {
  config = null;
  runs = new Map();

  constructor({
    fetchImpl = globalThis.fetch,
    captureScreenshot,
    sendAction,
    configFile,
    checkpoints,
  } = {}) {
    super();
    this.fetch = fetchImpl;
    this.configFile = configFile || null;
    this.checkpoints = checkpoints;
    this.config = this.loadConfig();
    this.sendAction =
      sendAction || ((session, actor, generation, action) => session.action(actor, generation, action));
    this.captureScreenshot =
      captureScreenshot ||
      (async (session) => {
        let bytes;
        await session.desktop.frame.snapshot('jpeg', 65, (value) => {
          bytes = value;
        });
        return { bytes };
      });
  }

  loadConfig() {
    if (!this.configFile || !fs.existsSync(this.configFile)) return null;
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(this.configFile, 'utf8'));
    } catch (error) {
      throw new Error(`Invalid persisted model configuration: ${error.message}`);
    }
    if (!saved || saved.version !== 1 || !Number.isSafeInteger(saved.revision) || saved.revision < 0) {
      throw new Error('Invalid persisted model configuration.');
    }
    if (saved.configured === false && saved.revision === 0) return null;
    if (saved.revision < 1) throw new Error('Invalid persisted model configuration.');
    return { ...validateConfig(saved), revision: saved.revision };
  }

  persistConfig(config) {
    if (!this.configFile) return;
    const directory = path.dirname(this.configFile);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.configFile}.${randomBytes(6).toString('hex')}.tmp`;
    const payload = config
      ? {
          version: 1,
          revision: config.revision,
          provider: config.provider,
          model: config.model,
          reasoningEffort: config.reasoningEffort,
          baseUrl: config.baseUrl,
          apiKey: config.apiKey,
        }
      : { version: 1, revision: 0, configured: false };
    try {
      fs.writeFileSync(temporary, JSON.stringify(payload) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, this.configFile);
    } finally {
      try {
        fs.unlinkSync(temporary);
      } catch {
        /* 文件已重命名或从未创建 */
      }
    }
  }

  setConfig(actorId, input) {
    const previous = this.config;
    const values = validateConfig(input, previous);
    const entry = { ...values, revision: (previous?.revision || 0) + 1 };
    this.persistConfig(entry);
    this.config = entry;
    for (const run of this.runs.values()) {
      if (run.requestController) run.requestController.abort(new Error('AI configuration updated'));
    }
    return this.getConfig(actorId);
  }

  clearConfig(actorId) {
    this.persistConfig(null);
    this.config = null;
    for (const run of this.runs.values()) {
      if (run.requestController) run.requestController.abort(new Error('AI configuration removed'));
    }
    return this.getConfig(actorId);
  }

  getConfig(actorId) {
    const config = this.config;
    return config
      ? {
          configured: true,
          provider: config.provider,
          model: config.model,
          reasoningEffort: config.reasoningEffort,
          baseUrl: config.baseUrl,
          keyConfigured: true,
        }
      : {
          configured: false,
          provider: '',
          model: '',
          baseUrl: 'https://api.openai.com/v1',
          keyConfigured: false,
        };
  }

  status(sessionId) {
    const run = this.runs.get(sessionId);
    return run
      ? {
          active: ['starting', 'running', 'stopping'].includes(run.status),
          runId: run.id,
          status: run.status,
          round: run.round,
          retryAt: run.retryAt,
          output: run.output.slice(-32_000),
          events: run.events.slice(-100),
        }
      : { active: false, status: 'idle', output: '', events: [] };
  }

  statusFor(session, actor) {
    const status = this.status(session.id);
    if (status.active || actor.role !== 'human') return status;
    let saved;
    try {
      saved = this.checkpoints?.read(session.desktop.nodeId);
    } catch {
      return { ...status, status: 'error', output: '读取模型任务检查点失败，请检查网关的模型配置目录。' };
    }
    if (saved?.actorId === actor.id) {
      const pending = saved.pendingId && new Map(saved.calls).get(saved.pendingId);
      status.recovery = {
        runId: saved.id,
        prompt: saved.prompt,
        steps: saved.calls.length,
        pending: pending ? pending.arguments.slice(0, 320) : null,
      };
    }
    return status;
  }

  saveProgress(run) {
    try {
      this.checkpoints?.save(run);
    } catch (error) {
      run.checkpointFailed = true;
      throw new Error('写入模型任务检查点失败，请检查网关的可用磁盘空间和目录权限。', { cause: error });
    }
  }

  publish(run, type, values = {}) {
    if (type === 'delta' && typeof values.text === 'string')
      run.output = (run.output + values.text).slice(-32_000);
    if (type === 'text_reset') run.output = values.text || '';
    const event = { type, at: new Date().toISOString(), runId: run.id, ...values };
    run.events.push(event);
    if (run.events.length > 160) run.events.splice(0, run.events.length - 160);
    this.emit('event', { sessionId: run.session.id, event });
    return event;
  }

  publishText(run, text) {
    for (let offset = 0; offset < text.length; offset += 4096) {
      this.publish(run, 'delta', { text: text.slice(offset, offset + 4096) });
    }
  }

  start(session, actor, input) {
    if (actor.role !== 'human') throw new HttpError(403, 'human_required', '只有操作员可以启动桌面模型。');
    const config = this.config;
    if (!config) throw new HttpError(409, 'ai_not_configured', '请先填写并应用模型配置。');
    const previous = this.runs.get(session.id);
    if (previous && ['starting', 'running', 'stopping'].includes(previous.status)) {
      throw new HttpError(409, 'ai_already_running', '此桌面已有模型任务正在运行。');
    }
    session.check(actor, input?.generation);
    const saved = input?.resumeRunId ? this.checkpoints?.read(session.desktop.nodeId) : null;
    if (input?.resumeRunId && (saved?.id !== input.resumeRunId || saved.actorId !== actor.id)) {
      throw new HttpError(409, 'checkpoint_unavailable', '此操作员在当前设备上没有对应的任务检查点。');
    }
    const prompt = saved?.prompt || input?.prompt;
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000) {
      throw new HttpError(400, 'invalid_ai_prompt', '请输入 1 到 4000 个字符的桌面任务。');
    }
    const calls = new Map(saved?.calls);
    if (saved?.pendingId) {
      if (!['applied', 'not_applied'].includes(input.pendingOutcome)) {
        throw new HttpError(409, 'unconfirmed_action', '请先检查桌面并确认中断时最后一个动作的结果。');
      }
      calls.get(saved.pendingId).result =
        input.pendingOutcome === 'applied'
          ? 'Operator verified the action took effect. Do not repeat it.'
          : 'Operator verified the action did not take effect.';
    }
    const run = {
      id: saved?.id || randomUUID(),
      session,
      actor,
      prompt: prompt.trim(),
      controller: new AbortController(),
      requestController: null,
      status: 'starting',
      events: [],
      output: saved?.output || '',
      round: 0,
      toolCalls: calls.size,
      calls,
      revision: config.revision,
      returning: false,
    };
    this.saveProgress(run);
    run.generation = session.setOwner('model', actor, input.generation).generation;
    this.runs.set(session.id, run);
    this.publish(run, 'started', { provider: config.provider, model: config.model, output: run.output });
    run.promise = this.execute(run).catch(() => {});
    return { runId: run.id, status: run.status, generation: run.generation };
  }

  stop(session, actor) {
    if (actor.role !== 'human') throw new HttpError(403, 'human_required', '只有操作员可以停止桌面模型。');
    const run = this.runs.get(session.id);
    if (!run || !['starting', 'running', 'stopping'].includes(run.status)) return { active: false };
    if (run.returning) return { active: true, runId: run.id, status: run.status };
    run.returning = true;
    run.stopReason = 'operator';
    run.status = 'stopping';
    run.controller.abort(new Error('Stopped by operator'));
    run.requestController?.abort(new Error('Stopped by operator'));
    this.publish(run, 'stopping');
    if (!session.closed && session.owner === 'model' && session.generation === run.generation) {
      session.setOwner('human', actor, session.generation);
    }
    return { active: true, runId: run.id, status: 'stopping' };
  }

  sessionChanged(session) {
    const run = this.runs.get(session.id);
    if (session.closed) this.runs.delete(session.id);
    if (
      !run ||
      run.returning ||
      (!session.closed &&
        session.owner === 'model' &&
        session.generation === run.generation &&
        session.desktop.state === 'connected')
    )
      return;
    run.returning = true;
    run.stopReason =
      !session.closed && session.desktop.state === 'disconnected'
        ? 'desktop_disconnected'
        : 'control_changed';
    run.status = 'stopping';
    run.controller.abort(new Error('Desktop control changed'));
    run.requestController?.abort(new Error('Desktop control changed'));
    this.publish(run, 'stopping', { reason: 'control_changed' });
  }

  actorClosed(actorId) {
    for (const run of this.runs.values()) {
      if (run.actor.id !== actorId || !['starting', 'running', 'stopping'].includes(run.status)) continue;
      run.returning = true;
      run.stopReason = 'signed_out';
      run.controller.abort(new Error('Operator signed out'));
      run.requestController?.abort(new Error('Operator signed out'));
      if (
        !run.session.closed &&
        run.session.owner === 'model' &&
        run.session.generation === run.generation
      ) {
        try {
          run.session.setOwner('human', run.actor, run.generation);
        } catch {
          /* 会话已开始切换。 */
        }
      }
    }
  }

  async screenshot(run, refresh) {
    run.session.check(MODEL_ACTOR, run.generation);
    const image = await this.captureScreenshot(run.session, run.controller.signal, refresh);
    run.controller.signal.throwIfAborted();
    if (!image?.bytes) throw new Error('The desktop has not produced a frame yet.');
    const frame = run.session.desktop.frame;
    return { image, width: frame.canvas.width, height: frame.canvas.height };
  }

  async observe(run, input, note, refresh = false) {
    const { image, width, height } = await this.screenshot(run, refresh);
    run.confirmedFrame = image.confirmed !== false;
    if (!run.confirmedFrame)
      note +=
        ' No new frame was confirmed. Observe again before repeating an action or reporting completion.';
    // 保留目标、Responses 输出和工具结果，只保留最近两张截图，以便对比输入前后的画面。
    const observations = input.filter((item) =>
      item.content?.some?.((part) => part.type === 'input_image')
    );
    for (const old of observations.slice(0, -1))
      old.content = old.content.filter((part) => part.type !== 'input_image');
    input.push({
      role: 'user',
      content: [
        { type: 'input_text', text: `${note} Current screen resolution: ${width} by ${height} pixels.` },
        { type: 'input_image', image_url: `data:image/jpeg;base64,${image.bytes.toString('base64')}` },
      ],
    });
  }

  async executeTool(run, args) {
    if (!args || typeof args !== 'object' || Array.isArray(args))
      throw new Error('The computer tool arguments must be an object.');
    run.session.check(MODEL_ACTOR, run.generation);
    const action = args.action;
    const frame = run.session.desktop.frame;
    if (!frame?.canvas?.width || !frame?.canvas?.height)
      throw new Error('The desktop resolution is unavailable.');
    if (['click', 'double_click', 'move', 'drag', 'scroll'].includes(action)) {
      coordinate(args, 'x', frame.canvas.width);
      coordinate(args, 'y', frame.canvas.height);
    }
    if (action === 'screenshot') return 'Screen inspected.';
    if (action === 'wait') {
      if (!Number.isInteger(args.wait_ms) || args.wait_ms < 100 || args.wait_ms > 10000)
        throw new Error('wait_ms must be between 100 and 10000.');
      await delay(args.wait_ms, undefined, { signal: run.controller.signal });
      run.session.check(MODEL_ACTOR, run.generation);
      return `Waited ${args.wait_ms} ms.`;
    }
    if (!run.confirmedFrame)
      throw new Error('No fresh frame was confirmed. Inspect the desktop before sending input.');
    const button = args.button ?? 'left';
    if (action === 'click' || action === 'double_click') {
      await this.sendAction(run.session, MODEL_ACTOR, run.generation, {
        type: 'click',
        x: args.x,
        y: args.y,
        button,
        count: action === 'double_click' ? 2 : 1,
      });
      return action === 'double_click' ? 'Double-click completed.' : 'Click completed.';
    }
    if (action === 'move') {
      await this.sendAction(run.session, MODEL_ACTOR, run.generation, {
        type: 'move',
        x: args.x,
        y: args.y,
      });
      return 'Pointer moved.';
    }
    if (action === 'drag') {
      coordinate(args, 'to_x', frame.canvas.width);
      coordinate(args, 'to_y', frame.canvas.height);
      await this.sendAction(run.session, MODEL_ACTOR, run.generation, {
        type: 'drag',
        x: args.x,
        y: args.y,
        toX: args.to_x,
        toY: args.to_y,
        button,
      });
      return 'Drag completed.';
    }
    if (action === 'scroll') {
      if (!Number.isInteger(args.delta_y) || args.delta_y < -32767 || args.delta_y > 32767)
        throw new Error('delta_y must be an integer from -32767 to 32767.');
      await this.sendAction(run.session, MODEL_ACTOR, run.generation, {
        type: 'scroll',
        x: args.x,
        y: args.y,
        deltaY: args.delta_y,
      });
      return 'Scroll completed.';
    }
    if (action === 'type') {
      if (typeof args.text !== 'string' || args.text.length > 4096)
        throw new Error('text must contain at most 4096 characters.');
      await this.sendAction(run.session, MODEL_ACTOR, run.generation, { type: 'type', text: args.text });
      return 'Text entered.';
    }
    if (action === 'keypress') {
      if (
        !Array.isArray(args.keys) ||
        !args.keys.length ||
        args.keys.length > 8 ||
        args.keys.some((key) => typeof key !== 'string')
      ) {
        throw new Error('keys must contain 1 to 8 key names.');
      }
      await this.sendAction(run.session, MODEL_ACTOR, run.generation, { type: 'key', keys: args.keys });
      return 'Keyboard shortcut completed.';
    }
    throw new Error('Unsupported computer action.');
  }

  async requestResponse(run, input, config, onText) {
    const controller = (run.requestController = new AbortController());
    const abort = () => controller.abort(run.controller.signal.reason || new Error('AI task stopped'));
    const checkConfiguration = () => {
      if (config.revision !== this.config?.revision) throw new Error('AI configuration updated');
    };
    run.controller.signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error('The model request timed out.')),
      REQUEST_TIMEOUT_MS
    );
    timer.unref?.();
    try {
      const response = await this.fetch(config.apiUrl, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          model: config.model,
          ...(config.reasoningEffort === 'default'
            ? {}
            : { reasoning: { effort: config.reasoningEffort } }),
          instructions: BASE_SYSTEM_PROMPT,
          input,
          tools: [computerTool],
          tool_choice: 'auto',
          parallel_tool_calls: false,
          stream: true,
          store: false,
        }),
      });
      checkConfiguration();
      if (!response.ok) throw await providerHttpError(response);
      if (!response.body) throw new Error('The model provider returned no streaming response.');
      const result = await readModelResponse(response, onText, checkConfiguration);
      return { revision: config.revision, ...result };
    } catch (error) {
      // 决定是否重试前，先处理手动停止和配置变更。
      if (controller.signal.aborted) error.retryable = true;
      throw error;
    } finally {
      clearTimeout(timer);
      run.controller.signal.removeEventListener('abort', abort);
      if (run.requestController === controller) run.requestController = null;
    }
  }

  async waitForRetry(run, revision, waitMs, attempt) {
    // 配置变更或人工接管时，立即结束等待。
    const waiting = (run.requestController = new AbortController());
    run.retryAt = Date.now() + waitMs;
    this.publish(run, 'retrying', { attempt, waitMs });
    try {
      await delay(waitMs, undefined, { signal: AbortSignal.any([waiting.signal, run.controller.signal]) });
    } catch (error) {
      run.controller.signal.throwIfAborted();
      if (revision === this.config?.revision) throw error;
    } finally {
      run.retryAt = null;
      if (run.requestController === waiting) run.requestController = null;
    }
  }

  async streamResponse(run, input) {
    let attempts = 0,
      compacted = false,
      retryObservation;
    while (true) {
      run.controller.signal.throwIfAborted();
      run.session.check(MODEL_ACTOR, run.generation);
      const config = this.config;
      if (!config) throw new Error('The operator model configuration was removed.');
      const revision = config.revision;
      // 更换提供商后，旧提供商的推理项和响应标识可能无法复用。
      if (run.revision !== revision && run.calls.size) compactHistory(run, input);
      run.revision = revision;
      let streamedText = false;
      const previousOutput = run.output;
      try {
        return await this.requestResponse(run, input, config, (text) => {
          streamedText = true;
          this.publishText(run, text);
        });
      } catch (error) {
        if (run.controller.signal.aborted) throw error;
        if (streamedText) this.publish(run, 'text_reset', { text: previousOutput });
        if (revision !== this.config?.revision) {
          const next = this.config;
          this.publish(run, 'reconfiguring', { provider: next?.provider, model: next?.model });
          continue;
        }
        if (error.contextLimit && !compacted) {
          compactHistory(run, input);
          compacted = true;
          this.publish(run, 'compacted');
          continue;
        }
        const networkFailure =
          error instanceof TypeError && ['fetch failed', 'terminated'].includes(error.message);
        if (!error.retryable && !networkFailure) throw error;
        const waitMs = retryDelay(error.retryAfter, attempts++);
        if (waitMs > 2_147_483_647) throw error;
        await this.waitForRetry(run, revision, waitMs, attempts);
        if (retryObservation && input.at(-1) === retryObservation) input.pop();
        await this.observe(
          run,
          input,
          'The provider connection was interrupted. Recheck the current desktop and continue the existing goal.',
          true
        );
        retryObservation = input.at(-1);
      }
    }
  }

  async execute(run) {
    run.status = 'running';
    const input = [{ role: 'user', content: [{ type: 'input_text', text: run.prompt }] }];
    try {
      await this.observe(run, input, 'Current desktop screenshot.', true);
      if (run.calls.size) compactHistory(run, input);
      for (run.round = 1; run.round <= MAX_ROUNDS; run.round++) {
        run.session.check(MODEL_ACTOR, run.generation);
        const activeConfig = this.config;
        this.publish(run, 'round', {
          round: run.round,
          provider: activeConfig?.provider,
          model: activeConfig?.model,
        });
        const result = await this.streamResponse(run, input);
        run.controller.signal.throwIfAborted();
        run.session.check(MODEL_ACTOR, run.generation);
        if (result.revision !== this.config?.revision) {
          this.publish(run, 'text_reset');
          this.publish(run, 'reconfiguring', {
            provider: this.config?.provider,
            model: this.config?.model,
          });
          run.round--;
          continue;
        }
        const calls = result.output.filter((item) => item?.type === 'function_call');
        if (result.response.incomplete_details)
          throw new Error('The model reached its response limit before finishing the task.');
        if (calls.length > 1)
          throw new Error('The model returned multiple computer actions for one screenshot.');
        if (!calls.length) {
          if (run.awaitingDecision)
            throw new Error('The model stopped without reporting a verified result.');
          run.awaitingDecision = true;
          input.push(...result.output, {
            role: 'user',
            content:
              'Continue the task using computer. When done, use finish with observed evidence, or blocked with the reason.',
          });
          continue;
        }
        const [call] = calls;
        if (
          call.name !== 'computer' ||
          typeof call.call_id !== 'string' ||
          !call.call_id ||
          call.call_id.length > 256
        )
          throw new Error('The model requested an unsupported tool.');
        const previous = run.calls.get(call.call_id);
        if (previous) {
          if (previous.arguments !== call.arguments)
            throw new Error('The model reused a tool call ID for a different action.');
          input.push({
            role: 'user',
            content: 'This tool call already ran. Its saved result was: ' + previous.result,
          });
          await this.observe(run, input, 'Inspect the desktop before choosing the next step.', true);
          continue;
        }
        const args = JSON.parse(call.arguments);
        const action = args?.action;
        if (action === 'blocked' || action === 'finish') {
          if (typeof args.result !== 'string' || !args.result.trim() || args.result.length > 4096)
            throw new Error('The model must describe the result or remaining obstacle.');
          if (action === 'finish' && !run.confirmedFrame) {
            await this.observe(
              run,
              input,
              'Completion needs an updated screen. If it cannot be verified, report blocked.',
              true
            );
            continue;
          }
          run.status = action === 'finish' ? 'completed' : 'blocked';
          this.publishText(run, (run.output ? '\n' : '') + args.result.trim());
          this.publish(run, run.status);
          return;
        }
        run.awaitingDecision = false;
        if (++run.toolCalls > MAX_TOOL_CALLS)
          throw new Error('The model task reached the computer action limit.');
        run.session.check(MODEL_ACTOR, run.generation);
        run.calls.set(call.call_id, { arguments: call.arguments, result: 'Action outcome unconfirmed.' });
        run.pendingId = call.call_id;
        this.saveProgress(run);
        this.publish(run, 'tool_start', { action });
        let resultText;
        try {
          resultText = await this.executeTool(run, args);
          this.publish(run, 'tool_done', { action });
        } catch (error) {
          if (run.controller.signal.aborted) throw error;
          resultText = `Action failed or outcome uncertain: ${String(error.message).slice(0, 240)}`;
          this.publish(run, 'tool_error', { action, message: resultText });
        }
        run.controller.signal.throwIfAborted();
        run.calls.get(call.call_id).result = resultText;
        run.pendingId = null;
        this.saveProgress(run);
        input.push(...result.output, {
          type: 'function_call_output',
          call_id: call.call_id,
          output: resultText,
        });
        await this.observe(
          run,
          input,
          `Previous action: ${action}. Inspect the screen before the next action.`,
          true
        );
        if (run.toolCalls % 12 === 0) {
          compactHistory(run, input);
          this.publish(run, 'compacted');
        }
      }
      throw new Error('The model task exceeded the turn limit.');
    } catch (error) {
      if (run.controller.signal.aborted) {
        const stopped = run.stopReason === 'operator';
        run.status = stopped ? 'stopped' : 'interrupted';
        this.publish(run, stopped ? 'stopped' : 'interrupted', {
          reason: stopped ? 'operator' : 'control_changed',
        });
      } else {
        run.status = 'error';
        const message =
          error instanceof HttpError
            ? error.message
            : String(error?.message || 'Model task failed.').slice(0, 240);
        this.publish(run, 'error', { message });
      }
    } finally {
      if (
        !run.returning &&
        !run.session.closed &&
        run.session.owner === 'model' &&
        run.session.generation === run.generation
      ) {
        run.returning = true;
        try {
          run.session.setOwner('human', run.actor, run.generation);
        } catch {
          /* 任务收尾时控制权已发生变化。 */
        }
      }
      // 控制权归还操作员后仍可修正提供商或配置错误。保留最近一次持久化的动作及其原始目标。
      const canResume =
        run.status === 'error' || ['gateway_stopped', 'desktop_disconnected'].includes(run.stopReason);
      if (!canResume && !run.checkpointFailed) this.checkpoints?.remove(run);
      run.calls.clear();
    }
  }

  close() {
    for (const run of this.runs.values()) {
      if (!['starting', 'running'].includes(run.status) || run.returning) continue;
      run.returning = true;
      run.stopReason = 'gateway_stopped';
      run.controller.abort(new Error('Gateway stopped'));
      run.requestController?.abort(new Error('Gateway stopped'));
    }
  }
}
