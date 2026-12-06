import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { CommandReader, Framebuffer, InputWriter, packet, words } from '../src/kvm.mjs';

test('MeshAgent padding, jumbo wrapper, and fragmented image commands', () => {
  const reader = new CommandReader();
  const normal = packet(7, words(1920, 1080));
  assert.deepEqual(reader.push(Buffer.concat([normal, Buffer.alloc(4)])), normal);
  const tile = packet(3, Buffer.alloc(12));
  const header = Buffer.from([0, 27, 0, 8, 0, 0, 0, tile.length]);
  assert.equal(reader.push(Buffer.concat([header, tile.subarray(0, 5)])), null);
  assert.deepEqual(reader.push(tile.subarray(5)), tile);
  assert.throws(() => reader.push(Buffer.from([0, 27, 0, 8, 255, 255, 255, 255])), /Invalid/);
});

test('headless frame reconstruction preserves tile ordering, overlap copies and resize freshness', async () => {
  const frame = new Framebuffer();
  const errors = []; frame.on('decodeError', error => errors.push(error));
  await frame.accept(packet(7, words(4, 4)));
  assert.equal(await frame.snapshot(), null);
  const tile = createCanvas(2, 2), ctx = tile.getContext('2d');
  ctx.fillStyle = '#ff0000'; ctx.fillRect(0, 0, 2, 2);
  frame.accept(packet(3, Buffer.concat([words(0, 0), tile.toBuffer('image/png')])));
  ctx.fillStyle = '#00ff00'; ctx.fillRect(0, 0, 2, 2);
  await frame.accept(packet(3, Buffer.concat([words(0, 0), tile.toBuffer('image/png')])));
  await frame.accept(packet(4, words(0, 0, 1, 1, 2, 2)));
  assert.deepEqual([...frame.canvas.getContext('2d').getImageData(1, 1, 1, 1).data], [0, 255, 0, 255]);
  assert.equal(frame.revision, 3);
  const jpeg = await frame.snapshot('jpeg', 70);
  assert.ok(jpeg.length); assert.equal((await loadImage(jpeg)).width, 4);
  assert.strictEqual(await frame.snapshot('jpeg', 70), jpeg);
  await frame.accept(packet(7, words(8, 8)));
  assert.equal(await frame.snapshot(), null);
  assert.equal(errors.length, 0);
  await frame.accept(packet(7, words(65535, 65535)));
  assert.match(errors[0].message, /16 megapixels/);
});

test('input packets match MeshCentral key, Unicode, wheel and button encodings', () => {
  const sent = [], input = new InputWriter(data => sent.push(data));
  input.key(17, true); input.key(46, true, true);
  input.button(5, 6, 'left', true); input.unicode(0x4f60, true);
  input.mouse(5, 6, 0, -120); input.releaseAll();
  assert.deepEqual([...sent[0]], [0, 1, 0, 6, 0, 17]);
  assert.deepEqual([...sent[1]], [0, 1, 0, 6, 4, 46]);
  assert.deepEqual([...sent[2]], [0, 2, 0, 10, 0, 2, 0, 5, 0, 6]);
  assert.deepEqual([...sent[3]], [0, 85, 0, 7, 0, 0x4f, 0x60]);
  assert.equal(sent[4].readInt16BE(10), -120);
  assert.equal(input.keys.size, 0); assert.equal(input.buttons.size, 0);
  assert.deepEqual([...sent.at(-1)], [0, 2, 0, 10, 0, 4, 0, 5, 0, 6]);
});

test('desktop accepts JPEG and PNG tiles at a clipped edge and rejects unsupported tile headers', async () => {
  const frame = new Framebuffer(), errors = [];
  frame.on('decodeError', error => errors.push(error));
  await frame.accept(packet(7, words(5, 5)));
  const tile = createCanvas(2, 2);
  tile.getContext('2d').fillRect(0, 0, 2, 2);
  const png = tile.toBuffer('image/png');
  const jpeg = tile.toBuffer('image/jpeg');
  await frame.accept(packet(3, Buffer.concat([words(4, 4), png])));
  await frame.accept(packet(3, Buffer.concat([words(0, 0), jpeg])));
  assert.equal(frame.revision, 2);
  assert.equal(errors.length, 0);

  await frame.accept(packet(3, Buffer.concat([words(0, 0), Buffer.from('not an image')])));
  await frame.accept(packet(3, Buffer.concat([words(0, 0), jpeg.subarray(0, 8)])));
  await frame.accept(packet(3, Buffer.concat([words(5, 0), png])));
  assert.match(errors[0].message, /Unsupported desktop tile/);
  assert.match(errors[1].message, /Invalid desktop JPEG header/);
  await frame.accept(packet(3, Buffer.concat([words(0, 0), createCanvas(40, 1).toBuffer('image/png')])));
  assert.match(errors[2].message, /tile exceeds/);
  assert.match(errors[3].message, /tile exceeds/);
  assert.equal(frame.revision, 2);
});

test('desktop copy accepts exact bounds and rejects rectangles outside either edge', async () => {
  const frame = new Framebuffer(), errors = [];
  frame.on('decodeError', error => errors.push(error));
  await frame.accept(packet(7, words(12, 8)));
  await frame.accept(packet(4, words(10, 6, 0, 0, 2, 2)));
  assert.equal(frame.revision, 1);
  await frame.accept(packet(4, words(11, 0, 0, 0, 2, 2)));
  await frame.accept(packet(4, words(0, 0, 0, 7, 2, 2)));
  await frame.accept(packet(4, words(0, 0, 0, 0, 0, 2)));
  assert.equal(errors.length, 3);
  for (const error of errors) assert.match(error.message, /copy rectangle exceeds/);
  assert.equal(frame.revision, 1);
});
