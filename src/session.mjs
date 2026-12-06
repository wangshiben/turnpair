import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { conflict, HttpError } from './errors.mjs';

const KEYS = {
  CTRL: 17,
  CONTROL: 17,
  SHIFT: 16,
  ALT: 18,
  META: 91,
  WIN: 91,
  ENTER: 13,
  RETURN: 13,
  TAB: 9,
  ESC: 27,
  ESCAPE: 27,
  SPACE: 32,
  BACKSPACE: 8,
  DELETE: 46,
  INSERT: 45,
  HOME: 36,
  END: 35,
  PAGEUP: 33,
  PAGEDOWN: 34,
  LEFT: 37,
  UP: 38,
  RIGHT: 39,
  DOWN: 40
};
const EXTENDED = new Set([33, 34, 35, 36, 37, 38, 39, 40, 45, 46, 91, 92]);
const invalid = (message) => {
  throw new HttpError(400, 'invalid_action', message);
};
const integer = (value, min, max, name) => {
  if (!Number.isInteger(value) || value < min || value > max)
    invalid(`${name} must be an integer from ${min} to ${max}`);
  return value;
};
const keyCode = (name) => {
  if (typeof name !== 'string') invalid('keys must contain key names');
  name = name.toUpperCase();
  if (KEYS[name] !== undefined) return KEYS[name];
  if (/^[A-Z0-9]$/.test(name)) return name.charCodeAt(0);
  if (/^F([1-9]|1[0-2])$/.test(name)) return 111 + Number(name.slice(1));
  invalid(`Unknown key ${name}`);
};

export class DesktopSession extends EventEmitter {
  id = randomUUID();
  owner = 'human';
  holder = null;
  generation = 1;
  queue = Promise.resolve();
  pending = 0;
  history = [];
  createdAt = new Date().toISOString();
  closed = false;

