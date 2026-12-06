import { HttpError } from './errors.mjs';
import { body, json, withRequestSignal } from './http.mjs';

// 路由接收已通过鉴权的操作员和已查到的桌面会话。
export async function handleVideoRequest(req, res, { video, session, actor, id, rtc, updateCapture }) {
  const method = req.method;
  if (rtc) {
    if (method !== 'POST' || !video.rtcOffer)
      throw new HttpError(405, 'rtc_unavailable', 'WebRTC negotiation unavailable');
    const input = await body(req, 96 * 1024);
    return withRequestSignal(req, res, async (signal) =>
      json(res, 200, await video.rtcOffer(session, actor, id, input.sdp, signal))
    );
  }
  if (!id && method === 'GET') return json(res, 200, video.status(session));
  if (!id && method === 'POST') {
    const input = await body(req, 128 * 1024);
    if (input.audio !== undefined && typeof input.audio !== 'boolean')
      throw new HttpError(400, 'invalid_audio', 'audio must be boolean');
    return withRequestSignal(req, res, async (signal) =>
      json(res, 201, await video.start(session, actor, input.sdp, signal, input.mode, input.audio))
    );
  }
  if (id && method === 'PATCH') return json(res, 200, video.touch(session, actor, id));
  if (id && method === 'DELETE') {
    const result = await video.stop(session, actor, id);
    updateCapture(session);
    return json(res, 200, result);
  }
  throw new HttpError(405, 'method_not_allowed', 'Unsupported video operation');
}

export async function handleSharingRequest(
  req,
  res,
  url,
  { sharing, session, actor, operation, encodedName }
) {
  const method = req.method;
  const generation = Number(url.searchParams.get('generation'));
  if (!Number.isSafeInteger(generation) || !url.searchParams.has('generation'))
    throw new HttpError(400, 'invalid_generation', '请提供当前控制权代次');
  return withRequestSignal(req, res, async (signal) => {
    if (operation === 'clipboard' && !encodedName) {
      if (method === 'GET')
        return json(res, 200, await sharing.clipboard(session, actor, generation, undefined, signal));
      if (method === 'PUT') {
        const input = await body(req, 256 * 1024);
        if (typeof input.text !== 'string')
          throw new HttpError(400, 'invalid_clipboard', '请提供文字剪贴板');
        return json(res, 200, await sharing.clipboard(session, actor, generation, input.text, signal));
      }
    }
    if (operation === 'files') {
      let name;
      try {
        if (encodedName) name = decodeURIComponent(encodedName);
      } catch {
        throw new HttpError(400, 'invalid_filename', '文件名编码无效');
      }
      if (method === 'GET' && !name)
        return json(res, 200, await sharing.list(session, actor, generation, signal));
      if (method === 'PUT' && name) {
        const length = req.headers['content-length'];
        if (length === undefined || !/^\d+$/.test(length))
          throw new HttpError(411, 'length_required', '请提供文件长度');
        return json(
          res,
          201,
          await sharing.upload(session, actor, generation, name, Number(length), req, signal)
        );
      }
      if (method === 'GET' && name)
        return await sharing.download(session, actor, generation, name, res, signal);
    }
    throw new HttpError(405, 'method_not_allowed', '不支持的传输操作');
  });
}
