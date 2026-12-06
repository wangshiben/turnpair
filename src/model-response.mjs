// Responses API 的流式分帧与输出组装独立于桌面恢复流程。
const MAX_STREAM_BYTES = 16 * 1024 * 1024;

export async function providerHttpError(response) {
  const error = new Error(`Model provider returned HTTP ${response.status}.`);
  error.retryable = [408, 429, 500, 502, 503, 504].includes(response.status);
  error.retryAfter = response.headers.get('retry-after');
  error.contextLimit = response.status === 413;
  if (response.status === 400 && response.body) {
    const reader = response.body.getReader();
    let text = '';
    const decoder = new TextDecoder();
    try {
      while (text.length < 8192) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value.subarray(0, 8192), { stream: true });
      }
      error.contextLimit = /"code"\s*:\s*"context_length_exceeded"/.test(text);
    } finally {
      await reader.cancel().catch(() => {});
    }
  } else await response.body?.cancel().catch(() => {});
  return error;
}

function parseSse(onEvent) {
  let lineBuffer = '',
    data = [],
    eventName = '';
  const dispatch = () => {
    if (!data.length) {
      eventName = '';
      return;
    }
    const value = data.join('\n');
    data = [];
    if (value === '[DONE]') {
      eventName = '';
      return;
    }
    let event;
    try {
      event = JSON.parse(value);
    } catch {
      throw new Error('The model provider sent an invalid Responses API event.');
    }
    if (!event.type && eventName) event.type = eventName;
    eventName = '';
    onEvent(event);
  };
  const line = (value) => {
    if (!value) {
      dispatch();
      return;
    }
    if (value.startsWith(':')) return;
    const colon = value.indexOf(':');
    const field = colon < 0 ? value : value.slice(0, colon);
    const content = colon < 0 ? '' : value.slice(colon + 1).replace(/^ /, '');
    if (field === 'data') data.push(content);
    else if (field === 'event') eventName = content;
  };
  return {
    push(chunk) {
      lineBuffer += chunk;
      if (lineBuffer.length > 1_000_000) throw new Error('The model stream sent an oversized event line.');
      const lines = lineBuffer.split('\n');
      lineBuffer = lines.pop() || '';
      for (const value of lines) line(value.replace(/\r$/, ''));
    },
    finish(tail = '') {
      lineBuffer += tail;
      if (lineBuffer) line(lineBuffer.replace(/\r$/, ''));
      lineBuffer = '';
      dispatch();
    },
  };
}

export async function readModelResponse(response, onText, checkConfiguration) {
  let streamedText = false;
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let bytes = 0,
    completed = null;
  const streamedArguments = new Map();
  const parser = parseSse((event) => {
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
      if (event.delta) {
        streamedText = true;
        onText(event.delta);
      }
      return;
    }
    if (
      event.type === 'response.function_call_arguments.delta' &&
      typeof event.delta === 'string' &&
      typeof event.item_id === 'string'
    ) {
      const args = (streamedArguments.get(event.item_id) || '') + event.delta;
      if (args.length > 32_768) throw new Error('The model returned oversized tool arguments.');
      streamedArguments.set(event.item_id, args);
      return;
    }
    if (
      event.type === 'response.function_call_arguments.done' &&
      typeof event.item_id === 'string' &&
      typeof event.arguments === 'string'
    ) {
      if (event.arguments.length > 32_768) throw new Error('The model returned oversized tool arguments.');
      streamedArguments.set(event.item_id, event.arguments);
      return;
    }
    if (event.type === 'response.completed') {
      completed = event.response;
      return;
    }
    if (event.type === 'response.failed' || event.type === 'error') {
      const code = event.response?.error?.code || event.code;
      throw Object.assign(
        new Error(
          code
            ? `Model provider failed (${String(code).slice(0, 80)}).`
            : 'The model provider reported an error.'
        ),
        {
          retryable: ['server_error', 'rate_limit_exceeded', 'service_unavailable'].includes(code),
          contextLimit: code === 'context_length_exceeded',
        }
      );
    }
    if (event.type === 'response.incomplete') throw new Error('The model response was incomplete.');
  });
  try {
    while (!completed) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_STREAM_BYTES) throw new Error('The model response exceeded the stream size limit.');
      checkConfiguration();
      parser.push(decoder.decode(value, { stream: true }));
    }
    if (!completed) parser.finish(decoder.decode());
    if (!completed)
      throw Object.assign(new Error('The model stream ended before response.completed.'), {
        retryable: true,
      });
  } finally {
    await reader.cancel().catch(() => {});
  }
  checkConfiguration();
  if (completed.status && completed.status !== 'completed')
    throw new Error(`The model response ended with status ${String(completed.status).slice(0, 80)}.`);
  if (!Array.isArray(completed.output))
    throw new Error('The model provider returned no Responses API output items.');
  const output = completed.output.map((item) => {
    if (item?.type !== 'function_call') return item;
    if (typeof item.arguments === 'string' && item.arguments.length <= 32_768) return item;
    return { ...item, arguments: streamedArguments.get(item.id) || '' };
  });
  if (!streamedText) {
    const finalText = output
      .flatMap((item) => (item?.type === 'message' ? item.content || [] : []))
      .filter((part) => part?.type === 'output_text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
    if (finalText) onText(finalText);
  }
  return { output, response: completed };
}
