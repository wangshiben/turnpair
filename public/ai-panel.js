import { createModelState, modelSnapshot, applyModelEvent, modelStatusText } from './model-state.js';
const $ = (id) => document.getElementById(id);

// 面板维护模型配置、任务进度和恢复状态。异步回包时重新读取当前会话和操作员，避免沿用旧控制权。
export function createAiPanel({ api, getSession, getActor, canStart, notice }) {
  let configuration = { configured: false },
    configPending = false,
    startPending = false;
  let state = createModelState();
  const post = (path, data) => api(path, { method: 'POST', body: JSON.stringify(data) });
  function updateControls() {
    const active = ['starting', 'running', 'stopping'].includes(state.status);
    const current = getSession();
    const allowed = canStart();
    $('ai-config-state').textContent = configuration.configured
      ? `${configuration.provider} · ${configuration.model}`
      : '未配置';
    $('ai-clear').disabled = !configuration.configured;
    $('ai-apply').disabled = configPending;
    $('ai-start').disabled =
      startPending || !configuration.configured || !allowed || active || !$('ai-prompt').value.trim();
    $('ai-stop').disabled = !active;
    $('ai-recovery').classList.toggle('hidden', !state.recovery || active);
    $('ai-resume').disabled =
      startPending ||
      !configuration.configured ||
      !allowed ||
      active ||
      !state.recovery ||
      (state.recovery.pending && !$('ai-outcome').value);
    $('ai-outcome-label').classList.toggle('hidden', !state.recovery?.pending);
    $('ai-recovery-goal').textContent = state.recovery
      ? `上次任务「${state.recovery.prompt}」已记录 ${state.recovery.steps} 个动作。${state.recovery.pending ? '待确认的动作：' + state.recovery.pending : ''}`
      : '';
    $('ai-status').textContent = modelStatusText(state, {
      configured: configuration.configured,
      modelHasControl: current?.owner === 'model',
    });
    $('ai-output').textContent = state.output;
    $('ai-output').classList.toggle('hidden', !state.output);
  }
  function showStatus(status) {
    if (!status || typeof status !== 'object') return;
    state = modelSnapshot(status);
    $('ai-outcome').value = '';
    updateControls();
  }
  function showEvent(event) {
    if (!event || typeof event !== 'object') return;
    if (event.type === 'snapshot') {
      showStatus(event.status);
      return;
    }
    state = applyModelEvent(state, event);
    updateControls();
    const current = getSession();
    if (event.type === 'error' && current) {
      const sessionId = current.id;
      const actor = getActor();
      void api(`/sessions/${sessionId}/model`)
        .then((status) => {
          if (
            getSession()?.id === sessionId &&
            getActor() === actor &&
            state.status === 'error' &&
            status.runId === event.runId
          ) {
            showStatus(status);
          }
        })
        .catch(() => {}); // 重新连接桌面时也会请求恢复快照。
    }
  }
  async function refreshConfiguration() {
    const actor = getActor();
    try {
      const config = await api('/model/config');
      if (getActor() !== actor) return;
      configuration = config;
      $('ai-effort').value = config.reasoningEffort || 'default';
      if (config.configured) {
        $('ai-provider').value = config.provider;
        $('ai-model').value = config.model;
        $('ai-base-url').value = config.baseUrl;
        $('ai-api-key').required = false;
        $('ai-api-key').placeholder = '已保存 · 留空保留当前 Key';
      } else {
        $('ai-provider').value = 'OpenAI';
        $('ai-model').value = '';
        $('ai-base-url').value = 'https://api.openai.com/v1';
        $('ai-api-key').required = true;
        $('ai-api-key').placeholder = '输入 API Key';
      }
      updateControls();
    } catch (error) {
      if (getActor() === actor) {
        state.detail = error.message;
        updateControls();
      }
    }
  }
  $('ai-config-form').onsubmit = async (event) => {
    event.preventDefault();
    configPending = true;
    updateControls();
    try {
      configuration = await api('/model/config', {
        method: 'PUT',
        body: JSON.stringify({
          provider: $('ai-provider').value,
          model: $('ai-model').value,
          reasoningEffort: $('ai-effort').value,
          baseUrl: $('ai-base-url').value,
          apiKey: $('ai-api-key').value,
        }),
      });
      $('ai-api-key').value = '';
      $('ai-api-key').required = false;
      $('ai-api-key').placeholder = '已保存 · 留空保留当前 Key';
      state.detail = '配置已热应用';
      notice();
    } catch (error) {
      state.detail = error.message;
      notice(error.message);
    } finally {
      configPending = false;
      updateControls();
    }
  };
  $('ai-clear').onclick = async () => {
    try {
      configuration = await api('/model/config', { method: 'DELETE' });
      $('ai-provider').value = 'OpenAI';
      $('ai-model').value = '';
      $('ai-effort').value = 'default';
      $('ai-base-url').value = 'https://api.openai.com/v1';
      $('ai-api-key').value = '';
      $('ai-api-key').required = true;
      $('ai-api-key').placeholder = '输入 API Key';
      state.detail = '配置已清除';
      updateControls();
    } catch (error) {
      notice(error.message);
    }
  };
  $('ai-prompt').addEventListener('input', updateControls);
  $('ai-outcome').onchange = updateControls;
  $('ai-start').onclick = () => startModelTask({ prompt: $('ai-prompt').value });
  $('ai-resume').onclick = () =>
    state.recovery &&
    startModelTask({ resumeRunId: state.recovery.runId, pendingOutcome: $('ai-outcome').value });
  async function startModelTask(task) {
    const current = getSession();
    if (!current || startPending) return;
    startPending = true;
    state = { ...state, status: 'starting', detail: '', retryAt: 0 };
    updateControls();
    try {
      await post(`/sessions/${current.id}/model`, { ...task, generation: current.generation });
      // POST 请求结束前，流式事件可能已经推进任务状态。
      if (state.status === 'starting') state.detail = '正在启动模型操作';
      notice();
    } catch (error) {
      state.status = 'error';
      state.detail = error.message;
      notice(error.message);
    } finally {
      startPending = false;
      updateControls();
    }
  }
  $('ai-stop').onclick = async () => {
    const current = getSession();
    if (!current) return;
    state = { ...state, status: 'stopping', detail: '', retryAt: 0 };
    updateControls();
    try {
      await api(`/sessions/${current.id}/model`, { method: 'DELETE' });
    } catch (error) {
      notice(error.message);
    } finally {
      updateControls();
    }
  };

  function disconnect() {
    state = { ...state, recovery: null, retryAt: 0, retryAttempt: 0, detail: '' };
    $('ai-outcome').value = '';
  }
  function clearRun() {
    state = createModelState();
    updateControls();
  }
  function reset() {
    disconnect();
    configuration = { configured: false };
    state = createModelState();
    $('ai-provider').value = 'OpenAI';
    $('ai-model').value = '';
    $('ai-effort').value = 'default';
    $('ai-base-url').value = 'https://api.openai.com/v1';
    $('ai-api-key').value = '';
    $('ai-api-key').required = true;
    $('ai-api-key').placeholder = '输入 API Key';
    updateControls();
  }
  return {
    update: updateControls,
    showStatus: showStatus,
    showEvent: showEvent,
    refreshConfiguration: refreshConfiguration,
    disconnect,
    clearRun,
    reset,
  };
}
