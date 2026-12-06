const labels = {
  idle: '待命',
  starting: '启动中',
  running: '运行中',
  stopping: '正在停止',
  completed: '已完成',
  blocked: '需要人工处理',
  stopped: '已停止',
  interrupted: '已中断',
  error: '出错',
};

export function createModelState() {
  return { status: 'idle', output: '', recovery: null, retryAt: 0, retryAttempt: 0, detail: '' };
}

export function modelSnapshot(snapshot) {
  const state = {
    ...createModelState(),
    status: snapshot.status || (snapshot.active ? 'running' : 'idle'),
    output: typeof snapshot.output === 'string' ? snapshot.output.slice(-32_000) : '',
    recovery: snapshot.recovery || null,
    retryAt: snapshot.retryAt || 0,
  };
  const lastError = snapshot.events?.findLast((event) => event.type === 'error');
  if (state.status === 'error' && lastError?.message) {
    state.detail = lastError.message;
    if (!state.output.includes(lastError.message)) {
      state.output = `${state.output}${state.output ? '\n' : ''}${lastError.message}`.slice(-32_000);
    }
  }
  return state;
}

// 每个事件只更新一次状态，渲染时保留所有进度信息。
export function applyModelEvent(previous, event, now = Date.now()) {
  const state = { ...previous };
  switch (event.type) {
    case 'started':
      return { ...createModelState(), status: 'starting', output: event.output || '' };
    case 'round':
      state.status = 'running';
      state.detail = `第 ${event.round} 轮 · ${event.provider || ''} ${event.model || ''}`.trim();
      break;
    case 'delta':
      if (typeof event.text === 'string') state.output = (state.output + event.text).slice(-32_000);
      return state;
    case 'text_reset':
      state.output = event.text || '';
      return state;
    case 'tool_start':
      state.detail = `模型正在操作桌面 · ${event.action || 'computer'}`;
      break;
    case 'tool_done':
      state.detail = '操作已发送 · 正在检查新画面';
      break;
    case 'retrying':
      state.retryAt = now + event.waitMs;
      state.retryAttempt = event.attempt;
      state.detail = '等待模型服务恢复';
      return state;
    case 'compacted':
      state.detail = '正在使用任务进度和最近截图重试';
      break;
    case 'reconfiguring':
      state.status = 'running';
      state.detail = `配置已更新 · 正在使用 ${event.provider || ''} ${event.model || ''}`.trim();
      break;
    case 'error':
      if (event.message)
        state.output = `${state.output}${state.output ? '\n' : ''}${event.message}`.slice(-32_000);
      state.status = 'error';
      state.detail = event.message || '';
      break;
    case 'stopping':
    case 'completed':
    case 'blocked':
    case 'stopped':
    case 'interrupted':
      state.status = event.type;
      state.detail = '';
      break;
    default:
      return state;
  }
  state.retryAt = 0;
  state.retryAttempt = 0;
  return state;
}

export function modelStatusText(state, { configured, modelHasControl, now = Date.now() }) {
  const active = ['starting', 'running', 'stopping'].includes(state.status);
  if (active && state.retryAt > now) {
    const attempt = state.retryAttempt ? `第 ${state.retryAttempt} 次` : '';
    return `等待模型服务恢复 · ${Math.ceil((state.retryAt - now) / 1000)} 秒后${attempt}重试`;
  }
  if (state.detail) return state.detail;
  if (state.status === 'idle' && !configured) return '等待配置';
  const label = labels[state.status] || state.status;
  return active && modelHasControl ? `${label} · 模型持有控制权` : label;
}
