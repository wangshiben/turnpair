import test from 'node:test';
import assert from 'node:assert/strict';
import { VideoBridge, videoOffer, videoAnswer } from '../src/video-bridge.mjs';

const device = { hostId: 7, appId: 9, width: 1920, height: 1080, fps: 60, bitrate: 15000 };
const offer = 'v=0\r\na=x-moonlight-host-id:999\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=x-moonlight-mode:9999x9999x999\r\n';
test('video negotiation replaces all caller-controlled host and resource extensions', () => {
  const value = videoOffer(offer, device);
  assert(!value.includes('999'));
  assert(value.indexOf('a=x-moonlight-host-id:7') < value.indexOf('m=video'));
  assert(value.includes('a=x-moonlight-mode:1920x1080x60'));
  assert(!value.includes('a=x-moonlight-local-audio-play-mode:1'), 'video-only offers must not request audio forwarding');
  assert.throws(() => videoOffer('not SDP', device), { code: 'invalid_sdp' });
});

test('video dimensions follow the captured desktop and can cap bandwidth without changing input coordinates', async () => {
  const bridge = new VideoBridge({ videoBridgeFile: '/nonexistent-video-test' });
  bridge.settings = { devices: { windows: { ...device } } };
  const session = { desktop: { nodeId: 'windows', frame: { canvas: { width: 1024, height: 768 } } } };
  try {
    assert.equal(bridge.status(session).width, 1024);
    assert.equal(bridge.status(session).height, 768);
    bridge.settings.devices.windows.width = 800;
    bridge.settings.devices.windows.height = 600;
    assert.equal(bridge.status(session).width, 800);
    assert.equal(bridge.status(session).height, 600);
  } finally { await bridge.close(); }
});

test('video modes select independent bitrate, audio and receiver parameters', async () => {
  const bridge = new VideoBridge({ videoBridgeFile: '/nonexistent-video-test' });
  bridge.settings = { devices: { windows: { ...device, bitrate: 3000, profiles: {
    'low-latency': { width: 1280, height: 720, fps: 60, bitrate: 1800, audio: false },
    'high-quality': { width: 1920, height: 1080, fps: 60, bitrate: 7000, audio: true },
  } } } };
  const session = { desktop: { nodeId: 'windows', frame: { canvas: { width: 1600, height: 900 } } } };
  try {
    assert.equal(bridge.status(session, 'low-latency').bitrate, 1800);
    assert.equal(bridge.status(session, 'low-latency').audio, false);
    assert.equal(bridge.status(session, 'high-quality').bitrate, 7000);
    assert.equal(bridge.status(session, 'high-quality').audio, true);
    const audioOffer = videoOffer(`${offer}m=audio 9 UDP/TLS/RTP/SAVPF 111\r\n`, bridge.streamDevice(session, 'high-quality'), 'high-quality');
    assert(audioOffer.includes('a=x-moonlight-local-audio-play-mode:1'));
    assert.throws(() => bridge.status(session, 'not-a-mode'), { code: 'invalid_video_mode' });
  } finally { await bridge.close(); }
});

test('only configured media ports get public relay candidates; LAN candidates remain', () => {
  const source = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=candidate:lan 1 udp 2130706431 192.168.1.12 4100 typ host\r\na=candidate:docker 1 udp 2130706431 172.17.0.1 4100 typ host\r\na=candidate:other 1 udp 2130706431 192.168.1.12 5000 typ host\r\n';
  const answer = videoAnswer(source, { address: '203.0.113.10', minPort: 4100, maxPort: 4101 });
  assert(answer.includes('192.168.1.12 4100 typ host'));
  assert.equal(answer.split('\r\n').filter(l => l.includes('203.0.113.10')).length, 1);
  assert(answer.includes('203.0.113.10 4100 typ srflx'));
  assert(!answer.includes('203.0.113.10 5000'));
});

test('video leases isolate viewers and clean up on session closure', async () => {
  const bridge = new VideoBridge({ videoBridgeFile: '/nonexistent-video-test' });
  bridge.settings = { devices: { windows: device } };
  const deleted = [];
  bridge.request = async (path, options) => {
    if (options.method === 'DELETE') { deleted.push(path); return new Response(null, { status: 200 }); }
    return new Response('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n', { status: 201, headers: { location: '/api/host/stream/webrtc/42' } });
  };
  const session = { id: 'session', desktop: { nodeId: 'windows', state: 'connected' } }, actor = { id: 'human-a' };
  try {
    const stream = await bridge.start(session, actor, offer);
    assert.throws(() => bridge.touch(session, { id: 'human-b' }, stream.id), { code: 'video_not_found' });
    await assert.rejects(bridge.start(session, { id: 'human-b' }, offer), { code: 'video_busy' });
    assert.deepEqual(bridge.touch(session, actor, stream.id), { ok: true });
    await bridge.stop(session, actor, stream.id);
    assert.deepEqual(deleted, ['/api/host/stream/webrtc/42']);
    assert.equal(bridge.leases.size, 0);
  } finally { await bridge.close(); }
});

test('cancelled video starts close upstream resources and do not leave a busy lease', async () => {
  const bridge = new VideoBridge({ videoBridgeFile: '/nonexistent-video-test' });
  bridge.settings = { devices: { windows: device } };
  const controller = new AbortController(), deleted = [];
  bridge.request = async (path, options) => {
    if (options.method === 'DELETE') { deleted.push(path); return new Response(null, { status: 200 }); }
    controller.abort();
    return new Response('v=0\r\n', { status: 201, headers: { location: '/api/host/stream/webrtc/43' } });
  };
  try {
    await assert.rejects(bridge.start({ id: 's', desktop: { nodeId: 'windows', state: 'connected' } }, { id: 'a' }, offer, controller.signal), { code: 'video_cancelled' });
    assert.deepEqual(deleted, ['/api/host/stream/webrtc/43']);
    assert.equal(bridge.leases.size, 0);
  } finally { await bridge.close(); }
});

test('transient upstream stream errors are retried once before failing', async () => {
  const bridge = new VideoBridge({ videoBridgeFile: '/nonexistent-video-test' });
  bridge.settings = { devices: { windows: device } };
  let attempts = 0;
  bridge.request = async () => {
    attempts++;
    if (attempts === 1) return new Response('', { status: 500 });
    return new Response('v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\n', { status: 201, headers: { location: '/api/host/stream/webrtc/44' } });
  };
  try {
    const stream = await bridge.start({ id: 's', desktop: { nodeId: 'windows', state: 'connected' } }, { id: 'a' }, offer);
    assert.equal(attempts, 2);
    await bridge.stop({ id: 's', desktop: { nodeId: 'windows', state: 'connected' } }, { id: 'a' }, stream.id);
  } finally { await bridge.close(); }
});
