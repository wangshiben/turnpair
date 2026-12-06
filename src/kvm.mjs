import { EventEmitter } from 'node:events';
import { createCanvas, loadImage } from '@napi-rs/canvas';

export function packet(command, payload = Buffer.alloc(0)) {
  const data = Buffer.alloc(4 + payload.length);
  data.writeUInt16BE(command, 0);
  data.writeUInt16BE(data.length, 2);
  payload.copy(data, 4);
  return data;
}

export function words(...values) {
  const data = Buffer.alloc(values.length * 2);
  values.forEach((value, i) => data.writeUInt16BE(value & 65535, i * 2));
  return data;
}

// MeshAgent 每条 WebSocket 消息发送一条命令，有时带 8 字节填充。命令 27 用于封装大图像命令，也支持分片命令。
export class CommandReader {
  pending = Buffer.alloc(0);
  push(chunk) {
    let data = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    this.pending = Buffer.alloc(0);
    if (data.length < 4) { this.pending = data; return null; }
    let size = data.readUInt16BE(2);
    let offset = 0;
    if (data.readUInt16BE(0) === 27 && size === 8) {
      if (data.length < 8) { this.pending = data; return null; }
      size = data.readUInt32BE(4);
      offset = 8;
    }
    if (size < 4 || size > 32 * 1024 * 1024) throw new Error('Invalid KVM command size');
    if (data.length < offset + size) { this.pending = data; return null; }
    return data.subarray(offset, offset + size);
  }
}

// Check dimensions before handing untrusted tiles to a native decoder. The
// MeshAgent stream uses JPEG (PNG is also supported by the gateway).
const MAX_PIXELS = 16_777_216;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG_FRAME = new Set([0xc0, 0xc1, 0xc2]);

function imageDimensions(bytes) {
  if (bytes.length >= 33 && bytes.subarray(0, 8).equals(PNG_SIGNATURE) &&
      bytes.readUInt32BE(8) === 13 && bytes.readUInt32BE(12) === 0x49484452) {
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  }
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8) throw new Error('Unsupported desktop tile image type');
  let size;
  // Walk length-prefixed JPEG segments up to the first scan. Do not inspect
  // entropy-coded data or accept an unknown frame mode.
  for (let i = 2; i < bytes.length;) {
    if (bytes[i++] !== 0xff) break;
    while (bytes[i] === 0xff) i++;
    const marker = bytes[i++];
    if (marker === 0xd9 || marker === 0xd8 || marker === 0 || i + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(i);
    if (length < 2 || i + length > bytes.length) break;
    if (marker === 0xda && size) return size;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (size || !JPEG_FRAME.has(marker) || length < 11 || length !== 8 + bytes[i + 7] * 3) break;
      size = [bytes.readUInt16BE(i + 5), bytes.readUInt16BE(i + 3)];
    }
    i += length;
  }
  throw new Error('Invalid desktop JPEG header');
}

export class Framebuffer extends EventEmitter {
  canvas = null;
  revision = 0;
  updatedAt = null;
  queue = Promise.resolve();
  queuedBytes = 0;
  cached = null;
  generation = 0;

  accept(data) {
    this.queuedBytes += data.length;
    if (this.queuedBytes > 32 * 1024 * 1024) {
      this.queuedBytes -= data.length;
      throw new Error('Desktop decode queue exceeded 32 MiB');
    }
    this.queue = this.queue.then(() => this.apply(data)).catch(error => this.emit('decodeError', error))
      .finally(() => { this.queuedBytes -= data.length; });
    return this.queue;
  }

