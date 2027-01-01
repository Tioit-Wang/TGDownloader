// Node 22 + installed Chromium; run from the repository root with PI_SCRATCH_DIR set.
import {createServer as viteServer, version} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if (!exe || !process.env.PI_SCRATCH_DIR) throw Error('Local Chrome/Edge and PI_SCRATCH_DIR required');
const work = mkdtempSync(join(process.env.PI_SCRATCH_DIR, 'feed-water-'));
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
    resolve: {dedupe:['react','react-dom']},
    optimizeDeps: {include:['react','react-dom/client','react/jsx-runtime','react/jsx-dev-runtime','@tauri-apps/api/core','@tauri-apps/api/event']},
    plugins: [{name: 'feed-water', transformIndexHtml(html,ctx) {
      const entry=ctx.originalUrl?.includes('?crossCheck')?'cross-check':ctx.originalUrl?.includes('?searchCovers')?'search-cover':ctx.originalUrl?.includes('?pipeline')?'cover-pipeline':'feed-water';
      return html.replace('/src/main.tsx', `/scripts/${entry}-fixture.mjs`);
    }}],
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
    if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.exception?.description?.split('\n').slice(0,4).join(' ')??'page-exception');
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
  const pipeline=['pipeline200','pipeline1000','pipeline5000','pipelineBackoff'];
  for (const mode of (process.argv.includes('--cross-only')?['crossCheck']:process.argv.includes('--scroll-only')?['scroll']:process.argv.includes('--pipeline-only')?pipeline:process.argv.includes('--search-only')?['searchCovers']:['crossCheck','scroll','searchCovers',...pipeline,'gridWait','restore','switch12','exact200','mixed12','skip','timeout','ready','cool','water','speed','visit'])) {
    // Isolate scenarios. The same-library reopen occurs inside exact200, before this reset.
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
    // A late about:blank load event is not evidence that the ESM fixture ran.
    for(let i=0;i<200;i++){
      const {result}=await send('Runtime.evaluate',{expression:`location.search==='?${mode}'&&typeof window.exerciseWater==='function'`});
      if(result.value)break;
      await delay(50);
    }
    const {result,exceptionDetails} = await send('Runtime.evaluate', {expression: 'window.exerciseWater()',
      awaitPromise: true, returnByValue: true, userGesture: true});
    const {trace, failures, fixture} = result.value ?? {trace: [], failures: [], fixture: [exceptionDetails?.exception?.description?.split('\n')[0]??'evaluation']};
    fixture.push(...errors);
    for(const fact of trace)console.log('FIXTURE '+JSON.stringify(fact));
    const failed = failures.length || fixture.length;
    console.log((failed ? 'FIXTURE ' : 'UI_ASSERT ') + JSON.stringify({mode, failures, fixture, trace}));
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
