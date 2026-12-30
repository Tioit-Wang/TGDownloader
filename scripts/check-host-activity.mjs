// Isolated Chromium check for the real T3g host wiring:
// src/Groups.tsx + src/activityBridge.ts + src/SyncCenter.tsx with synthetic IPC.
// Run from the repository root with PI_SCRATCH_DIR set:
//   node scripts/check-host-activity.mjs
// Uses an in-memory Vite build, loopback-only server, isolated browser profile,
// synthetic IPC payloads and synthetic screenshots. No user config, no network.
import {build, version} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createHash} from 'node:crypto';

const exe = [process.env.CHROMIUM_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/chromium', '/usr/bin/google-chrome'].find(path => path && existsSync(path));
if (!exe) throw Error('Chromium not found');
const scratch = process.env.PI_SCRATCH_DIR || tmpdir();
const dir = 'v1.1/process/T3g/host-extra';
mkdirSync(`${dir}/tests`, {recursive: true});

const bundle = await build({
  configFile: false,
  envFile: false,
  publicDir: false,
  logLevel: 'error',
  build: {write: false, rolldownOptions: {input: 'scripts/host-activity-fixture.mjs'}},
  plugins: [{
    name: 'isolate-tauri',
    enforce: 'pre',
    resolveId(id) {
      if (id === '@tauri-apps/api/core') return '\0tauri-core';
      if (id === '@tauri-apps/api/event') return '\0tauri-event';
      return null;
    },
    load(id) {
      if (id === '\0tauri-core') {
        return [
          'export const invoke=(cmd,args)=>window.fixture.invoke(cmd,args);',
          'export const isTauri=()=>true;',
          'export const convertFileSrc=path=>String(path);',
          'export class Channel{constructor(){this.onmessage=null}}',
        ].join('\n');
      }
      if (id === '\0tauri-event') {
        return 'export const listen=async()=>()=>{};export const emitTo=async()=>{};';
      }
      return null;
    },
  }],
});
const js = bundle.output.find(file => file.type === 'chunk' && file.isEntry).code;
const css = bundle.output.filter(file => file.type === 'asset' && file.fileName.endsWith('.css')).map(file => String(file.source)).join('\n');

function shellHtml() {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Groups 宿主 · 活动合成 IPC</title><style>${css}</style></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`;
}

const server = createServer((req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'none'");
  if (req.url === '/fixture.js') {
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    res.end(js);
    return;
  }
  if (req.url !== '/' && req.url !== '/index.html') { res.writeHead(404).end(); return; }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(shellHtml());
});

const profile = mkdtempSync(join(scratch, 'host-activity-'));
let browser, ws, id = 0, errors = 0, externalRequests = 0;
const pending = new Map();
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const seq = ++id;
    const timer = setTimeout(() => reject(Error('timeout-' + method)), 30000);
    pending.set(seq, message => {
      clearTimeout(timer);
      pending.delete(seq);
      if (message.error) reject(Error(method));
      else resolve(message.result);
    });
    ws.send(JSON.stringify({id: seq, method, params}));
  });
}
async function evaluate(expression, awaitPromise = false, userGesture = false) {
  const result = await send('Runtime.evaluate', {expression, awaitPromise, returnByValue: true, userGesture});
  if (result.exceptionDetails) {
    const text = result.exceptionDetails.exception && result.exceptionDetails.exception.description || result.exceptionDetails.text || 'evaluation';
    throw Error(String(text).split('\n')[0]);
  }
  return result.result.value;
}
const key = new Date().toISOString().replace(/[:.]/g, '');
const shots = [];
async function screenshot(name) {
  const relative = `tests/${key}-host-${name}.png`;
  const png = Buffer.from((await send('Page.captureScreenshot', {format: 'png'})).data, 'base64');
  writeFileSync(`${dir}/${relative}`, png, {flag: 'wx'});
  shots.push(relative);
  console.log(`FIXTURE shot host-${name}.png ${createHash('sha256').update(png).digest('hex').slice(0, 12)}`);
}
async function test(phase) {
  try {
    const lines = await evaluate(`window.test(${JSON.stringify(phase)})`, true, true);
    for (const line of lines || []) console.log(`UI_ASSERT ${line}`);
    return lines || [];
  } catch (error) {
    const message = String(error && error.message || error).replace(/[A-Za-z]:[\\/][^\s]*/g, '[path]').replace(/https?:\/\/[^\s]*/g, '[url]');
    console.log(`UI_ASSERT FAIL ${message}`);
    throw Error(message);
  }
}
async function scrollActivity(selector) {
  if (selector) {
    await evaluate(`(()=>{const p=document.querySelector('.sync-center .sc-panel');const b=p&&p.querySelector('.sc-body');const t=p&&p.querySelector(${JSON.stringify(selector)});if(b&&t){b.scrollTop+=t.getBoundingClientRect().top-b.getBoundingClientRect().top-8}})()`);
  } else {
    await evaluate("(()=>{const b=document.querySelector('.sync-center .sc-body');if(b)b.scrollTop=0})()");
  }
  await delay(80);
}
async function scrollMain(selector) {
  await evaluate(`(()=>{const t=document.querySelector(${JSON.stringify(selector)});if(t)t.scrollIntoView({block:'start'})})()`);
  await delay(80);
}
async function press(name) {
  const map = {
    Tab: {key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9},
    Escape: {key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27},
  };
  const spec = map[name];
  const base = {key: spec.key, code: spec.code, windowsVirtualKeyCode: spec.windowsVirtualKeyCode, nativeVirtualKeyCode: spec.windowsVirtualKeyCode};
  await send('Input.dispatchKeyEvent', {type: 'rawKeyDown', ...base});
  await send('Input.dispatchKeyEvent', {type: 'keyUp', ...base});
  await delay(80);
}
function writePreview() {
  const figures = shots.map(path => `<figure><img alt="${path}" src="${path}"><figcaption>${path}</figcaption></figure>`).join('\n');
  writeFileSync(`${dir}/host-preview.html`, `<!doctype html><html lang="zh"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'unsafe-inline'"><title>T3g · 正式宿主合成 IPC 截图</title><style>body{margin:0;padding:24px;background:#f3f6fa;color:#172e47;font:14px/1.6 "Segoe UI","Microsoft YaHei UI",sans-serif}h1{font-size:20px;margin:0 0 6px}p{color:#51677a;font-size:12px;margin:0 0 18px}figure{margin:0 0 20px;background:#fff;border:1px solid #dfe7ef;border-radius:14px;padding:10px;box-shadow:0 8px 24px rgba(15,23,42,.05)}img{display:block;width:100%;height:auto;border-radius:10px}figcaption{color:#5f7387;font-size:11px;margin-top:6px;font-family:Consolas,monospace}</style><h1>T3g · 正式宿主（Groups + activityBridge + SyncCenter）合成 IPC 截图</h1><p>仅本地合成数据与模拟 IPC；不含账号、真实群组、网络或私人画面。可离线打开。</p>${figures}</html>`, 'utf8');
}

try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = spawn(exe, ['--headless=new', '--disable-background-networking', '--disable-sync', '--disable-component-update', '--disable-extensions', '--no-first-run', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], {stdio: 'ignore'});
  const portFile = join(profile, 'DevToolsActivePort');
  for (let i = 0; !existsSync(portFile); i++) { if (i >= 200) throw Error('Chromium startup'); await delay(100); }
  const port = Number(readFileSync(portFile, 'utf8').split('\n')[0]);
  const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`, {signal: AbortSignal.timeout(5000)})).json();
  ws = new WebSocket(pages.find(page => page.type === 'page' && page.url === 'about:blank').webSocketDebuggerUrl);
  await once(ws, 'open');
  ws.onmessage = ({data}) => {
    const message = JSON.parse(data);
    if (message.id) { pending.get(message.id)?.(message); return; }
    if (message.method === 'Runtime.exceptionThrown') errors++;
    if (message.method === 'Network.requestWillBeSent') {
      try { if (new URL(message.params.request.url).origin !== origin && !message.params.request.url.startsWith('data:')) externalRequests++; } catch { externalRequests++; }
    }
  };
  console.log(`FIXTURE node ${process.version} vite ${version} ${(await send('Browser.getVersion')).product}`);
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false});
  const loaded = await send('Page.navigate', {url: origin});
  for (let i = 0; !await evaluate('!!window.fixture && typeof window.test === "function"'); i++) {
    if (i >= 250) throw Error('page load');
    await delay(50);
  }
  if (loaded.errorText) throw Error('navigation');

  await test('host-boot');
  await test('host-open');
  await scrollActivity('.sc-activity');
  await screenshot('open-activity');
  await press('Tab');
  await test('host-jump-focus');
  await test('host-dedup-pause');
  await scrollActivity('[data-activity-id="durable:scan-41"]');
  await screenshot('dedup-paused');
  await test('host-dedup-resume');
  await test('host-migration-pause');
  await scrollActivity('[data-activity-id="cache:move-7"]');
  await screenshot('migration-paused');
  await test('host-migration-resume');
  await test('host-errors');
  await scrollActivity(null);
  await send('Emulation.setDeviceMetricsOverride', {width: 340, height: 640, deviceScaleFactor: 1, mobile: false});
  await send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: 'reduce'}]});
  await delay(140);
  await test('host-narrow');
  await screenshot('narrow');
  await send('Emulation.setEmulatedMedia', {features: []});
  await send('Emulation.setDeviceMetricsOverride', {width: 1440, height: 900, deviceScaleFactor: 1, mobile: false});
  await delay(140);
  await test('host-jump-subscription');
  await scrollMain('.discovery');
  await screenshot('jump-subscription');
  await test('host-jump-migration');
  await scrollMain('.preview-settings');
  await screenshot('jump-migration');
  await test('host-jump-dedup');
  await scrollMain('.media-library');
  await screenshot('jump-dedup');
  await test('host-jump-download');
  await screenshot('jump-queue');
  await test('host-jump-review');
  await test('host-switch');
  await scrollActivity('.sc-activity');
  await screenshot('peer-b');
  await test('host-return');
  for (const phase of ['both', 'one', 'other', 'expire']) {
    await test(`host-${phase}`);
    await scrollActivity(phase === 'expire' ? null : '.sc-activity');
    await screenshot(phase);
  }
  await test('host-recover');
  await test('host-final');
  if (errors || externalRequests) throw Error(`page errors=${errors} external=${externalRequests}`);

  const artifacts = await evaluate('window.getArtifacts()', true);
  const generatedAt = new Date().toISOString();
  writePreview();
  writeFileSync(`${dir}/tests/${key}-host-evidence.json`, JSON.stringify({...artifacts, generatedAt, screenshots: shots, pageErrors:errors, externalRequests}, null, 2), {flag:'wx'});
  console.log(`FIXTURE pass suites=host screenshots=${shots.length} errors=${errors} external=${externalRequests}`);
} catch (error) {
  const message = String(error && error.message || error).replace(/[A-Za-z]:[\\/][^\s]*/g, '[path]').replace(/https?:\/\/[^\s]*/g, '[url]');
  console.log(`FIXTURE failed ${message}`);
  process.exitCode = 1;
  try {
    const trace = await evaluate('window.getTrace()');
    for (const line of trace.slice(-12)) console.log(`UI_ASSERT trace ${line}`);
    const unexpected = await evaluate('JSON.stringify(window.hostTest ? window.hostTest.unexpected : [])');
    if (unexpected && unexpected !== '[]') console.log(`UI_ASSERT unexpected ${unexpected}`);
  } catch {}
} finally {
  try { if (ws?.readyState === WebSocket.OPEN) { ws.send(JSON.stringify({id: ++id, method: 'Browser.close'})); ws.close(); } } catch {}
  if (browser?.pid && browser.exitCode === null) { const fallback = setTimeout(() => browser.kill(), 3000); await once(browser, 'exit').catch(() => {}); clearTimeout(fallback); }
  try { server.closeAllConnections(); } catch {}
  await new Promise(resolve => server.close(resolve));
  rmSync(profile, {recursive: true, force: true, maxRetries: 10, retryDelay: 150});
  if (!process.exitCode) console.log('FIXTURE cleanup complete');
}
