// Node 22 + installed Chromium; run from the repository root with PI_SCRATCH_DIR set.
import {createServer as viteServer, version} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import installWorkspace from './tracking-fixture.mjs';
import installCatalog, {makeClip, exerciseCatalog} from './catalog-fixture.mjs';

const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if (!exe || !process.env.PI_SCRATCH_DIR) throw Error('Local Chrome/Edge and PI_SCRATCH_DIR required');
const work = mkdtempSync(join(process.env.PI_SCRATCH_DIR, 'catalog-'));
const profile = join(work, 'profile');
let vite, http, browser, ws, exited;
const pending = new Map();
let id = 0, loaded, errors = [];
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const key = ++id;
    const timer = setTimeout(() => reject(Error(`timeout: ${method}`)), 45000);
    pending.set(key, message => {
      clearTimeout(timer);
      if (message.error) reject(Error(method)); else resolve(message.result);
    });
    ws.send(JSON.stringify({id: key, method, params}));
  });
}
try {
  vite = await viteServer({configFile: false, envFile: false, cacheDir: join(work, 'cache'),
    server: {middlewareMode: true, hmr: false, watch: null}, logLevel: 'silent'});
  http = createServer((req, res) => {
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src blob:");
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
    if (i >= 200 || browser.exitCode !== null) throw Error('Chromium startup');
    await delay(100);
  }
  const port = Number(readFileSync(portFile, 'utf8').split('\n')[0]);
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`, {signal: AbortSignal.timeout(5000)})).json();
  ws = new WebSocket(pages.find(p => p.type === 'page' && p.url === 'about:blank').webSocketDebuggerUrl);
  await once(ws, 'open');
  ws.onmessage = ({data}) => {
    const {id, method, params, ...message} = JSON.parse(data);
    if (id) { pending.get(id)?.(message); pending.delete(id); return; }
    if (method === 'Page.loadEventFired') loaded = true;
    if (method === 'Runtime.exceptionThrown') errors.push('page-exception');
    if (method === 'Fetch.requestPaused') {
      const {requestId, request} = params;
      const local = new URL(request.url).origin === origin;
      if (!local) errors.push('nonlocal-request');
      void (local ? send('Fetch.continueRequest', {requestId}) :
        send('Fetch.failRequest', {requestId, errorReason: 'BlockedByClient'})).catch(() => errors.push('request-handling'));
    }
  };
  console.log('FIXTURE', process.version, 'Vite', version, (await send('Browser.getVersion')).product);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Fetch.enable', {patterns: [{urlPattern: 'http*'}]});
  await send('Page.addScriptToEvaluateOnNewDocument', {source: `(${installCatalog})(${installWorkspace})`});
  for (const mode of ['offline', 'deleted', 'lost', 'restart']) {
    // Discard the previous React tree AND IndexedDB; only the synthetic native snapshot survives.
    loaded = false;
    await send('Page.navigate', {url: 'about:blank'});
    for (let i = 0; !loaded; i++) {
      if (i >= 200) throw Error('blank navigation timeout');
      await delay(50);
    }
    await send('Storage.clearDataForOrigin', {origin, storageTypes: 'all'});
    loaded = false; errors = [];
    await send('Page.navigate', {url: `${origin}/?${mode}`});
    for (let i = 0; !loaded; i++) {
      if (i >= 300) throw Error('page load timeout');
      await delay(100);
    }
    const evaluate = fn => send('Runtime.evaluate', {expression: `(${fn})()`, awaitPromise: true, returnByValue: true, userGesture: true});
    let clipError;
    if (mode === 'lost' || mode === 'deleted') {
      for (let attempt = 1; attempt <= 3; attempt++) {
        clipError = (await evaluate(makeClip)).exceptionDetails;
        if (!clipError) break;
        console.log('FIXTURE clip', mode, attempt, clipError.exception?.className, clipError.lineNumber);
      }
    }
    const result = clipError ? null : (await evaluate(exerciseCatalog)).result.value;
    const {trace, failures, fixture} = result ?? {trace: [], failures: [], fixture: [clipError ? 'clip' : 'evaluation']};
    fixture.push(...errors);
    const failed = failures.length || fixture.length;
    console.log((failed ? 'FIXTURE ' : 'UI_ASSERT ') + JSON.stringify({mode, trace, failures, fixture}));
    if (failed) process.exitCode = 1;
  }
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
  if (http?.listening) { http.closeAllConnections(); await new Promise(resolve => http.close(resolve)); }
  await vite?.close();
  rmSync(work, {recursive: true, force: true, maxRetries: 10, retryDelay: 150});
  console.log('FIXTURE cleanup complete');
}
