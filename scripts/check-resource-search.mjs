// Node 22 + installed Chromium; run from the repository root with PI_SCRATCH_DIR set.
import {createServer as viteServer, version} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const fixtureSource = `
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import ResourceSearch from '/src/ResourceSearch.tsx';
import {MediaContext} from '/src/mediaContext.ts';
window.exerciseSearch=${exercise.toString()};
`;
const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if (!exe || !process.env.PI_SCRATCH_DIR) throw Error('Local Chrome/Edge and PI_SCRATCH_DIR required');
const work = mkdtempSync(join(process.env.PI_SCRATCH_DIR, 'resource-search-'));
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
    plugins: [{name: 'resource-search',resolveId(id){ if(id==='/scripts/resource-search-fixture.mjs')return id; },load(id){ if(id==='/scripts/resource-search-fixture.mjs')return fixtureSource; },transformIndexHtml(html) {
      return html.replace('/src/main.tsx', '/scripts/resource-search-fixture.mjs');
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
    if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.exception?.description?.split('\n').slice(0,3).join(' ')??'page-exception');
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
  for (const mode of ['search']) {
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
    const {result} = await send('Runtime.evaluate', {expression: 'window.exerciseSearch()',
      awaitPromise: true, returnByValue: true, userGesture: true});
    const {trace, failures, fixture} = result.value ?? {trace: [], failures: [], fixture: ['evaluation']};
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

// Injected in a local-only Vite entry; no real desktop bridge or user profile.
async function exercise() {
  const trace=[], failures=[], fixture=[], prefs=new Map(), calls=[];
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const wait=async (check,name)=>{
    for(let i=0;i<100;i++){if(check())return;await sleep(25);}
    throw Error(name);
  };
  const assert=(ok,name)=>{(ok?trace:failures).push(name);};
  const el=label=>document.querySelector(`[aria-label="${label}"]`);
  function select(label,value){const control=el(label);control.value=value;control.dispatchEvent(new Event('change',{bubbles:true}));}
  const contents=()=>document.querySelector('.resource-search')?.textContent??'';
  let release,located,favorite;
  const root=createRoot(document.getElementById('root'));
  const media={scope:'fixture',proxy:'',favorite:()=>false,progress:()=>0,position:()=>0,local:()=>false,
    toggle:r=>{favorite=r.peer;},hover:r=>{if(r)failures.push('remote-hover');},open:()=>failures.push('remote-open'),
    download:()=>failures.push('download')};
  window.__TAURI_INTERNALS__={invoke:async()=>{failures.push('unexpected-ipc');throw Error('unexpected IPC');}};
  const preferences=async(peer,settings)=>{
    if(settings)prefs.set(peer,settings);
    return prefs.get(peer)??{category:peer?'media':'all',sort:'newest',filenameOnly:false};
  };
  const query=async q=>{
    calls.push(q);
    const first=calls.length===1;
    if(first)await new Promise(resolve=>{release=resolve;});
    const peer=q.peer??'-1';
    return {rows:[{peer,message_id:42,line:1,sourceTitle:`source ${peer}`,removed:false,kind:'video',size:10,
      name:first?'stale.mp4':'fresh.mp4',media_id:'document:42',downloadBlocked:'local only',
      catalog:{version:'document:42',item:0,versions:1,remote:'normal',local:'none',sources:[]}}],
      counts:{all:1,media:1,video:1},after:null,matched:1,complete:q.filenameOnly,total:q.filenameOnly?1:q.includeRemoved?200:null};
  };
  const mount=currentPeer=>root.render(h(MediaContext.Provider,{value:media},h(ResourceSearch,{
    account:'1',root:'fixture',currentPeer,text:'blue sky',query,preferences,onLocate:row=>{located=row;}})));
  try {
    mount('-1');await wait(()=>release,'first-query');
    assert(!calls[0].peer&&!calls[0].includeRemoved&&calls[0].text==='blue sky','global-default');
    const previous=el('资源排序');mount('-2');await wait(()=>el('资源排序')&&previous!==el('资源排序'),'new-panel');
    select('搜索范围','current');await wait(()=>el('资源分类')?.value==='media','current-scope');
    select('资源排序','oldest');await wait(()=>calls.some(q=>q.peer==='-2'&&q.sort==='oldest')&&contents().includes('fresh.mp4'),'sorted');
    release();await sleep(280);
    assert(!contents().includes('stale.mp4')&&contents().includes('fresh.mp4'),'ignore-stale');
    assert(prefs.get('-2')?.sort==='oldest'&&!prefs.has('-1'),'isolated-preferences');
    assert(contents().includes('统计中')&&contents().includes('尚未收全')&&!contents().includes('%'),'unknown-no-percent');
    const check=title=>[...document.querySelectorAll('.rs-tools label')].find(l=>l.textContent.includes(title)).querySelector('input').click();
    check('包含已移除');await wait(()=>contents().includes('约 200'),'estimate');
    check('仅文件名');await wait(()=>contents().includes('共 1 项'),'calibration');
    assert(!contents().includes('尚未收全')&&calls.at(-1).filenameOnly,'calibration');
    el('紧凑列表').click();await wait(()=>el('紧凑列表').getAttribute('aria-pressed')==='true','layout');
    const face=document.querySelector('.cg-face');face?.dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));
    await sleep(300);
    document.querySelector('.candidate-open')?.click();
    document.querySelector('[aria-label^="收藏 "]')?.click();
    assert(favorite==='-2','favorite');
    assert(el('定位资源来源').textContent.includes('source -2'),'source-title');
    select('定位资源来源','0');assert(located?.peer==='-2'&&located.message_id===42,'locate-source');
    assert(calls.length<=5,'bounded-local-queries');
    trace.push(`queries=${calls.length}`);
  } catch(e) {fixture.push(e.message);}
  finally {root.unmount();}
  return {trace,failures,fixture};
}
