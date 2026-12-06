// 在隔离的模拟桌面上执行浏览器控制全流程测试。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { createCanvas } from '@napi-rs/canvas';
import { createGateway } from '../src/server.mjs';
import { Framebuffer, InputWriter, packet, words } from '../src/kvm.mjs';

const inputs = [], errors = [], connectionReports = [];
const gamepad = new EventEmitter();
let virtualPad = null, padStarts = 0, padReports = [], padTraces = [];
gamepad.status = (session, viewer) => ({ available: true, state: virtualPad ? 'running' : 'idle',
  id: virtualPad?.id, reports: padReports.length, attached: virtualPad?.viewer === viewer, suspended: Boolean(virtualPad?.suspended),
  trace: { active: true, id: 'synthetic-capture', until: Date.now() + 60000 } });
gamepad.browserTrace = (session, actor, generation, viewer, value) => {
  session.check(actor, generation); padTraces.push(value); return true;
};
gamepad.start = async (session, actor, generation, viewer) => {
  session.check(actor, generation); assert.equal(virtualPad, null);
  virtualPad = { session, viewer, generation, id: `synthetic-pad-${++padStarts}` };
  gamepad.emit('state', { sessionId: session.id });
};
gamepad.report = (session, actor, generation, viewer, value) => {
  session.check(actor, generation); assert.equal(virtualPad?.viewer, viewer); assert.equal(virtualPad?.id, value.id);
  virtualPad.suspended=false;
  padReports.push(value);
};
gamepad.suspend = (session,actor,generation,viewer,value) => {
  session.check(actor,generation);assert.equal(virtualPad?.viewer,viewer);assert.equal(virtualPad?.id,value.id);
  virtualPad.suspended=true;padReports.push({buttons:0,triggers:[0,0],sticks:[0,0,0,0]});
  gamepad.emit('state',{sessionId:session.id});
};
gamepad.stopForViewer = (sessionId, viewer) => {
  if (virtualPad?.viewer !== viewer) return;
  virtualPad = null; gamepad.emit('state', { sessionId });
};
gamepad.viewerClosed = viewer => { if (virtualPad) gamepad.stopForViewer(virtualPad.session.id, viewer); };
gamepad.sessionChanged = session => {
  if (virtualPad && (session.owner !== 'human' || session.generation !== virtualPad.generation || session.closed)) {
    gamepad.stopForViewer(session.id, virtualPad.viewer);
  }
};
gamepad.releaseSession = () => { virtualPad = null; };
gamepad.close = () => { virtualPad = null; };
let metricsRequests = 0;
let desktop, remoteClipboard = '远端原有文字';
const transferredFiles = new Map();
let probeState = { available: true, state: 'idle' }, probeTimer, probeCompletion, probeSequence = 0;
let probeStops = 0;
function finishProbe(state = 'stopped') {
  if (!['starting', 'running'].includes(probeState.state)) return;
  clearInterval(probeTimer); clearTimeout(probeCompletion); probeStops++;
  probeState = { ...probeState, state, sourceAverageFps: 60 };
}
async function generateProbeFrame() {
  const frame = probeSequence++, gray = (frame & 255) ^ ((frame & 255) >> 1);
  const marker = createCanvas(32, 32), context = marker.getContext('2d');
  for (let bit = 0; bit < 16; bit++) {
    context.fillStyle = (((gray >> (bit % 8)) & 1) ^ Number(bit >= 8)) ? '#fff' : '#000';
    context.fillRect((bit % 4) * 8, (bit >> 2) * 8, 8, 8);
  }
  const image = marker.toBuffer('image/png');
  // 三条独立的图像命令仍属于同一次源端画面更新。
  for (const x of [32, 96, 160]) await desktop.frame.accept(packet(3, Buffer.concat([words(x, 64), image])));
}
const app = createGateway({ appToken: 'browser-test-human', modelToken: 'browser-test-model',
  meshUrl: new URL('https://mesh.example/'), streamFps: 5, jpegQuality: 70, maxSessions: 2 }, {
  mesh: { async devices() { return [{ id: 'node//browser-test', name: 'Browser test desktop', online: true }]; }, close() {} },
  gamepad,
  sharing: {
    async clipboard(session, actor, generation, text) { session.check(actor, generation); if (text === undefined) return { text: remoteClipboard }; remoteClipboard = text; return { ok: true }; },
    async list(session, actor, generation) { session.check(actor, generation); return { path: '/test/Downloads/SharedDesktop', maxFileBytes: 1073741824, files: [...transferredFiles].map(([name, data]) => ({ name, size: data.length })) }; },
    async upload(session, actor, generation, name, size, input, signal) {
      session.check(actor, generation); const chunks = [];
      for await (const chunk of input) { signal.throwIfAborted(); session.check(actor, generation); chunks.push(chunk); }
      const data = Buffer.concat(chunks); assert.equal(data.length, size); transferredFiles.set(name, data); return { name, size };
    },
    async download(session, actor, generation, name, res) { session.check(actor, generation); const data = transferredFiles.get(name); res.writeHead(200, { 'Content-Length': data.length, 'Content-Disposition': 'attachment; filename="browser-transfer.bin"' }); res.end(data); },
    sessionChanged() {}, actorClosed() {}, close() {},
  },
  frameProbe: {
    status() { return probeState; },
    start(session) {
      assert.equal(session.owner, 'human');
      probeState = { available: true, id: `test-${Date.now()}`, state: 'running', marker: { x: 32, y: 64, size: 32 },
        sourceFps: 60, sourceAverageFps: 60, screenRefreshHz: 60, durationSeconds: 3 };
      probeTimer = setInterval(() => void generateProbeFrame(), 50);
      probeCompletion = setTimeout(() => finishProbe('complete'), 3000);
      return probeState;
    },
    stop() { finishProbe(); },
    close() { finishProbe(); },
  },
  makeDesktop(nodeId) {
    desktop = new EventEmitter();
    Object.assign(desktop, { nodeId, frame: new Framebuffer(), state: 'connecting', input: new InputWriter(bytes => inputs.push(bytes)),
      async connect() {
        await this.frame.accept(packet(7, words(640, 480)));
        const canvas = createCanvas(640, 480), ctx = canvas.getContext('2d');
        ctx.fillStyle = '#176654'; ctx.fillRect(0, 0, 640, 480);
        await this.frame.accept(packet(3, Buffer.concat([words(0, 0), canvas.toBuffer('image/png')])));
        this.state = 'connected'; this.emit('state');
      },
      close() { this.state = 'disconnected'; this.emit('state'); },
    });
    return desktop;
  },
});
app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
const base = `http://127.0.0.1:${app.server.address().port}`;
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.BROWSER_EXECUTABLE, headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
  await page.addInitScript(() => {
    window.syntheticPad = null;
    Object.defineProperty(navigator, 'getGamepads', { value: () => [window.syntheticPad] });
  });
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (request.url().endsWith('/api/client-events')) connectionReports.push(request.postDataJSON());
    if (request.url().endsWith('/api/metrics')) metricsRequests++;
  });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(base);
  await page.fill('#token', 'browser-test-human'); await page.click('#login-form button');
  await page.waitForSelector('#workspace:not(.hidden)');
  await page.locator('summary', { hasText: '网关设置' }).click();
  await page.waitForSelector('#mark-local-desktop:enabled');
  const acceptDesignation = async dialog => await dialog.accept();
  page.once('dialog', acceptDesignation);
  await page.click('#mark-local-desktop');
  await page.waitForSelector('#local-desktop-enable:enabled');
  await page.waitForFunction(() => document.querySelector('#gateway-config-status').textContent.includes('在线'));
  assert.equal(await page.locator('#windows-download').isVisible(), false);
  await page.check('#agent-downloads-enable');
  await page.waitForSelector('#windows-download:not(.hidden)');
  await page.uncheck('#agent-downloads-enable');
  await page.waitForSelector('#windows-download.hidden', { state: 'attached' });
  await page.locator('summary', { hasText: '网关设置' }).click();
  await page.waitForFunction(() => document.querySelector('#ai-config-state').textContent === '未配置');
  await page.fill('#ai-provider', 'Smoke provider');
  await page.fill('#ai-model', 'smoke-model');
  await page.fill('#ai-api-key', 'ui-smoke-key');
  await page.click('#ai-config-form button[type="submit"]');
  await page.waitForFunction(() => document.querySelector('#ai-config-state').textContent === 'Smoke provider · smoke-model');
  assert.equal(await page.locator('#ai-api-key').inputValue(), '', 'the browser clears the API key after applying it');
  await page.fill('#ai-model', 'second-model');
  await page.selectOption('#ai-effort', 'high');
  await page.click('#ai-apply');
  await page.waitForFunction(() => document.querySelector('#ai-config-state').textContent.includes('second-model'));
  const switchedConfig = await page.evaluate(async () => (await fetch('/api/model/config')).json());
  assert.equal(switchedConfig.reasoningEffort, 'high');
  await page.click('#ai-clear');
  await page.waitForFunction(() => document.querySelector('#ai-config-state').textContent === '未配置');
  assert.equal(await page.locator('#ai-provider').inputValue(), 'OpenAI');
  assert.equal(await page.locator('#ai-model').inputValue(), '');
  assert.equal(await page.locator('#mesh-link').getAttribute('href'), '/management/');
  assert.equal(await page.locator('#diagnostics').getAttribute('open'), null);
  assert.equal(await page.locator('#session-tools').getAttribute('open'), null);
  assert.equal(await page.locator('#paint-fps').isVisible(), true, 'live FPS remains visible with diagnostics collapsed');
  await page.click('#connect'); await page.waitForSelector('#desktop:not(.hidden)');
  // 模型状态保存任务进度。重新渲染表单或控制按钮时须保留该进度。
  const modelSessionId = [...app.sessions.keys()][0];
  const modelEvent = event => app.aiAgent.emit('event', { sessionId: modelSessionId, event });
  modelEvent({ type: 'round', round: 3, provider: 'Smoke', model: 'test' });
  await page.waitForFunction(() => document.querySelector('#ai-status').textContent.includes('第 3 轮'));
  await page.fill('#ai-prompt', 'Keep existing progress visible');
  assert.match(await page.locator('#ai-status').textContent(), /第 3 轮/);
  modelEvent({ type: 'tool_start', action: 'click' });
  modelEvent({ type: 'delta', text: 'Working' });
  await page.waitForFunction(() => document.querySelector('#ai-output').textContent === 'Working');
  await page.fill('#ai-prompt', 'Another form render');
  assert.equal(await page.locator('#ai-status').textContent(), '模型正在操作桌面 · click');
  modelEvent({ type: 'completed' });
  await page.waitForFunction(() => document.querySelector('#ai-status').textContent === '已完成');
  modelEvent({ type: 'snapshot', status: { status: 'idle' } });
  await page.waitForFunction(() => document.querySelector('#ai-status').textContent === '等待配置');
  await page.fill('#ai-prompt', '');

  // 无头 Chrome 的原生全屏请求可能一直未完成。使用页面内的全屏回退功能验证布局。
  await page.evaluate(() => { document.querySelector('#desktop-panel').requestFullscreen = () => Promise.reject(new Error('Synthetic native fullscreen rejection')); });
  await page.click('#fullscreen'); await page.waitForSelector('#desktop-panel.is-fullscreen');
  assert.equal(await page.locator('#diagnostics').isVisible(), false);
  assert.equal(await page.locator('#session-tools').isVisible(), false);
  await page.click('#fullscreen'); await page.waitForSelector('#desktop-panel:not(.is-fullscreen)');
  await page.evaluate(() => { delete document.querySelector('#desktop-panel').requestFullscreen; });
  await page.locator('#desktop').click({ position: { x: 100, y: 150 } });
  await page.waitForFunction(() => document.querySelector('#history').textContent.includes('鼠标'));
  assert.ok(inputs.some(bytes => bytes[1] === 2 && bytes[5] === 2));
  await page.waitForFunction(() => document.querySelector('#resource-status').textContent.includes('实时') &&
    document.querySelector('#cpu').textContent.includes('%') && document.querySelector('#memory').textContent.includes('MiB') &&
    document.querySelector('#network-send').textContent.includes('/s') && document.querySelector('#network-receive').textContent.includes('/s'));
  const metricsRequestCount = metricsRequests;
  await page.waitForTimeout(2100);
  assert.equal(metricsRequests, metricsRequestCount, 'connected viewers receive resource metrics over the existing WebSocket without HTTP polling');
  assert.notEqual(await page.locator('#network-received-total').textContent(), '0 B');
  assert.notEqual(await page.locator('#network-sent-total').textContent(), '0 B');
  await page.evaluate(() => {
    window.syntheticPad = { connected: true, index: 0, id: 'Synthetic Xbox', mapping: 'standard', axes: [0,0,0,0],
      buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })) };
    window.syntheticPad.buttons[0] = { pressed: true, value: 1 };
    window.dispatchEvent(new Event('gamepadconnected'));
  });
  for (let n = 0; n < 100 && !padReports.some(p => p.buttons === 0x1000); n++) await delay(20);
  assert.ok(padReports.some(p => p.buttons === 0x1000), 'plugging a controller forwards input without an enable click');
  assert.equal(padStarts, 1);
  await page.evaluate(() => {
    window.syntheticPad.buttons[1] = { pressed: true, value: 1 };
    window.syntheticPad.buttons[4] = { pressed: true, value: 1 };
    window.syntheticPad.buttons[6] = { pressed: true, value: 1 };
    window.syntheticPad.buttons[7] = { pressed: true, value: 1 };
  });
  for (let n = 0; n < 100 && !padReports.some(p => p.buttons === 0x3100 && p.triggers.every(v => v === 255)); n++) await delay(20);
  assert.ok(padReports.some(p => p.buttons === 0x3100 && p.triggers.every(v => v === 255)), 'A+B+LB and both triggers are sent together');
  const comboCount = padReports.length;
  await page.evaluate(() => { window.syntheticPad.buttons[0] = { pressed: false, value: 0 }; });
  for (let n = 0; n < 100 && !padReports.slice(comboCount).some(p => p.buttons === 0x2100); n++) await delay(20);
  assert.ok(padReports.slice(comboCount).some(p => p.buttons === 0x2100), 'releasing A preserves held B and LB');
  for (let n = 0; n < 100 && !padTraces.some(b => b.events.some(e => e.event === 'send' && e.buttons === 0x3100)); n++) await delay(20);
  assert.ok(padTraces.some(b => b.events.some(e => e.event === 'send' && e.buttons === 0x3100)), 'diagnostic browser batch reaches the gateway with the combo and sequence');
  assert.ok(padTraces.some(b => b.events.some(e => e.event === 'sample' && e.pads[0]?.buttons[4][0])), 'raw browser samples are captured separately');
  for (let n = 0; n < 100 && !padTraces.some(b => b.events.some(e => e.event === 'clock')); n++) await delay(20);
  assert.ok(padTraces.some(b => b.events.some(e => e.event === 'clock')), 'clock round trip is captured');
  await page.evaluate(() => { window.syntheticPad = null; window.dispatchEvent(new Event('gamepaddisconnected')); });
  for (let n = 0; n < 100 && !virtualPad?.suspended; n++) await delay(20);
  assert.equal(virtualPad?.suspended,true,'unplugging neutralizes input while retaining the virtual device');
  assert.equal(padStarts,1,'transient input loss cannot create another virtual controller');
  assert.equal(padReports.at(-1).buttons,0,'input must be released on suspension');
  await page.locator('#session-tools > summary').click();
  await page.fill('#clipboard-text', '手动文字 🖱️'); await page.click('#clipboard-send');
  await page.waitForFunction(() => document.querySelector('#clipboard-status').textContent.includes('已写入'));
  assert.equal(remoteClipboard, '手动文字 🖱️');
  remoteClipboard = '远端复制的文字'; await page.click('#clipboard-get');
  await page.waitForFunction(() => document.querySelector('#clipboard-text').value === '远端复制的文字');
  await page.click('#clipboard-copy'); assert.equal(await page.evaluate(() => navigator.clipboard.readText()), remoteClipboard);
  await page.locator('#clipboard-sync').check();
  await page.waitForFunction(() => document.querySelector('#clipboard-status').textContent.includes('双向同步中'));
  await page.evaluate(() => navigator.clipboard.writeText('本机自动同步 中文'));
  for (let i = 0; i < 50 && remoteClipboard !== '本机自动同步 中文'; i++) await delay(100);
  assert.equal(remoteClipboard, '本机自动同步 中文');
  remoteClipboard = '远端自动同步 中文';
  await page.waitForFunction(async () => (await navigator.clipboard.readText()) === '远端自动同步 中文');
  const dropBytes = [123, 0, 1, 2, 3, 255, 100];
  await page.locator('#viewport').dispatchEvent('drop', { dataTransfer: await page.evaluateHandle(data => {
    const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array(data)], '拖放测试.bin')); return dt;
  }, dropBytes) });
  await page.waitForFunction(() => document.querySelector('#files-progress').textContent.includes('已保存'));
  assert.deepEqual(transferredFiles.get('拖放测试.bin'), Buffer.from(dropBytes));
  await page.waitForSelector('#files-list a');
  const downloaded = page.waitForEvent('download'); await page.locator('#files-list a').click(); const download = await downloaded;
  assert.deepEqual(await fs.readFile(await download.path()), Buffer.from(dropBytes));
  await page.waitForFunction(() => Number(document.querySelector('#refresh-fps').textContent) > 10);
  assert.equal(Number(await page.locator('#paint-fps').textContent()), 0, 'an idle desktop has no new image updates despite ongoing browser refreshes');
  await page.locator('#diagnostics > summary').click();
  await page.click('#frame-test');
  await page.waitForFunction(() => Number(document.querySelector('#probe-fps').textContent) > 8);
  const frameRates = await page.evaluate(() => ({ paint: Number(document.querySelector('#paint-fps').textContent),
    browser: Number(document.querySelector('#probe-fps').textContent), source: Number(document.querySelector('#source-fps').textContent) }));
  assert.equal(frameRates.source, 60);
  assert.ok(frameRates.browser <= 28, `multiple tiles must not inflate the marker rate: ${JSON.stringify(frameRates)}`);
  console.log('Synthetic source 20 FPS, multiple tiles per update:', frameRates);
  await page.waitForFunction(() => document.querySelector('#frame-status').textContent === '双端检测完成');
  assert.ok(Number(await page.locator('#probe-fps').textContent()) > 5, 'completed tests retain the measured browser average');
  await page.waitForFunction(() => document.querySelector('#paint-fps').textContent === '0.0');
  await page.click('#frame-test');
  await page.waitForFunction(() => document.querySelector('#frame-test').textContent === '停止检测');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.equal(await page.locator('#refresh-fps').textContent(), '—');
  assert.match(await page.locator('#frame-status').textContent(), /后台/);
  await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForFunction(() => Number(document.querySelector('#refresh-fps').textContent) > 10);
  await page.click('#frame-test');
  await page.waitForFunction(() => document.querySelector('#frame-status').textContent === '双端检测已停止');
  assert.ok(probeStops >= 2, 'auto completion and manual stop clean up the generator');
  await page.click('#frame-test');
  await page.waitForFunction(() => document.querySelector('#frame-test').textContent === '停止检测');
  await page.click('#handoff'); await page.waitForFunction(() => document.querySelector('#owner-label').textContent === '模型控制');
  await page.waitForFunction(() => document.querySelector('#frame-status').textContent === '双端检测已停止');
  assert.equal(await page.locator('#clipboard-sync').isChecked(), false, 'clipboard synchronization stops on handoff');
  assert.equal(await page.locator('#clipboard-send').isDisabled(), true);
  assert.equal(await page.locator('#files-choose').isDisabled(), true);
  assert.equal(await page.locator('#files-list a').count(), 0, 'old download links clear on handoff');
  assert.equal(await page.locator('#frame-test').isDisabled(), true, 'diagnostic animation stops when handing control to the model');
  const session = [...app.sessions.values()][0], oldGeneration = session.generation;
  const patch = createCanvas(20, 20), ctx = patch.getContext('2d');
  ctx.fillStyle = '#ff0000'; ctx.fillRect(0, 0, 20, 20);
  await desktop.frame.accept(packet(3, Buffer.concat([words(10, 10), patch.toBuffer('image/png')])));
  await page.waitForFunction(() => document.querySelector('#desktop').getContext('2d').getImageData(15,15,1,1).data[0] === 255);
  await desktop.frame.accept(packet(4, words(10, 10, 30, 30, 20, 20)));
  await page.waitForFunction(() => document.querySelector('#desktop').getContext('2d').getImageData(35,35,1,1).data[0] === 255);
  const count = inputs.length;
  await page.locator('#desktop').click({ position: { x: 200, y: 200 } }); await delay(30);
  assert.equal(inputs.length, count, 'view-only browser cannot inject during model control');
  await fs.mkdir('.local', { recursive: true }); await page.screenshot({ path: '.local/browser-desktop.png', fullPage: true });
  await page.click('#take'); await page.waitForFunction(() => document.querySelector('#owner-label').textContent === '人工控制');
  const rejected = await fetch(`${base}/api/sessions/${session.id}/actions`, { method: 'POST', headers: {
    Authorization: 'Bearer browser-test-model', 'Content-Type': 'application/json',
  }, body: JSON.stringify({ generation: oldGeneration, action: { type: 'key', keys: ['A'] } }) });
  assert.equal(rejected.status, 409);
  await page.click('#handoff'); await page.waitForFunction(() => document.querySelector('#owner-label').textContent === '模型控制');
  const generation = session.generation;
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator('.resource-network').isVisible(), true, 'resource network values remain visible on mobile');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'resource panel fits mobile width');
  await page.screenshot({ path: '.local/browser-mobile.png', fullPage: true });
  let failedReconnects = 0;
  await page.route(`**/api/sessions/${session.id}`, async route => {
    if (failedReconnects++ < 2) await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'temporary_unavailable', message: 'Simulated network outage' }) });
    else await route.continue();
  });
  for (const viewer of app.viewers) viewer.terminate();
  await page.waitForFunction(() => document.querySelector('#transport').textContent.includes('重连'));
  assert.equal(await page.locator('#network-receive').textContent(), '—', 'closed connections do not display old throughput as live');
  assert.equal(await page.locator('#refresh-fps').textContent(), '—', 'disconnected viewers do not display old FPS as live');
  await page.waitForFunction(() => document.querySelector('#transport').textContent.includes('WS · 已连接'), null, { timeout: 20_000 });
  assert.ok(failedReconnects >= 3, 'viewer keeps retrying after multiple HTTP failures');
  assert.equal(session.owner, 'model'); assert.equal(session.generation, generation, 'reconnection does not take control from the model');
  await page.route('**/api/devices', route => route.abort('connectionfailed'));
  await page.click('#refresh');
  await page.waitForFunction(() => document.querySelector('#notice').textContent.includes('无法连接服务'));
  assert.equal(await page.locator('#login').isVisible(), false, 'network failure does not log the operator out');
  assert.ok(await page.evaluate(() => JSON.parse(sessionStorage.getItem('desktop.connection-events.v1')).some(e => e.event === 'api_network_error')));
  await page.unroute('**/api/devices');
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#transport').textContent.includes('WS · 已连接'));
  await page.waitForFunction(() => document.querySelector('#resource-status').textContent.includes('实时'));
  for (let i = 0; i < 50 && !connectionReports.some(report => report.events.some(event => event.event === 'api_network_error')); i++) await delay(100);
  assert.ok(connectionReports.some(report => report.events.some(event => event.event === 'api_network_error' && event.route === '/devices')), 'network failure is retained across page reload and uploaded after recovery');
  assert.ok(!JSON.stringify(connectionReports).includes('browser-test-human'), 'connection diagnostics contain no operator token');
  assert.ok(!JSON.stringify(connectionReports).includes(session.id), 'connection diagnostics normalize session-specific paths');
  assert.equal(session.owner, 'model'); assert.equal(session.generation, generation);
  await page.close(); await delay(30);
  assert.equal(session.generation, generation);
  assert.equal(session.owner, 'model');
  assert.deepEqual(errors, []);
  console.log('Browser automatic gamepad attach/input/unplug, manual/automatic clipboard sync, drag upload, exact download, handoff cleanup, FPS, marker-based source comparison, auto/manual stop, background pause, login, native tiles/copy rectangles, mouse input, human/model handoff, stale-action rejection, mobile layout, pushed CPU/memory/traffic, repeated failure recovery and persisted browser network diagnostics: OK.');
  console.log('Synthetic desktop screenshots: .local/browser-desktop.png, .local/browser-mobile.png');
} finally { await browser?.close(); await app.close(); }