  async apply(data) {
    const command = data.readUInt16BE(0);
    if (command === 7) {
      if (data.length < 8) throw new Error('Truncated screen dimensions');
      const width = data.readUInt16BE(4), height = data.readUInt16BE(6);
      if (!width || !height || width * height > MAX_PIXELS) throw new Error('Desktop exceeds 16 megapixels');
      if (width !== this.canvas?.width || height !== this.canvas?.height) {
        this.canvas = createCanvas(width, height);
        this.generation++;
        this.updatedAt = null;
        this.cached = null;
        this.emit('resize', { width, height });
      }
      this.emit('command', data);
      return;
    }
    if (!this.canvas) return;
    const ctx = this.canvas.getContext('2d');
    if (command === 3) {
      if (data.length < 9) throw new Error('Truncated image tile');
      const x = data.readUInt16BE(4), y = data.readUInt16BE(6);
      const bytes = data.subarray(8);
      const [width, height] = imageDimensions(bytes);
      // Upstream can round its edge tiles to the capture grid. Bound that
      // padding but let Canvas clip it at the registered desktop edge.
      const edgePadding = 31; // Pinned Windows/Linux MeshAgent use a 32-pixel grid.
      if (x >= this.canvas.width || y >= this.canvas.height || !width || !height ||
          x + width > this.canvas.width + edgePadding || y + height > this.canvas.height + edgePadding ||
          width * height > MAX_PIXELS) throw new Error('Desktop tile exceeds its framebuffer bounds');
      const image = await loadImage(bytes);
      if (image.width !== width || image.height !== height) throw new Error('Desktop tile dimensions changed after decode');
      ctx.drawImage(image, x, y);
    } else if (command === 4) {
      if (data.length < 16) throw new Error('Truncated copy rectangle');
      const [sx, sy, dx, dy, width, height] = Array.from({ length: 6 }, (_, i) => data.readUInt16BE(4 + i * 2));
      // 先用 getImageData 取出源像素，确保所有 Canvas 实现都能正确复制重叠区域。
      if (!width || !height || sx + width > this.canvas.width || dx + width > this.canvas.width ||
          sy + height > this.canvas.height || dy + height > this.canvas.height)
        throw new Error('Desktop copy rectangle exceeds its framebuffer bounds');
      ctx.putImageData(ctx.getImageData(sx, sy, width, height), dx, dy);
    } else return;
    this.revision++;
    this.updatedAt = new Date().toISOString();
    this.cached = null;
    this.emit('frame');
    this.emit('command', data);
  }

  async snapshot(format = 'jpeg', quality = 70, onReady) {
    // 新观看端的起始画面须包含解码期间收到的所有图块。
    let queue;
    do { queue = this.queue; await queue; } while (queue !== this.queue);
    if (!this.updatedAt) { onReady?.(null); return null; }
    if (format === 'png') {
      const bytes = this.canvas.toBuffer('image/png'); onReady?.(bytes); return bytes;
    }
    if (this.cached?.revision !== this.revision) {
      this.cached = { revision: this.revision, bytes: this.canvas.toBuffer('image/jpeg', quality) };
    }
    // 须同时发送观看端重置消息和此快照，然后才能向该观看端转发后续原生增量。
    onReady?.(this.cached.bytes);
    return this.cached.bytes;
  }
}

export class InputWriter {
  keys = new Map();
  buttons = new Set();
  x = 0;
  y = 0;
  constructor(send) { this.send = send; }
  mouse(x, y, flags = 0, wheel) {
    this.x = x; this.y = y;
    const base = Buffer.concat([Buffer.from([0, flags]), words(x, y)]);
    this.send(packet(2, wheel === undefined ? base : Buffer.concat([base, words(wheel)])));
  }
  button(x, y, button, down) {
    const flags = { left: 2, right: 8, middle: 32 }[button];
    if (down) this.buttons.add(button); else this.buttons.delete(button);
    this.mouse(x, y, down ? flags : flags * 2);
  }
  key(code, down, extended = false) {
    const id = `${code}:${extended}`;
    if (down) this.keys.set(id, { code, extended }); else this.keys.delete(id);
    this.send(packet(1, Buffer.from([extended ? (down ? 4 : 3) : (down ? 0 : 1), code])));
  }
  unicode(code, down) { this.send(packet(85, Buffer.concat([Buffer.from([down ? 0 : 1]), words(code)]))); }
  releaseAll() {
    for (const { code, extended } of [...this.keys.values()]) this.key(code, false, extended);
    for (const button of [...this.buttons]) this.button(this.x, this.y, button, false);
  }
}
