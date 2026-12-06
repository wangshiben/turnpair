import { HttpError } from './errors.mjs';

export const json = (res, status, payload) => {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
};
export async function body(req, limit = 65536) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw new HttpError(413, 'body_too_large', 'Request body exceeds size limit');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object');
    return value;
  } catch {
    throw new HttpError(400, 'invalid_json', 'Expected a JSON body');
  }
}

// 流式 HTTP 操作结束时移除对应的取消监听器。
export async function withRequestSignal(req, res, operation) {
  const controller = new AbortController();
  const aborted = () => controller.abort(new HttpError(499, 'request_cancelled', '传输已取消'));
  const responseClosed = () => {
    if (!res.writableFinished) aborted();
  };
  req.once('aborted', aborted);
  res.once('close', responseClosed);
  try {
    return await operation(controller.signal);
  } finally {
    req.off('aborted', aborted);
    res.off('close', responseClosed);
  }
}
