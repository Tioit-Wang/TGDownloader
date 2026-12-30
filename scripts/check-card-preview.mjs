// Independent browser check for group video card play button and hover-preview loading.
// Runs an isolated Vite + headless Chrome fixture with mocked desktop.stream/videoUrl only.
import {createServer as viteServer, version} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';

const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(exe, 'Chrome or Edge required');
const work = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'card-preview-'));
const profile = join(work, 'profile');
let vite, http, browser, ws, exited;
const pending = new Map();
let id = 0, loaded = false;
const errors = [];
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const key = ++id;
    const timer = setTimeout(() => reject(Error(`timeout: ${method}`)), 30000);
    pending.set(key, message => {
      clearTimeout(timer);
      if (message.error) reject(Error(`${method}: ${message.error.message}`));
      else resolve(message.result);
    });
    ws.send(JSON.stringify({id: key, method, params}));
  });
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true, userGesture: true});
  if (result.exceptionDetails) {
    throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'page evaluation failed');
  }
  return result.result?.value;
}
async function waitFor(expression, label, timeout = 12000) {
  const started = Date.now();
  for (;;) {
    const ok = await evaluate(`(()=>{try{return !!(${expression})}catch{return false}})()`);
    if (ok) return;
    if (Date.now() - started > timeout) throw Error(`timeout waiting for ${label}`);
    await delay(25);
  }
}
const move = (x, y) => send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y, button: 'none', pointerType: 'mouse'});
async function click(x, y) {
  await move(x, y);
  await send('Input.dispatchMouseEvent', {type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse'});
  await send('Input.dispatchMouseEvent', {type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse'});
}

try {
  vite = await viteServer({
    configFile: false, envFile: false, cacheDir: join(work, 'cache'), logLevel: 'silent',
    plugins: [{name: 'card-preview-fixture', transformIndexHtml(html) {
      return html.replace('/src/main.tsx', '/scripts/card-preview-fixture.mjs');
    }}],
    server: {middlewareMode: true, hmr: false, watch: null},
  });
  http = createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src blob: data:; script-src 'self'");
    vite.middlewares(req, res);
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const origin = `http://127.0.0.1:${http.address().port}`;
  browser = spawn(exe, ['--headless=new', '--disable-background-networking', '--disable-sync',
    '--no-first-run', '--disable-extensions', '--disable-component-update', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--remote-debugging-port=0',
    '--window-size=1520,1000', `--user-data-dir=${profile}`, 'about:blank'], {stdio: 'ignore'});
  exited = once(browser, 'exit');
  const portFile = join(profile, 'DevToolsActivePort');
  for (let i = 0; !existsSync(portFile); i++) {
    if (i >= 200 || browser.exitCode !== null) throw Error('Chromium startup failed');
    await delay(100);
  }
  const port = Number(readFileSync(portFile, 'utf8').split('\n')[0]);
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`, {signal: AbortSignal.timeout(5000)})).json();
  ws = new WebSocket(pages.find(page => page.type === 'page' && page.url === 'about:blank').webSocketDebuggerUrl);
  await once(ws, 'open');
  ws.onmessage = ({data}) => {
    const message = JSON.parse(data);
    if (message.id) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
      return;
    }
    if (message.method === 'Page.loadEventFired') loaded = true;
    if (message.method === 'Runtime.exceptionThrown') {
      const detail = message.params.exceptionDetails;
      errors.push(detail?.exception?.description || detail?.text || 'page exception');
    }
    if (message.method === 'Fetch.requestPaused') {
      const {requestId, request} = message.params;
      const local = new URL(request.url).origin === origin;
      if (!local) errors.push(`nonlocal-request:${request.url}`);
      void (local ? send('Fetch.continueRequest', {requestId}) :
        send('Fetch.failRequest', {requestId, errorReason: 'BlockedByClient'})).catch(() => errors.push('request-handling'));
    }
  };
  console.log('FIXTURE', process.version, 'Vite', version, (await send('Browser.getVersion')).product);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Fetch.enable', {patterns: [{urlPattern: 'http*'}]});
  await send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: 'light'}]});
  await send('Page.navigate', {url: origin});
  for (let i = 0; !loaded; i++) {
    if (i >= 400) throw Error('page load timeout');
    await delay(50);
  }
  await waitFor('window.__card && typeof window.__card.runMain === "function"', 'fixture module');
  await evaluate('document.getElementById("root").remove()');

  console.log('PASS cover recovery', await evaluate('window.__card.coverRecovery()'));
  console.log('PASS frame fallback', await evaluate('window.__card.frameFallback()'));
  console.log('PASS group selection', await evaluate('window.__card.groupSelection()'));
  console.log('PASS queue playback', await evaluate('window.__card.queuePlayback()'));
  console.log('PASS buffer bar', await evaluate('window.__card.bufferBar()'));

  // 1. reduced motion variant (isolated synthetic events)
  await send('Emulation.setEmulatedMedia', {features: [
    {name: 'prefers-color-scheme', value: 'light'},
    {name: 'prefers-reduced-motion', value: 'reduce'},
  ]});
  const reduced = await evaluate('window.__card.runReduced()');
  console.log('PASS reduced-motion', JSON.stringify(reduced.trace));

  // 2. main flow: threshold, loading position/speed honesty, phases, re-entry starts over, layouts
  await send('Emulation.setEmulatedMedia', {features: [
    {name: 'prefers-color-scheme', value: 'light'},
    {name: 'prefers-reduced-motion', value: 'no-preference'},
  ]});
  const main = await evaluate('window.__card.runMain()');
  assert(main && main.checks === 7, 'layout loop did not finish');
  for (const item of main.trace) console.log('UI_ASSERT', item);
  console.log('PASS main', JSON.stringify({checks: main.checks}));

  // 3. real mouse: :hover reveal, play-button click, boundary, threshold, loading, live speed, stop/restart
  const geo = await evaluate('window.__card.pointerSetup()');
  await move(geo.facePoint.x, geo.facePoint.y);
  await delay(220);
  let state = await evaluate('window.__card.pointerState()');
  assert.equal(state.loading, null, 'hover loading appeared too early');
  assert.ok(state.playOpacity > 0.95, `play not revealed on hover: ${state.playOpacity}`);
  assert.equal(state.playPointerEvents, 'auto', 'play not clickable on hover');
  assert.match(state.playBackgroundImage, /radial-gradient/, 'play base surface changed unexpectedly');

  await move(geo.play.x, geo.play.y);
  await delay(240);
  state = await evaluate('window.__card.pointerState()');
  assert.equal(state.loading, null, 'loading appeared on play target before threshold');
  assert.ok(state.playOpacity > 0.95, 'play faded when pointer moved to it');
  assert.equal(state.playPointerEvents, 'auto', 'play lost pointer events when hovered');
  assert.equal(state.playBackgroundColor, 'rgb(8, 120, 104)', `play hover accent not applied: ${state.playBackgroundColor}`);
  assert.equal(state.playBackgroundImage, 'none', 'play hover kept radial gradient');
  const transformScale = Number((state.playTransform.match(/^matrix\(([^,]+)/) || [])[1]);
  assert.ok(transformScale > 0.99, `play hover scale not settled: ${state.playTransform}`);

  // Clicking the play button opens the full player and never leaves hover loading behind.
  await click(geo.play.x, geo.play.y);
  await waitFor('window.__card.pointerState().hasPlayer', 'player after play-button click');
  state = await evaluate('window.__card.pointerState()');
  assert.equal(state.loading, null, 'play click left hover loading behind');
  assert.equal(state.video, false, 'play click left inline preview video behind');
  await evaluate('document.querySelector(".fp-btn-close")?.click()');
  await waitFor('!document.querySelector(".fp-root")', 'player closed');
  await move(geo.outside.x, geo.outside.y);
  await delay(80);
  await evaluate('window.__card.pointerResetStreams()');

  // Real hover threshold: loading replaces play at threshold, speed stays honest, then real data.
  const armed = Date.now();
  await move(geo.facePoint.x, geo.facePoint.y);
  await delay(260);
  state = await evaluate('window.__card.pointerState()');
  assert.equal(state.loading, null, 'loading appeared before real hover threshold');
  await waitFor('window.__card.pointerState().loading', 'real hover loading', 4000);
  const elapsed = Date.now() - armed;
  assert.ok(elapsed >= 680, `real hover loading too early (${elapsed}ms)`);
  state = await evaluate('window.__card.pointerState()');
  assert.ok(['prepare', 'connecting'].includes(state.loading.phase), `real hover initial phase ${state.loading.phase}`);
  assert.equal(state.loading.phaseText, state.loading.phase === 'prepare' ? '准备中' : '连接中', 'real hover phase text');
  assert.equal(state.loading.speedText, '暂无速度', 'real hover invented speed');
  assert.equal(state.loading.hasSpeed, 'false', 'real hover speed flag');
  assert.equal(state.playDisplay, 'none', 'play visible during real loading');

  await waitFor('window.__card.pointerState().streamsOpen === 1', 'real hover stream', 4000);
  await evaluate('window.__card.pointerResolve()');
  await waitFor('window.__card.pointerState().video', 'real hover video', 4000);
  await evaluate('window.__card.pointerPart(1048576, 1000)');
  state = await evaluate('window.__card.pointerState()');
  assert.equal(state.loading.speedText, '↓ 1.0 MB/s', 'real hover live speed');
  assert.equal(state.loading.hasSpeed, 'true', 'real hover speed flag true');
  assert.equal(state.loading.phase, 'loading', 'real hover loading phase');
  await evaluate('window.__card.pointerVideoEvent("waiting")');
  state = await evaluate('window.__card.pointerState()');
  assert.equal(state.loading.phase, 'buffering', 'real hover buffering phase');
  assert.notEqual(state.loading.display, 'none', 'real hover buffering hidden');
  await evaluate('window.__card.pointerVideoEvent("playing")');
  state = await evaluate('window.__card.pointerState()');
  assert.equal(state.loading.state, 'playing', 'real hover playing state');
  assert.equal(state.loading.display, 'none', 'real hover playing loading visible');
  await evaluate('window.__card.pointerVideoEvent("waiting")');
  state = await evaluate('window.__card.pointerState()');
  assert.equal(state.loading.phase, 'buffering', 'real hover re-buffer phase');
  assert.notEqual(state.loading.display, 'none', 'real hover re-buffer loading hidden');

  // Pointer over the play-button position while loading keeps the preview alive.
  await move(geo.play.x, geo.play.y);
  await delay(140);
  state = await evaluate('window.__card.pointerState()');
  assert.ok(state.loading && state.video, 'pointer over loading/play position stopped preview');

  // Leaving stops immediately and releases the stream.
  await move(geo.outside.x, geo.outside.y);
  await waitFor('!window.__card.pointerState().loading && !window.__card.pointerState().video', 'real hover stopped on leave', 4000);
  state = await evaluate('window.__card.pointerState()');
  assert.ok(state.streamsClosed.includes(9101), `stream not released on leave: ${JSON.stringify(state.streamsClosed)}`);

  // Returning restarts from the threshold with fresh, empty speed data.
  const rearmed = Date.now();
  await move(geo.facePoint.x, geo.facePoint.y);
  await delay(220);
  state = await evaluate('window.__card.pointerState()');
  assert.equal(state.loading, null, 're-entry kept stale loading');
  await waitFor('window.__card.pointerState().loading', 'real hover re-entry loading', 4000);
  assert.ok(Date.now() - rearmed >= 680, 're-entry skipped full hover threshold');
  state = await evaluate('window.__card.pointerState()');
  assert.ok(['prepare', 'connecting'].includes(state.loading.phase), 're-entry phase');
  await move(geo.outside.x, geo.outside.y);
  await waitFor('!window.__card.pointerState().loading', 're-entry leave cleanup', 4000);

  // Enter through the title, then move straight onto the play button (no .cg-face mouseenter).
  await evaluate('window.__card.pointerResetStreams()');
  const titleStart = Date.now();
  await move(geo.titlePoint.x, geo.titlePoint.y);
  await delay(220);
  state = await evaluate('window.__card.pointerState()');
  assert.equal(state.loading, null, 'title hover started loading');
  await move(geo.play.x, geo.play.y);
  await delay(220);
  state = await evaluate('window.__card.pointerState()');
  assert.equal(state.loading, null, 'title-to-play loading before threshold');
  await waitFor('window.__card.pointerState().loading', 'loading from title to play', 4000);
  assert.ok(Date.now() - titleStart >= 980, 'title-to-play threshold did not start at the play button');
  state = await evaluate('window.__card.pointerState()');
  assert.ok(['prepare', 'connecting'].includes(state.loading.phase), 'title-to-play phase');
  assert.equal(state.loading.speedText, '暂无速度', 'title-to-play speed');
  assert.equal(state.playDisplay, 'none', 'title-to-play play still visible');
  await waitFor('window.__card.pointerState().streamsOpen === 1', 'title-to-play stream', 4000);
  await click(geo.play.x, geo.play.y);
  await waitFor('window.__card.pointerState().hasPlayer', 'player from title-to-play click', 4000);
  state = await evaluate('window.__card.pointerState()');
  assert.equal(state.loading, null, 'title-to-play click left loading');
  assert.equal(state.video, false, 'title-to-play click left video');
  await evaluate('document.querySelector(".fp-btn-close")?.click()');
  await waitFor('!document.querySelector(".fp-root")', 'player closed after title path');

  assert.deepEqual(errors, [], `page errors: ${JSON.stringify(errors)}`);
  console.log('PASS card preview: threshold loading at play centre, honest/real speed, prepare+buffer coverage, leave stop and restart, responsive 3-8 cols/list, reduced motion, real pointer + play button');
  console.log('UI_ASSERT ' + JSON.stringify({
    suite: 'card-preview', reduced: reduced.trace, main: main.trace,
    pointer: {thresholdMs: elapsed, reEntryMs: Date.now() - rearmed},
  }));
} catch (error) {
  console.log('FIXTURE failed', error?.stack || String(error));
  console.log('errors', JSON.stringify(errors));
  process.exitCode = 1;
} finally {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({id: ++id, method: 'Browser.close'}));
    ws.close();
  }
  if (browser?.pid && browser.exitCode === null) {
    const fallback = setTimeout(() => browser.kill(), 3000);
    await exited;
    clearTimeout(fallback);
  }
  if (http?.listening) {
    http.closeAllConnections();
    await new Promise(resolve => http.close(resolve));
  }
  await vite?.close();
  rmSync(work, {recursive: true, force: true, maxRetries: 10, retryDelay: 150});
  console.log('FIXTURE cleanup complete');
}
