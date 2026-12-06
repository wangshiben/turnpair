import { HttpError } from './errors.mjs';

// 在 WebSocket 收发处完成鉴权和流量统计。
export function createViewerInputHandler({
  requireHuman,
  video,
  gamepad,
  send,
  resyncViewer,
  updateCapture,
  controlAction,
}) {
  return async function handleViewerInput(ws, session, input) {
    const actor = ws.actor;
    if (input.type === 'viewer-options') {
      if (input.latestOnly !== true)
        throw new HttpError(400, 'invalid_viewer_options', 'Expected latestOnly: true');
      ws.latestOnly = true;
      send(ws, { type: 'viewer-options', latestOnly: true });
      return;
    }
    if (input.type === 'frame-resync') {
      if (!ws.latestOnly)
        throw new HttpError(409, 'viewer_options_required', 'Enable latest-only viewing first');
      resyncViewer(ws, session);
      return;
    }
    if (input.type === 'video-mode') {
      requireHuman(actor);
      if (typeof input.enabled !== 'boolean')
        throw new HttpError(400, 'invalid_video_mode', 'Expected a video mode');
      if (input.enabled) video.owned(session, actor, input.id);
      const wasVideo = Boolean(ws.videoStream);
      ws.videoStream = input.enabled ? input.id : null;
      if (input.enabled) ws.jpegPaused = true;
      else if (wasVideo || ws.jpegPaused) resyncViewer(ws, session, 'video-fallback');
      updateCapture(session);
      return;
    }
    if (input.type === 'gamepad-start') {
      requireHuman(actor);
      await gamepad.start(session, actor, input.generation, ws);
      return;
    }
    if (input.type === 'gamepad-stop') {
      requireHuman(actor);
      session.check(actor, input.generation);
      gamepad.stopForViewer(session.id, ws, input.reason);
      return;
    }
    if (input.type === 'gamepad-suspend') {
      requireHuman(actor);
      gamepad.suspend(session, actor, input.generation, ws, input);
      return;
    }
    if (input.type === 'gamepad-state') {
      requireHuman(actor);
      gamepad.report(session, actor, input.generation, ws, input);
      return;
    }
    if (input.type === 'gamepad-trace') {
      requireHuman(actor);
      if (gamepad.browserTrace(session, actor, input.generation, ws, input))
        send(ws, {
          type: 'gamepad-trace-clock',
          browserMono: input.browserMono,
          serverWall: Date.now(),
        });
      return;
    }
    if (input.type !== 'action') throw new HttpError(400, 'invalid_message', 'Expected type: action');
    const result = await controlAction(session, actor, input.generation, input.action);
    send(ws, { type: 'ack', id: input.id, ...result });
  };
}
