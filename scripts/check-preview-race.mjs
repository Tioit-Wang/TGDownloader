// 回归：链接下载预览在途时切换画质、修改输入或切换工作区，旧结果与旧 ticket 不得回流到界面或下载。
// 仅使用模拟桌面 IPC 与临时 Chrome；不启动引擎、不读取真实账号或文件、不执行 vite build。
import {createServer} from 'vite';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';

const appSource = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
assert.match(appSource, /<Groups\s+key=\{savedUser\}/, 'App must remount the workspace when the saved account changes');

const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(exe, 'Chrome or Edge required');
const profile = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'preview-race-'));
const server = await createServer({configFile: false, optimizeDeps: {entries: ['src/main.tsx']}, esbuild: {jsx: 'automatic'}, server: {host: '127.0.0.1', port: 0, watch: null, hmr: false}});
await server.listen();
const browser = spawn(exe, ['--headless=new', '--disable-background-networking', '--no-first-run', '--disable-extensions', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], {stdio: ['ignore', 'ignore', 'pipe']});
let ws;
const deadline = setTimeout(() => { browser.kill(); process.exit(1); }, 45000);

async function previewRaceFixture() {
  const React = window.React = (await import('/node_modules/.vite/deps/react.js')).default;
  const {createRoot} = (await import('/node_modules/.vite/deps/react-dom_client.js')).default;
  const {desktop} = await import('/src/desktop.ts');
  const {default: LinkPreview} = await import('/src/LinkPreview.tsx');
  const {default: History} = await import('/src/History.tsx');
  const {preferences, savePreferences, downloadQuality} = await import('/src/quality.ts');
  const {serialized} = await import('/src/browseCache.ts');

  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((ok, no) => { resolve = ok; reject = no; });
    return {promise, resolve, reject};
  };
  const flush = async (frames = 3) => {
    for (let i = 0; i < frames; i++) await new Promise(resolve => requestAnimationFrame(() => resolve()));
  };
  const wait = async (check, label, timeout = 5000) => {
    const started = performance.now();
    for (;;) {
      let value;
      try { value = check(); } catch { value = undefined; }
      if (value) return value;
      if (performance.now() - started > timeout) throw Error(`timeout waiting for ${label}; body=${document.body.innerText.slice(-260)}`);
      await new Promise(resolve => setTimeout(resolve, 15));
    }
  };
  const setValue = (el, value) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', {bubbles: true}));
  };

  let previewCalls = [];
  let enqueueCalls = [];
  let subscribeCalls = [];
  let scanCalls = [];
  let pendingPreview = [];
  let enqueueImpl = null;
  let subsImpl = async () => [];
  let scanImpl = async () => ({added: 0, limited: 0});
  Object.assign(desktop, {
    available: () => true,
    startup: async () => ['0.9.9-test', '7'],
    folder: async () => ({path: 'D:/root-a', free: 1e12}),
    groups: async () => ({groups: [], me: {title: 'test', username: null, avatar: null}}),
    favorite: async () => {},
    queue: async (action, ids) => action === 'list' ? {rows: [], changed: 0} : {rows: [], changed: ids.length},
    quota: async () => ({daily: 1e10, monthly: 1e11, start: 0, end: 0, today: 0, month: 0, confirmed: 0, day: 'test', open: true}),
    quotaFile: async () => null,
    subscriptions: async input => {
      subscribeCalls.push(input);
      return subsImpl(input);
    },
    schedule: async () => [],
    scan: async (...args) => {
      scanCalls.push(args);
      return scanImpl(...args);
    },
    cancelScan: async () => true,
    bot: async () => ({running: false, status: ''}),
    web: async () => ({running: false}),
    stats: async () => ({day: [], month: [], source: [], format: [], queue: {}, total: {ok: 0, failed: 0, percent: 0, bytes: 0, saved: 0}, free: 0, missing: 0, recent: []}),
    mediaAction: async () => '',
    openMessage: async () => {},
    remove: async () => false,
    run: async () => 0,
    videoUrl: () => '',
    preview: args => {
      const record = {...args, quality: downloadQuality()};
      previewCalls.push(record);
      const pending = deferred();
      pendingPreview.push(pending);
      return pending.promise;
    },
    enqueue: (...args) => {
      const [ticket, proxy, indices, ...rest] = args;
      enqueueCalls.push({ticket, proxy, indices, rest});
      if (enqueueImpl) return enqueueImpl(ticket, proxy, indices);
      return Promise.resolve(indices?.length ?? 1);
    },
    enqueueGroup: async (_args, rows) => rows.length,
  });

  let root = null;
  let host = null;
  const cleanup = () => {
    if (root) { root.unmount(); root = null; }
    if (host) { host.remove(); host = null; }
    document.body.replaceChildren();
    localStorage.clear();
    previewCalls = [];
    enqueueCalls = [];
    subscribeCalls = [];
    scanCalls = [];
    pendingPreview = [];
    enqueueImpl = null;
    subsImpl = async () => [];
    scanImpl = async () => ({added: 0, limited: 0});
  };
  const makePreview = (ticket, media = 'document:1080', size = 1080) => ({
    ticket, root: 'D:/root-a', bytes: size, count: 1, next: null,
    rows: [{
      line: 1, peer: '-100', message_id: 5, media_id: media, size, width: 1080, height: 1920,
      kind: 'video', title: 'demo', path: `-100/5_${media.replace(':', '_')}.mp4`,
      variants: [
        {media_id: 'document:720', size: 720, width: 720, height: 1280},
        {media_id: 'document:1080', size: 1080, width: 1080, height: 1920},
      ],
    }],
  });
  const mountLink = (initial = {}) => {
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    const navigateCalls = [];
    const tracked = [];
    let current = {
      user: '7', directory: 'D:/root-a', peers: [], enabled: true, proxy: '127.0.0.1:7890',
      busy: false, setBusy: () => {}, view: 'groups', category: '下载规则',
      settings: () => {}, navigate: v => navigateCalls.push(v), onTracked: v => tracked.push(v),
      ...initial,
    };
    const render = next => {
      current = {...current, ...next};
      root.render(React.createElement(LinkPreview, current));
    };
    render({});
    return {navigateCalls, tracked, render};
  };
  const topQueueTabs = () => $$('.qc-tabs > .qc-tab');
  const activeQueueTab = () => topQueueTabs().find(button => button.getAttribute('aria-selected') === 'true' || button.getAttribute('aria-pressed') === 'true');
  const visibleLinksPanel = () => $$('.links').find(panel => !panel.closest('[hidden]') && panel.querySelector('textarea'));
  const linksArea = () => visibleLinksPanel()?.querySelector('textarea');
  const openLinks = async () => {
    // Let the workspace-reset effect settle before selecting the links tab.
    await new Promise(resolve => setTimeout(resolve, 60));
    const tab = await wait(() => topQueueTabs().find(button => button.textContent.trim() === '消息链接'), 'missing 消息链接 tab');
    tab.click();
    await flush(2);
    await wait(() => linksArea(), 'links textarea');
  };
  const setText = async value => {
    setValue(await wait(() => linksArea(), 'links textarea'), value);
    await flush(1);
  };
  const previewButton = () => {
    const panel = visibleLinksPanel();
    return panel && [...panel.querySelectorAll('.preview-tools button')].find(button => {
      const label = button.textContent.trim();
      return label === '预览链接' || label.includes('正在读取');
    });
  };
  const qualitySection = () => [...document.querySelectorAll('section')].find(section => section.querySelector('h2')?.textContent === '视频画质与预览');
  const qualitySelect = () => {
    const section = qualitySection();
    if (!section) throw Error('missing quality section');
    return section.querySelectorAll('select')[2];
  };
  const selectAndConfirm = async () => {
    await wait(() => $('.candidate-check:checked'), 'candidate selected by default');
    if ($('.candidate-check') && !$('.candidate-check').checked) throw Error('downloadable candidate must be selected by default');
    const go = await wait(() => {
      const button = $('.cg-sel-go');
      return button && !button.disabled && button.textContent.includes('下载所选') ? button : null;
    }, 'selection bar 下载所选');
    go.click();
    const dialog = await wait(() => $('dialog.cg-dialog'), 'confirm dialog');
    const confirm = [...dialog.querySelectorAll('button')].find(button => button.textContent.trim() === '开始下载');
    if (!confirm || confirm.disabled) throw Error('confirm 开始下载 disabled');
    confirm.click();
  };
  const expectBackToTasks = async label => {
    await wait(() => activeQueueTab()?.textContent.trim() === '下载任务', label || 'return to 下载任务 tab');
    if (linksArea()) throw Error('links panel must hide after successful enqueue');
  };
  const expectNoSaveCopy = call => {
    if (call.rest.length) throw Error(`link enqueue leaked extra arguments: ${JSON.stringify(call.rest)}`);
  };

  const results = [];

  // 1. 下载画质在预览在途时切换：旧画质 ticket 不进入 UI 或下载，且新选画质保留。
  cleanup();
  savePreferences({...preferences(), download: 720});
  const qualityApp = mountLink({view: 'queue', category: '传输与额度'});
  await flush(2);
  await openLinks();
  await setText('https://t.me/demo/5');
  previewButton().click();
  await wait(() => previewCalls.length === 1, 'quality preview A');
  if (previewCalls[0].quality !== '720') throw Error(`preview A quality ${previewCalls[0].quality}`);
  await wait(() => previewButton().textContent.includes('正在读取'), 'reading A');
  if (qualitySelect().value !== '720') throw Error('initial download quality must be 720');
  setValue(qualitySelect(), '1080');
  await wait(() => qualitySelect().value === '1080' && preferences().download === 1080, 'quality changed to 1080');
  await wait(() => document.body.innerText.includes('下载画质已变更'), 'quality change notice');
  pendingPreview[0].resolve(makePreview('ticket-720', 'document:720', 720));
  await wait(() => previewButton().textContent === '预览链接', 'reading cleared after stale preview');
  if ($('.candidate-shell')) throw Error('stale 720 preview rendered after quality switch');
  if (document.body.innerText.includes('ticket-720')) throw Error('stale ticket leaked into DOM');
  if (enqueueCalls.length) throw Error('stale preview must not enqueue');
  if (preferences().download !== 1080 || qualitySelect().value !== '1080') throw Error('selected download quality was broken');
  if (!document.body.innerText.includes('下载画质已变更')) throw Error('quality notice lost after stale result');
  previewButton().click();
  await wait(() => previewCalls.length === 2, 'quality preview B');
  if (previewCalls[1].quality !== '1080') throw Error(`re-preview quality ${previewCalls[1].quality}`);
  pendingPreview[1].resolve(makePreview('ticket-1080', 'document:1080', 1080));
  await wait(() => $('.candidate-check'), 'fresh preview rendered');
  await selectAndConfirm();
  await wait(() => enqueueCalls.length === 1, 'fresh ticket enqueued');
  if (enqueueCalls[0].ticket !== 'ticket-1080') throw Error(`wrong download ticket ${enqueueCalls[0].ticket}`);
  if (JSON.stringify(enqueueCalls[0].indices) !== '[0]') throw Error(`wrong indices ${JSON.stringify(enqueueCalls[0].indices)}`);
  expectNoSaveCopy(enqueueCalls[0]);
  if (qualityApp.navigateCalls.length) throw Error('link submission must only change the local tab');
  await expectBackToTasks('return to tasks after quality phase enqueue');
  if (preferences().download !== 1080 || qualitySelect().value !== '1080') throw Error('selected version changed during download');
  results.push('quality-switch');
  cleanup();

  // 2. 在途时修改输入并立即再次预览：旧结果被忽略，新请求结果与 ticket 保留。
  savePreferences({...preferences(), download: 'primary'});
  const inputApp = mountLink({view: 'queue', category: '传输与额度'});
  await flush(2);
  await openLinks();
  await setText('https://t.me/demo/old');
  previewButton().click();
  await wait(() => previewCalls.length === 1, 'input preview A');
  if (previewCalls[0].text !== 'https://t.me/demo/old') throw Error('preview A text mismatch');
  await setText('https://t.me/demo/new');
  previewButton().click();
  await flush(3);
  if (previewCalls.length !== 1) throw Error('second preview must wait behind serialized engine call');
  pendingPreview[0].resolve(makePreview('ticket-old', 'document:720', 720));
  await wait(() => previewCalls.length === 2, 'input preview B invoked');
  if (previewCalls[1].text !== 'https://t.me/demo/new') throw Error(`preview B text ${previewCalls[1].text}`);
  await wait(() => previewButton().textContent.includes('正在读取'), 'preview B stays reading after stale A finishes');
  if ($('.candidate-shell')) throw Error('old text preview rendered while B is active');
  pendingPreview[1].resolve(makePreview('ticket-new', 'document:1080', 1080));
  await wait(() => $('.candidate-check'), 'new text preview rendered');
  await selectAndConfirm();
  await wait(() => enqueueCalls.length === 1, 'new text ticket enqueued');
  if (enqueueCalls[0].ticket !== 'ticket-new') throw Error(`old text ticket leaked to download ${enqueueCalls[0].ticket}`);
  expectNoSaveCopy(enqueueCalls[0]);
  await expectBackToTasks('return to tasks after input phase enqueue');
  results.push('input-edit');
  cleanup();

  // 3. 工作区在预览在途时切换：旧工作区 ticket 不回流。
  savePreferences({...preferences(), download: 1080});
  const workspaceApp = mountLink({user: '7', directory: 'D:/root-a', view: 'queue', category: '传输与额度'});
  await flush(2);
  await openLinks();
  await setText('https://t.me/demo/workspace');
  previewButton().click();
  await wait(() => previewCalls.length === 1, 'workspace preview A');
  workspaceApp.render({user: '7', directory: 'D:/root-b'});
  await flush(3);
  pendingPreview[0].resolve(makePreview('ticket-workspace-a', 'document:1080', 1080));
  await wait(() => !$('.candidate-shell') && !document.body.innerText.includes('正在读取'), 'reading cleared after workspace switch');
  if ($('.candidate-shell')) throw Error('old workspace preview rendered');
  if (document.body.innerText.includes('ticket-workspace-a')) throw Error('old workspace ticket leaked into DOM');
  if (enqueueCalls.length) throw Error('old workspace preview enqueued');
  results.push('workspace-switch');
  cleanup();

  // 4. 已确认下载但 IPC 仍在排队时切换工作区：过期 ticket 不得调用 desktop.enqueue，完成回执也不得落到新工作区。
  savePreferences({...preferences(), download: 1080});
  const queuedApp = mountLink({user: '7', directory: 'D:/root-a', view: 'queue', category: '传输与额度'});
  await flush(2);
  await openLinks();
  await setText('https://t.me/demo/queued');
  previewButton().click();
  await wait(() => previewCalls.length === 1, 'queued preview A');
  pendingPreview[0].resolve(makePreview('ticket-queued', 'document:1080', 1080));
  await wait(() => $('.candidate-check:checked'), 'queued preview rendered');
  const queuedGo = await wait(() => { const button = $('.cg-sel-go'); return button && !button.disabled && button.textContent.includes('下载所选') ? button : null; }, 'queued selection bar');
  queuedGo.click();
  const queuedDialog = await wait(() => $('dialog.cg-dialog'), 'queued dialog');
  let releaseBlock;
  const blocked = serialized(() => new Promise(resolve => { releaseBlock = resolve; }));
  [...queuedDialog.querySelectorAll('button')].find(button => button.textContent.trim() === '开始下载').click();
  await flush(3);
  if (enqueueCalls.length) throw Error('enqueue should be waiting behind serialized blocker');
  queuedApp.render({user: '7', directory: 'D:/root-c'});
  await flush(3);
  releaseBlock();
  await blocked;
  await new Promise(resolve => setTimeout(resolve, 40));
  if (enqueueCalls.length) throw Error(`stale ticket reached desktop.enqueue: ${enqueueCalls[0].ticket}`);
  if (queuedApp.navigateCalls.length) throw Error('stale enqueue navigated the new workspace');
  results.push('queued-ticket');
  cleanup();

  // 5. History 的订阅读取与扫描在工作区切换/卸载后不回流，旧操作结束释放忙碌锁。
  const tracked = [];
  let refreshCalls = 0;
  const oldSub = {
    id: 1, revision: 1, peer: '-100', paused: false, root: 'D:/root-a',
    options: {layout: '{group}/{file}', mode: 'recent', ascending: false, count: 5, formats: ['jpg'], minBytes: 0, maxBytes: 8589934592},
    schedule: null, runs: [],
  };
  const newSub = {...oldSub, id: 2, peer: '-101', root: 'D:/root-b', options: {...oldSub.options, formats: ['png']}};
  const oldSubs = deferred();
  const oldScan = deferred();
  subsImpl = async () => oldSubs.promise;
  scanImpl = async () => oldScan.promise;
  function HistoryHost({workspace, onTracked, refresh}) {
    const [busy, setBusy] = React.useState(false);
    return React.createElement(History, {
      key: workspace, workspace, onTracked, layout: '{group}/{file}', peers: ['-100'], proxy: 'p',
      busy, setBusy, refresh, formats: ['jpg'], minimum: '', maximum: '',
    });
  }
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const renderHistory = workspace => root.render(React.createElement(HistoryHost, {workspace, onTracked: value => tracked.push(value), refresh: () => refreshCalls++}));
  renderHistory('["7","D:/root-a"]');
  await wait(() => $('.history-panel'), 'history panel');
  const manageButton = () => $$('.history-panel button').find(button => button.textContent.includes('读取本机订阅'));
  manageButton().click();
  await wait(() => subscribeCalls.length === 1, 'old workspace subscriptions request');
  renderHistory('["7","D:/root-b"]');
  await flush(2);
  oldSubs.resolve([oldSub]);
  await wait(() => manageButton() && !manageButton().closest('fieldset')?.disabled, 'new workspace history unlocked');
  if (tracked.length) throw Error('old workspace subscriptions flowed into onTracked');
  if (document.querySelector('.history-panel')?.textContent.includes('D:/root-a')) throw Error('old workspace subscription rendered');
  if (refreshCalls) throw Error('old workspace history refreshed the new queue');
  subsImpl = async () => [newSub];
  manageButton().click();
  await wait(() => subscribeCalls.length === 2, 'new workspace subscriptions request');
  await wait(() => tracked.length === 1 && tracked[0][0] === '-101', 'new workspace subscriptions applied');
  await wait(() => document.querySelector('.history-panel')?.textContent.includes('D:/root-b'), 'new workspace subscription rendered');
  const scanButton = () => $$('.history-panel button').find(button => button.textContent.includes('扫描 / 继续添加下载任务'));
  scanButton().click();
  await wait(() => scanCalls.length === 1, 'old workspace scan');
  renderHistory('["7","D:/root-c"]');
  await flush(2);
  oldScan.resolve({added: 9, limited: 0});
  await wait(() => scanButton() && !scanButton().closest('fieldset')?.disabled, 'new workspace scan unlocked');
  if (document.body.innerText.includes('本轮新增 9 项')) throw Error('old workspace scan notice flowed into new workspace');
  if (refreshCalls) throw Error('old workspace scan refreshed the new queue');
  results.push('history-workspace');
  cleanup();

  // Real LinkPreview → MediaHost → FloatingPlayer, simulated IPC only.
  const {useMedia} = await import('/src/mediaContext.ts');
  const mixed = makePreview('mixed').rows[0];
  mixed.localId = 17;
  mixed.variants.reverse();
  function Launcher() {
    const media = useMedia();
    return React.createElement('button',{id:'watch-mixed',onClick:()=>media.open(mixed,[mixed])},'watch');
  }
  const opened=[], submitted=[], urls=[], groupArgs=[];
  desktop.stream=async (_proxy,row,close)=>{ if(close) return 0; opened.push(row.media_id); return 901; };
  desktop.videoUrl=id=>{urls.push(id);return 'data:video/webm;base64,AA=='};
  let answer='rejected';
  desktop.enqueueGroup=async (args,rows)=>{
    groupArgs.push(args);
    submitted.push(rows[0].media_id);
    if(answer==='rejected')throw Error('fixture rejected');
    return answer==='duplicate'?0:1;
  };
  const playerApp=mountLink({children:React.createElement(Launcher)});
  await wait(()=>$('.work-tools'),'workbench tools');
  if($('.save-copy-option') || $('.work-tools .desk-seg')) throw Error('workbench must not keep save-copy option or media/message switch');
  if(!$('.work-tools') || ![...$$('.work-tools button')].some(button=>button.textContent.includes('筛选规则'))) throw Error('workbench must keep .work-tools filter rules');
  (await wait(()=>$('#watch-mixed'),'launcher')).click();
  await wait(()=>urls.includes(17),'local main document');
  // Let the intentionally invalid local source fail first: manual selection must
  // recover from a decoder error, not rely on winning a race with its event.
  await wait(()=>document.body.innerText.includes('不支持此视频格式'),'local decoder failure');
  (await wait(()=>$('.fp-chip[aria-label^="播放版本"]'),'quality chip')).click();
  (await wait(()=>$$('.fp-menu-quality button')[2],'manual 720p')).click();
  await wait(()=>opened.includes('document:720') && urls.includes(901),'manual remote instead of local main',1500)
    .catch(error=>{throw Error(`${error.message}; opened=${JSON.stringify(opened)}, urls=${JSON.stringify(urls)}`)});
  for(const [mode,expected,count] of [['busy','正在处理其他请求',0],['rejected','fixture rejected',1],['duplicate','已有下载任务或已完成',2],['added','已加入下载：',3]]){
    answer=mode;
    playerApp.render({busy:mode==='busy'});await flush();
    $('.fp-btn[aria-label="下载当前项"]').click();
    await wait(()=>$('.fp-toast')?.textContent.includes(expected),'player enqueue '+mode);
    if(submitted.length!==count||submitted.some(id=>id!=='document:720'))throw Error('wrong submission '+JSON.stringify(submitted));
  }
  if(playerApp.navigateCalls.length||!$('.fp-btn-close')) throw Error('player download interrupted the current view');
  if(groupArgs.some(args=>'saveCopy' in args)) throw Error('group submission must not pass saveCopy');
  results.push('manual-source-local-conflict','enqueue-busy/rejected/duplicate/added','group-no-saveCopy');
  cleanup();
  // Restart: no automatic group request before an explicit account endpoint exists.
  const {default:App}=await import('/src/App.tsx');
  const endpoints=[];
  desktop.groups=async proxy=>{endpoints.push(proxy);return {groups:[],me:{title:'test',username:null,avatar:null}}};
  const boot=()=>{
    host=document.body.appendChild(document.createElement('div'));
    root=createRoot(host);root.render(React.createElement(App));
  };
  desktop.startup=async()=>['0.1.0',null,null,false];
  boot();await wait(()=>$('.login-card input')?.value==='127.0.0.1:7890','default login proxy');
  cleanup();
  for(const legacy of [null,'','  ']){
    desktop.startup=async()=>['0.1.0','7',legacy,false];
    boot();await wait(()=>endpoints.length>0,'legacy proxy fallback');
    if(endpoints.some(value=>value!=='127.0.0.1:7890'))throw Error('wrong default proxy');
    cleanup();endpoints.length=0;
  }
  desktop.startup=async()=>['0.1.0',null,null,true];
  boot();await wait(()=>document.body.innerText.includes('上次登录未完成登记'),'pending registration');
  if(endpoints.length||$('.desk'))throw Error('connected during unfinished login');
  cleanup();desktop.startup=async()=>['0.1.0','7','127.0.0.1:11080',false];
  boot();await wait(()=>endpoints.length>0,'first refresh after restart');
  if(endpoints.some(value=>value!=='127.0.0.1:11080'))throw Error('wrong proxy after restart');
  cleanup();results.push('pending-login','proxy-default-and-restore');
  return `PASS preview race: ${results.join(', ')}`;
}

