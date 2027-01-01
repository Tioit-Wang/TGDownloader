// Node 22 + installed Chromium; run from the repository root with PI_SCRATCH_DIR set.
import {createServer as viteServer, version} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import installWorkspace from './tracking-fixture.mjs';
import installManager, {exerciseManager} from './track-manager-fixture.mjs';
import {createHash} from 'node:crypto';

const dir = 'v1.1/process/T1a/repick/tests';
mkdirSync(dir, {recursive:true});
const files = ['src/Groups.tsx', 'src/TrackDialog.tsx', 'src/TrackDialog.css', 'src/desktop.ts',
  'src/TrackingRail.tsx', 'src/TrackingRail.css',
  'src/GrantDialog.tsx', 'src/GrantDialog.css',
  'scripts/tracking-fixture.mjs', 'scripts/check-track-manager.mjs', 'scripts/track-manager-fixture.mjs'];
const sha = data => createHash('sha256').update(data).digest('hex');
const digest = () => sha(Buffer.concat(files.sort().flatMap(path => [Buffer.from(path+'\0'), readFileSync(path)])));
function stamp() {
  const now = new Date(), offset = -now.getTimezoneOffset();
  const pad = n => String(n).padStart(2, '0');
  return new Date(+now + offset*60000).toISOString().slice(0,-1) + (offset<0?'-':'+') +
    pad(Math.floor(Math.abs(offset)/60)) + ':' + pad(Math.abs(offset)%60);
}
const cases = {
  A1:'名称和用户名搜索，归档频道批选提交三个会话（含限制转发频道）；单独快加一群',
  A2:'手动、更新、访问、名称、资源数排序及回切，单群和全部已读，再新发仅一角标',
  A3:'右键仅四项，置顶，二次确认取消和移除，展开无请求，底部和添加框同一关系恢复',
  A5:'群2取消零写；7/11 视频+替换拒绝后重试，旧列表迟到不回滚，新刷新失败提示；7/12 关闭，零入队',
  'A5-late':'群2授权成功后过期刷新拒绝不再显示旧错误；关闭保持可用，零入队',
  A7:'三行 epoch 4，选群2；设置→媒体目录取消不改快照，确认同路径重取 tracking_list 三行 5；工作台保留群2，右键确认视频+替换授权携带 5，零入队',
};

const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if (!exe || !process.env.PI_SCRATCH_DIR) throw Error('Local Chrome/Edge and PI_SCRATCH_DIR required');
const work = mkdtempSync(join(process.env.PI_SCRATCH_DIR, 'manager-'));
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
  const env = [process.platform, process.arch, process.version, 'Vite', version, (await send('Browser.getVersion')).product].join(' ');
  console.log('FIXTURE', env);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Fetch.enable', {patterns: [{urlPattern: 'http*'}]});
  await send('Page.addScriptToEvaluateOnNewDocument', {source: `(${installManager})(${installWorkspace})`});
  for (const [mode, expected] of Object.entries(cases)) {
    const start = stamp(), before = digest();
    const key = start.replace(/[:.-](?=\d)/g,'') + '-' + mode;
    const evaluate = phase => send('Runtime.evaluate', {
      expression: `(${exerciseManager})('${phase}')`, awaitPromise: true, returnByValue: true, userGesture: true,
    }).then(r => r.result.value ?? {trace:[], violations:['evaluation']});
    let png, result;
    errors = [];
    try {
      for (const url of ['about:blank', `${origin}/?${mode}`]) {
        loaded = false;
        await send('Page.navigate', {url});
        for (let i=0; !loaded; i++) {
          if (i>=300) throw Error('load');
          await delay(100);
        }
        if (url === 'about:blank') await send('Storage.clearDataForOrigin', {origin, storageTypes:'all'});
      }
      result = await evaluate(mode);
      if (mode==='A3' && !result.violations.length && !errors.length) {
        const data = Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64');
        png = `${key}.png`;
        writeFileSync(join(dir,png), data, {flag:'wx'});
        console.log('FIXTURE', png, sha(data));
        result = await evaluate('restore');
      }
    } catch (e) { errors.push('driver-' + e.name); }
    const end = stamp(), after = digest();
    const {trace, violations} = result ?? {trace:[],violations:['incomplete']};
    violations.push(...errors);
    if (before !== after) violations.push('source-changed');
    const failed = violations.length > 0;
    const line = (failed ? 'FIXTURE ' : 'UI_ASSERT ') + JSON.stringify({mode, violations, trace});
    console.log(line);
    if (failed) process.exitCode = 1;
    writeFileSync(join(dir, key+'.md'), `# T1a-${mode} · ${failed?'失败':'通过'}
- ${start} → ${end}，${Date.parse(end)-Date.parse(start)} ms。${env}，真实 React 与隔离 Chromium，合成内存 IPC。执行者及复测关联见 [时间线](../RUN.md)。
- 项目根 node scripts/check-track-manager.mjs；每例清空源存储，结束清理临时配置。输入及断言见 track-manager-fixture.mjs。预期：${expected}。
- 源摘要（相对路径排序 + NUL + 文件内容）${files.join(', ')}：${before} → ${after}。
- 场景 1，通过 ${+!failed}，失败 ${+failed}，跳过 0；场景码 ${+failed}，整批命令退出码见下。${png?`[合成截图](${png}) SHA256 ${sha(readFileSync(join(dir,png)))}`:''}
- 实得（合成编号；不代表 Rust、真实持久化或外网）：

    ${line}
`,{flag:'wx'});
    console.log('FIXTURE', key+'.md');
    process.once('exit', code => writeFileSync(join(dir,key+'.md'), `\n- 整批命令退出码 ${code}。\n`, {flag:'a'}));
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