  constructor(desktop, actor) {
    super();
    this.desktop = desktop;
    if (actor.role === 'human') this.holder = actor.id;
    desktop.on('state', () => {
      if (desktop.state === 'disconnected') this.invalidate();
      this.emit('state', this.status());
    });
  }
  status() {
    const { frame } = this.desktop;
    return {
      id: this.id,
      nodeId: this.desktop.nodeId,
      owner: this.owner,
      holder: this.holder,
      generation: this.generation,
      state: this.desktop.state,
      message: this.desktop.message,
      width: frame.canvas?.width || 0,
      height: frame.canvas?.height || 0,
      revision: frame.revision,
      updatedAt: frame.updatedAt,
      createdAt: this.createdAt,
      capturePaused: Boolean(this.desktop.capturePaused),
      pending: this.pending,
      history: this.history.slice(-30)
    };
  }
  audit(actor, action, result) {
    // 只记录动作类型，避免保存输入的文本或截图。
    this.history.push({ at: new Date().toISOString(), actor, action, result });
    if (this.history.length > 100) this.history.shift();
    this.emit('state', this.status());
  }
  invalidate() {
    this.generation++;
    try {
      this.desktop.input.releaseAll();
    } catch {
      /* 连接已断开 */
    }
  }
  setOwner(owner, actor, expectedGeneration) {
    if (actor.role !== 'human')
      throw new HttpError(403, 'human_required', 'Only the human operator can transfer control');
    if (!['human', 'model'].includes(owner)) invalid('owner must be human or model');
    if (expectedGeneration !== this.generation) throw conflict();
    this.invalidate(); // 同步更新控制权，阻止排队中和执行中的旧动作继续发送输入。
    this.owner = owner;
    this.holder = owner === 'human' ? actor.id : null;
    this.audit('human', `control:${owner}`, 'ok');
    return this.status();
  }
  check(actor, generation) {
    if (
      this.closed ||
      generation !== this.generation ||
      actor.role !== this.owner ||
      (actor.role === 'human' && actor.id !== this.holder)
    )
      throw conflict();
    if (this.desktop.state !== 'connected')
      throw new HttpError(503, 'desktop_disconnected', 'The remote desktop is disconnected');
  }
  normalize(action) {
    if (!action || typeof action !== 'object' || Array.isArray(action))
      invalid('action must be an object');
    const normalized = { ...action };
    const kinds = [
      'click',
      'move',
      'mouse_down',
      'mouse_up',
      'scroll',
      'drag',
      'type',
      'key',
      'key_down',
      'key_up',
      'release',
      'ctrl_alt_delete'
    ];
    if (!kinds.includes(normalized.type)) invalid(`Supported action types: ${kinds.join(', ')}`);
    const point = (x, y) => {
      if (!this.desktop.frame.updatedAt)
        throw new HttpError(409, 'no_frame', 'Wait for the first desktop frame');
      integer(x, 0, this.desktop.frame.canvas.width - 1, 'x');
      integer(y, 0, this.desktop.frame.canvas.height - 1, 'y');
    };
    if (['click', 'move', 'mouse_down', 'mouse_up', 'scroll', 'drag'].includes(normalized.type))
      point(normalized.x, normalized.y);
    if (['click', 'mouse_down', 'mouse_up', 'drag'].includes(normalized.type)) {
      normalized.button ??= 'left';
      if (!['left', 'right', 'middle'].includes(normalized.button)) invalid('Invalid mouse button');
    }
    if (normalized.type === 'click')
      normalized.count = integer(normalized.count ?? 1, 1, 2, 'count');
    if (normalized.type === 'drag') {
      point(normalized.toX, normalized.toY);
      normalized.duration = integer(normalized.duration ?? 400, 50, 5000, 'duration');
    }
    if (normalized.type === 'scroll')
      normalized.deltaY = integer(normalized.deltaY, -32767, 32767, 'deltaY');
    if (
      normalized.type === 'type' &&
      (typeof normalized.text !== 'string' || normalized.text.length > 4096)
    )
      invalid('text must be a string of at most 4096 UTF-16 units');
    if (normalized.type === 'key') {
      if (!Array.isArray(normalized.keys) || !normalized.keys.length || normalized.keys.length > 8)
        invalid('keys must contain 1 to 8 key names');
      normalized.codes = normalized.keys.map(keyCode);
    }
    if (['key_down', 'key_up'].includes(normalized.type)) {
      integer(normalized.keyCode, 1, 255, 'keyCode');
      if (normalized.extended !== undefined && typeof normalized.extended !== 'boolean')
        invalid('extended must be normalized boolean');
    }
    return normalized;
  }
  action(actor, generation, action) {
    this.check(actor, generation);
    const normalized = this.normalize(action);
    if (this.pending >= 128) throw new HttpError(429, 'queue_full', 'Desktop input queue is full');
    this.pending++;
    const job = this.queue
      .then(async () => {
        this.check(actor, generation);
        try {
          await this.execute(actor, generation, normalized);
          if (!['move', 'key_down', 'key_up', 'release'].includes(normalized.type))
            this.audit(actor.role, normalized.type, 'ok');
          return { ok: true, generation, revision: this.desktop.frame.revision };
        } catch (error) {
          this.audit(actor.role, normalized.type, error.code || 'error');
          throw error;
        }
      })
      .finally(() => {
        this.pending--;
      });
    this.queue = job.catch(() => {});
    return job;
  }
  async execute(actor, generation, action) {
    const input = this.desktop.input;
    const check = () => this.check(actor, generation);
    const key = (code, down, extended = EXTENDED.has(code)) => {
      check();
      input.key(code, down, extended);
    };
    const mouse = (x, y) => {
      check();
      input.mouse(x, y);
    };
    const button = (x, y, down) => {
      check();
      input.button(x, y, action.button, down);
    };
    switch (action.type) {
      case 'move':
        mouse(action.x, action.y);
        break;
      case 'mouse_down':
        button(action.x, action.y, true);
        break;
      case 'mouse_up':
        button(action.x, action.y, false);
        break;
      case 'click':
        for (let i = 0; i < action.count; i++) {
          button(action.x, action.y, true);
          button(action.x, action.y, false);
          if (i + 1 < action.count) await delay(60);
        }
        break;
      case 'scroll':
        check();
        input.mouse(action.x, action.y, 0, -action.deltaY);
        break;
      case 'key_down':
        key(action.keyCode, true, action.extended ?? EXTENDED.has(action.keyCode));
        break;
      case 'key_up':
        key(action.keyCode, false, action.extended ?? EXTENDED.has(action.keyCode));
        break;
      case 'key':
        try {
          for (const code of action.codes) key(code, true);
        } finally {
          // 交接时已释放所有输入，此后不能再发送旧控制者的松键事件。
          if (this.generation === generation)
            for (const code of [...action.codes].reverse())
              input.key(code, false, EXTENDED.has(code));
        }
        break;
      case 'type':
        for (let i = 0; i < action.text.length; i++) {
          check();
          input.unicode(action.text.charCodeAt(i), true);
          input.unicode(action.text.charCodeAt(i), false);
          if (i % 16 === 15) await delay(2);
        }
        break;
      case 'drag': {
        const steps = Math.ceil(action.duration / 20);
        button(action.x, action.y, true);
        try {
          for (let i = 1; i <= steps; i++) {
            await delay(action.duration / steps);
            mouse(
              Math.round(action.x + ((action.toX - action.x) * i) / steps),
              Math.round(action.y + ((action.toY - action.y) * i) / steps)
            );
          }
        } finally {
          if (this.generation === generation) input.button(input.x, input.y, action.button, false);
        }
        break;
      }
      case 'release':
        check();
        input.releaseAll();
        break;
      case 'ctrl_alt_delete':
        check();
        this.desktop.send(Buffer.from([0, 10, 0, 4]));
        break;
    }
    check();
  }
  viewerDisconnected(actorId) {
    if (this.owner === 'human' && this.holder === actorId) {
      this.invalidate();
      this.holder = null;
      this.audit('human', 'viewer_disconnected', 'inputs_released');
    }
  }
  close() {
    this.closed = true;
    this.invalidate();
    this.desktop.close();
    this.emit('closed');
  }
}