try {
  const port = await new Promise((resolve, reject) => {
    let log = '';
    browser.stderr.on('data', chunk => {
      log = (log + chunk).slice(-4096);
      const match = log.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/);
      if (match) resolve(match[1]);
    });
    browser.once('exit', () => reject(Error('Chrome exited')));
  });
  const page = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {method: 'PUT'})).json();
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await once(ws, 'open');
  let id = 0;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const key = ++id;
    function read(event) {
      const message = JSON.parse(event.data);
      if (message.id !== key) return;
      ws.removeEventListener('message', read);
      if (message.error) reject(Error(message.error.message));
      else resolve(message.result);
    }
    ws.addEventListener('message', read);
    ws.send(JSON.stringify({id: key, method, params}));
  });
  await send('Page.enable');
  await send('Runtime.enable');
  const loaded = new Promise(resolve => ws.addEventListener('message', event => {
    if (JSON.parse(event.data).method === 'Page.loadEventFired') resolve();
  }));
  await send('Page.navigate', {url: server.resolvedUrls.local[0] + 'src/desktop.ts?raw'});
  await loaded;
  const result = await send('Runtime.evaluate', {awaitPromise: true, userGesture: true, returnByValue: true, expression: `(${previewRaceFixture.toString()})()`});
  assert(!result.exceptionDetails, result.exceptionDetails?.exception?.description || 'browser error');
  console.log(result.result.value);
} finally {
  clearTimeout(deadline);
  if (ws?.readyState === 1) ws.send(JSON.stringify({id: 9999, method: 'Browser.close'}));
  else browser.kill();
  if (browser.exitCode === null) await once(browser, 'exit');
  ws?.close();
  await server.close();
  rmSync(profile, {recursive: true, force: true, maxRetries: 3});
}
