// 设计系统验证：独立临时 Chrome + 模拟 IPC，加载真实 React 组件检查导航、主题、缩放与溢出。
// 模拟边界：全部桌面命令由 scripts/design-fixture.mjs 返回演示数据；不启动引擎、不读取真实账号/凭据、不联网、不修改应用数据。
import {createServer} from 'vite';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';

const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(exe, 'Chrome or Edge required');
const fixture = (await import('./design-fixture.mjs')).default;
const profile = mkdtempSync(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'design-'));
const server = await createServer({configFile:false,envDir:false,optimizeDeps:{entries:['src/main.tsx']},esbuild:{jsx:'automatic'},server:{host:'127.0.0.1',port:0,watch:null,hmr:false},
  plugins:[{name:'design-empty-page',configureServer(vite){
    vite.middlewares.use('/design-blank',(_req,res)=>{res.setHeader('Content-Type','text/html');res.end('<!doctype html><meta charset="utf-8"><body></body>')});
  }}]});
await server.listen();
const base = server.resolvedUrls.local[0];
const browser = spawn(exe, ['--headless=new', '--disable-background-networking', '--no-first-run', '--disable-extensions', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], {stdio: ['ignore', 'ignore', 'pipe']});
let ws;
const deadline = setTimeout(() => browser.kill(), 150000);
const pending = new Map();
const exceptions = [];
let nextId = 0;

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
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const request = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) request.reject(Error(`${request.method}: ${message.error.message}`));
      else request.resolve(message.result);
      return;
    }
    if (message.method === 'Runtime.exceptionThrown') {
      const detail = message.params.exceptionDetails;
      exceptions.push(detail?.exception?.description || detail?.text || 'page exception');
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, {resolve, reject, method});
    ws.send(JSON.stringify({id, method, params}));
  });
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', {expression, awaitPromise: true, userGesture: true, returnByValue: true});
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'page evaluation failed');
    return result.result?.value;
  };
  const loadEvent = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.removeEventListener('message', handler); reject(Error('load timeout')); }, 20000);
    function handler(event) {
      const message = JSON.parse(event.data);
      if (message.method === 'Page.loadEventFired') {
        clearTimeout(timer);
        ws.removeEventListener('message', handler);
        resolve();
      }
    }
    ws.addEventListener('message', handler);
  });
  const navigate = async url => {
    const loaded = loadEvent();
    await send('Page.navigate', {url});
    await loaded;
  };
  const metrics = (width, height, dsf, mobile = false) => send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: dsf, mobile});
  const media = features => send('Emulation.setEmulatedMedia', {features});
  const settle = ms => evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(resolve,${ms}))))`);
  const waitFor = (expression, label, timeout = 8000) => evaluate(`new Promise((resolve,reject)=>{const started=performance.now();const tick=()=>{let ok=false;try{ok=!!(${expression})}catch{}if(ok)return resolve(true);if(performance.now()-started>${timeout})return reject(Error('timeout waiting for ${label}'));setTimeout(tick,25)};tick()})`);
  const key = async (key, code, vk) => {
    await send('Input.dispatchKeyEvent', {type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk});
    await send('Input.dispatchKeyEvent', {type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk});
  };
  const rgb = value => {
    const match = String(value ?? '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    assert.ok(match, `expected rgb color, got ${value}`);
    return [+match[1], +match[2], +match[3]];
  };
  const expectColor = (value, expected, label) => assert.deepEqual(rgb(value), expected, `${label}: ${value} != rgb(${expected.join(', ')})`);
  const expectContrast = (state, label) => {
    const failed = state.contrasts.filter(item => !item.ok);
    assert.deepEqual(failed, [], `${label} contrast failures`);
    const normal = state.contrasts.filter(item => item.min === 4.5).map(item => item.ratio);
    return `${state.contrasts.length} 组，普通文字最低 ${Math.min(...normal)}:1`;
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await media([{name: 'prefers-color-scheme', value: 'light'}]);
  await metrics(1040, 700, 1);
  await navigate(base + 'design-blank');

  if(process.argv.includes('--network')){
    await evaluate(`(${fixture.toString()})('network')`);
    await waitFor(`document.querySelector('.rail-network')?.textContent.includes('下载2.0MB/s上传32KB/s')`, 'aggregate rates');
    await evaluate('window.__networkIdle = [100000000,20000000]');
    await waitFor(`document.querySelector('.rail-network')?.textContent.includes('下载0B/s上传0B/s')`, 'idle rates');
    for(const [width,height] of [[1040,700],[800,600],[640,500]]){
      await metrics(width,height,1);
      await settle(50);
      const nav=await evaluate(`(()=>{const rail=document.querySelector('.desk-rail');return {fits:rail.scrollWidth<=rail.clientWidth && rail.scrollHeight<=rail.clientHeight,labels:[...rail.querySelectorAll('button')].map(b=>b.ariaLabel)}})()`);
      assert.deepEqual(nav,{fits:true,labels:['工作台','搜索','下载中心','媒体库','我的收藏','观看历史','设置']},`navigation at ${width}x${height}`);
    }
    assert.deepEqual(exceptions,[]);
    console.log('PASS navigation aggregate download/upload, idle reset, rail layout');
  } else {
  // ---------- 工作区：真实 App/Groups/Navigation/ThemeSwitch/MediaLibrary/LinkPreview/History ----------
  const setup = await evaluate(`(${fixture.toString()})('workspace')`);
  assert.equal(setup.mode, 'workspace');
  const initial = await evaluate('window.__design.themeState()');
  assert.equal(initial.storageLength, 0, 'initial load must not write localStorage');
  assert.equal(initial.theme, 'light');
  assert.equal(initial.preference, 'system');
  assert.equal(initial.colorScheme, 'light');
  assert.match(initial.systemTitle, /当前浅色/);
  expectColor(initial.bodyBg, [243, 246, 250], 'light body');
  console.log(`PASS initial theme: system→light, zero storage on load; contrast ${expectContrast(initial, 'light initial')}`);

  const prepared = await evaluate('window.__design.prepareAll()');
  assert.equal(prepared.groups, 3);
  assert.equal(prepared.queueRows, 5);
  assert.ok(prepared.mediaCards >= 4, `media cards ${prepared.mediaCards}`);
  assert.ok(prepared.mediaImgs >= 1, `media thumbnails ${prepared.mediaImgs}`);
  assert.ok(prepared.subscriptions >= 1);
  assert.ok(prepared.overviewRows >= 1);
  assert.equal(prepared.queueListCalls, 1, 'queue loaded once before navigation');

  const dark = await evaluate(`window.__design.clickTheme('深色主题')`);
  assert.equal(dark.theme, 'dark');
  assert.equal(dark.preference, 'dark');
  assert.equal(dark.stored, 'dark');
  assert.equal(dark.colorScheme, 'dark');
  assert.equal(dark.inlineColorScheme, 'dark');
  assert.deepEqual(dark.pressed, ['深色主题']);
  expectColor(dark.bodyBg, [11, 19, 27], 'dark body');
  expectColor(dark.barColor, [230, 240, 247], 'dark app bar text');
  expectColor(dark.cardBg, [18, 29, 39], 'dark card');
  expectColor(dark.inputBg, [13, 23, 32], 'dark input');
  expectColor(dark.queueBg, [14, 24, 33], 'dark queue');
  expectColor(dark.libraryBg, [18, 29, 39], 'dark library');
  const darkContrast = expectContrast(dark, 'dark');

  const light = await evaluate(`window.__design.clickTheme('浅色主题')`);
  assert.equal(light.theme, 'light');
  assert.equal(light.preference, 'light');
  assert.equal(light.stored, 'light');
  assert.equal(light.colorScheme, 'light');
  assert.deepEqual(light.pressed, ['浅色主题']);
  expectColor(light.bodyBg, [243, 246, 250], 'light body');
  expectColor(light.barColor, [23, 46, 71], 'light app bar text');
  expectColor(light.cardBg, [255, 255, 255], 'light card');
  expectColor(light.inputBg, [251, 252, 254], 'light input');
  expectColor(light.queueBg, [248, 251, 253], 'light queue');
  expectColor(light.libraryBg, [255, 255, 255], 'light library');
  const lightContrast = expectContrast(light, 'light');
  console.log(`PASS theme switch: light/dark computed colors and storage; dark contrast ${darkContrast}; light contrast ${lightContrast}`);

  // 固定偏好优先于系统；系统偏好实时跟随。
  await media([{name: 'prefers-color-scheme', value: 'dark'}]);
  const fixed = await evaluate(`new Promise(resolve=>setTimeout(()=>resolve(document.documentElement.dataset.theme),80))`);
  assert.equal(fixed, 'light', 'explicit light preference ignores system dark');
  const systemDark = await evaluate(`window.__design.clickTheme('跟随系统主题')`);
  assert.equal(systemDark.theme, 'dark');
  assert.equal(systemDark.preference, 'system');
  assert.equal(systemDark.stored, null);
  assert.deepEqual(systemDark.pressed, ['跟随系统主题']);
  assert.match(systemDark.systemTitle, /当前深色/);
  await media([{name: 'prefers-color-scheme', value: 'light'}]);
  await waitFor(`document.documentElement.dataset.theme==='light'`, 'system light change', 3000);
  const systemLight = await evaluate('window.__design.themeState()');
  assert.equal(systemLight.theme, 'light');
  assert.equal(systemLight.storageLength, 0);
  assert.match(systemLight.systemTitle, /当前浅色/);
  console.log('PASS system theme: explicit preference overrides OS; system option follows live OS changes without storage');

  // 真实键盘事件：方向键切换导航并保持可见焦点。
  await evaluate(`window.__design.focusNav(0)`);
  await key('ArrowRight', 'ArrowRight', 39);
  await settle(40);
  let nav = await evaluate('window.__design.state()');
  assert.equal(nav.activeLabel, '媒体库');
  assert.equal(nav.activeElement, '媒体库');
  assert.equal(nav.activeIsCurrent, 'page');
  assert.equal(nav.viewPanel, 'library');
  assert.equal(nav.focusVisible, true);
  assert.equal(nav.focusOutline.style, 'solid');
  assert.equal(nav.focusOutline.width, '3px');
  assert.equal(nav.libraryOpen, true);
  await evaluate(`window.__design.keyNav('End')`);
  await settle(40);
  nav = await evaluate('window.__design.state()');
  assert.equal(nav.activeLabel, '历史与订阅');
  assert.equal(nav.activeElement, '历史与订阅');
  assert.equal(nav.viewPanel, 'activity');
  await evaluate(`window.__design.keyNav('Home')`);
  await settle(40);
  nav = await evaluate('window.__design.state()');
  assert.equal(nav.activeLabel, '群组与频道');
  assert.equal(nav.activeElement, '群组与频道');
  assert.equal(nav.viewPanel, 'groups');
  await evaluate(`window.__design.keyNav('ArrowLeft')`);
  await settle(40);
  nav = await evaluate('window.__design.state()');
  assert.equal(nav.activeLabel, '历史与订阅');
  await evaluate(`window.__design.keyNav('ArrowRight')`);
  await settle(40);
  nav = await evaluate('window.__design.state()');
  assert.equal(nav.activeLabel, '群组与频道');
  assert.equal(nav.viewPanel, 'groups');
  console.log('PASS keyboard nav: real ArrowRight and Home/End/wrap keys move focus and aria-current with visible 3px focus ring');

  // 切换视图后组件保持挂载，队列不重读、选择与展开状态不丢失。
  for (const view of ['library', 'queue', 'history', 'groups', 'queue', 'groups', 'history', 'groups']) {
    await evaluate(`window.__design.activate('${view}')`);
    await settle(30);
  }
  const preserved = await evaluate('window.__design.state()');
  assert.equal(preserved.sameQueue, true, 'queue DOM node preserved');
  assert.equal(preserved.sameLibrary, true, 'media library DOM node preserved');
  assert.equal(preserved.sameHistory, true, 'history DOM node preserved');
  assert.equal(preserved.queueListCalls, 1, 'queue not reloaded on view switches');
  assert.equal(preserved.queueRows, 5);
  assert.ok(preserved.mediaCards >= 4);
  assert.equal(preserved.libraryOpen, true);
  assert.equal(preserved.panels.filter(panel => panel.visible).length, 1);
  console.log('PASS navigation state: 4 views keep mounted DOM (queue/history/media), single visible panel, one queue list call');

  // 主题按钮也可用键盘 Enter 激活。
  await evaluate(`document.querySelector('.theme-option[aria-label="深色主题"]').focus()`);
  await send('Input.dispatchKeyEvent', {type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13});
  await send('Input.dispatchKeyEvent', {type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13});
  await settle(40);
  const keyboardTheme = await evaluate('window.__design.themeState()');
  assert.equal(keyboardTheme.theme, 'dark');
  assert.equal(keyboardTheme.stored, 'dark');
  // 恢复跟随系统（同时清空存储），并验证普通动画参数。
  await evaluate(`window.__design.clickTheme('跟随系统主题')`);
  const motionNormal = await evaluate('window.__design.motion()');
  assert.equal(motionNormal.reduced, false);
  assert.equal(motionNormal.panelAnimation, 'view-in');
  assert.match(motionNormal.navTransition, /^0\.12s/);
  assert.match(motionNormal.themeTransition, /^0\.12s/);

  // 减少动态效果：关闭面板入场与控件过渡，媒体网格也无动画。
  await evaluate(`window.__design.activate('library')`);
  await media([{name: 'prefers-reduced-motion', value: 'reduce'}, {name: 'prefers-color-scheme', value: 'light'}]);
  await settle(40);
  await evaluate(`window.__design.activate('groups')`);
  await evaluate(`window.__design.activate('library')`);
  const motionReduced = await evaluate('window.__design.motion()');
  assert.equal(motionReduced.reduced, true);
  assert.equal(motionReduced.panelAnimation, 'none');
  assert.equal(motionReduced.navTransition, '0s');
  assert.equal(motionReduced.themeTransition, '0s');
  const reducedGrid = await evaluate(`(()=>{const el=document.querySelector('.media-grid'); return el?getComputedStyle(el).animationName:null})()`);
  assert.equal(reducedGrid, 'none');
  await media([{name: 'prefers-color-scheme', value: 'light'}]);
  await settle(40);
  await evaluate(`window.__design.activate('groups')`);
  const motionRestored = await evaluate('window.__design.motion()');
  assert.equal(motionRestored.reduced, false);
  assert.equal(motionRestored.panelAnimation, 'view-in');
  console.log('PASS reduced motion: panel/grid animations and nav/theme transitions disabled, restored afterwards');

  // 分辨率与 125%/150% 缩放矩阵：页面、侧栏、导航、各视图面板无横向溢出或控件裁切。
  const scenarios = [
    {name: '1920x1080 @100%', width: 1920, height: 1080, dsf: 1},
    {name: '1920x1080 @125%', width: 1536, height: 864, dsf: 1.25},
    {name: '1920x1080 @150%', width: 1280, height: 720, dsf: 1.5},
    {name: '1600x900 @125%', width: 1280, height: 720, dsf: 1.25},
    {name: '1366x768 @100%', width: 1366, height: 768, dsf: 1},
    {name: '1366x768 @125%', width: 1093, height: 614, dsf: 1.25},
    {name: '1366x768 @150%', width: 911, height: 512, dsf: 1.5},
    {name: '1440x900 @125%', width: 1152, height: 720, dsf: 1.25},
    {name: '1280x720 @100%', width: 1280, height: 720, dsf: 1},
    {name: '2560x1440 @150%', width: 1707, height: 960, dsf: 1.5},
    {name: 'window 1040x700 @100%', width: 1040, height: 700, dsf: 1},
    {name: 'window 1040x700 @125%', width: 1040, height: 700, dsf: 1.25},
    {name: 'window 1040x700 @150%', width: 1040, height: 700, dsf: 1.5},
    {name: 'workarea 1366@125% 1040x526', width: 1040, height: 526, dsf: 1.25},
    {name: 'workarea 1920@150% 1040x624', width: 1040, height: 624, dsf: 1.5},
    {name: 'min 640x500 @100%', width: 640, height: 500, dsf: 1},
    {name: 'min 640x500 @150%', width: 640, height: 500, dsf: 1.5},
  ];
  const views = ['groups', 'library', 'queue', 'history'];
  const layoutByTheme = {light: [], dark: []};
  for (const [themeLabel, themeKey] of [['浅色主题', 'light'], ['深色主题', 'dark']]) {
    await evaluate(`window.__design.clickTheme('${themeLabel}')`);
    for (const scenario of scenarios) {
      await metrics(scenario.width, scenario.height, scenario.dsf);
      await settle(50);
      for (const view of views) {
        await evaluate(`window.__design.activate('${view}')`);
        await settle(25);
        const report = await evaluate('window.__design.checkLayout()');
        assert.ok(Math.abs(report.viewport.dpr - scenario.dsf) < 0.02, `${scenario.name}: dpr ${report.viewport.dpr} != ${scenario.dsf}`);
        assert.equal(report.viewport.width, scenario.width);
        assert.equal(report.viewport.height, scenario.height);
        if (!report.ok) {
          throw Error(`${scenario.name} ${view} (${themeKey}): ${report.issues.join(' | ')}`);
        }
        layoutByTheme[themeKey].push({scenario, view});
      }
    }
  }
  for (const scenario of scenarios) {
    const count = layoutByTheme.light.filter(item => item.scenario === scenario).length + layoutByTheme.dark.filter(item => item.scenario === scenario).length;
    assert.equal(count, 8, `expected 8 checks for ${scenario.name}`);
    console.log(`PASS layout ${scenario.name}: viewport ${scenario.width}x${scenario.height} dpr ${scenario.dsf}; 4 views x 2 themes, no page overflow, control clipping or overlap`);
  }
  assert.equal(layoutByTheme.light.length, scenarios.length * views.length);
  assert.equal(layoutByTheme.dark.length, scenarios.length * views.length);
  // 恢复默认主题与窗口尺寸，供登录页检查。
  await evaluate(`window.__design.clickTheme('跟随系统主题')`);
  await media([{name: 'prefers-color-scheme', value: 'light'}]);
  await metrics(1040, 700, 1);

  // ---------- 登录页：真实 Login 结构 + 主题切换 + 窄窗口 ----------
  const loginInfo = await evaluate('window.__design.showLogin()');
  assert.match(loginInfo.status, /Rust 已连接 · 0\.1\.0/);
  assert.equal(loginInfo.nav, false);
  assert.equal(loginInfo.heading, '连接 Telegram');
  assert.ok(loginInfo.fields.includes('api') && loginInfo.fields.includes('hash'));
  assert.ok(loginInfo.buttons.includes('扫码登录') && loginInfo.buttons.includes('手机号登录'));
  await evaluate(`window.__design.clickTheme('浅色主题')`);
  await metrics(1040, 700, 1);
  await settle(40);
  let loginLayout = await evaluate('window.__design.checkLayout()');
  assert.equal(loginLayout.ok, true, `login 1040 light: ${loginLayout.issues.join(' | ')}`);
  await metrics(640, 500, 1.5);
  await settle(40);
  loginLayout = await evaluate('window.__design.checkLayout()');
  assert.equal(loginLayout.ok, true, `login 640 light: ${loginLayout.issues.join(' | ')}`);
  const loginDark = await evaluate(`window.__design.clickTheme('深色主题')`);
  assert.equal(loginDark.theme, 'dark');
  assert.equal(loginDark.stored, 'dark');
  expectColor(loginDark.cardBg, [18, 29, 39], 'login dark card');
  expectContrast(loginDark, 'login dark');
  loginLayout = await evaluate('window.__design.checkLayout()');
  assert.equal(loginLayout.ok, true, `login 640 dark: ${loginLayout.issues.join(' | ')}`);
  await metrics(1040, 700, 1.25);
  await settle(40);
  loginLayout = await evaluate('window.__design.checkLayout()');
  assert.equal(loginLayout.ok, true, `login 1040@125% dark: ${loginLayout.issues.join(' | ')}`);
  console.log('PASS login view: Rust status, API/proxy fields, tabs; light 1040/640@150% and dark 640@150%/1040@125% no overflow');
  const wizard = await evaluate(`(async()=>{
    const {desktop}=await import('/src/desktop.ts');
    const {flush,wait}=window.__design;
    const q=s=>document.querySelector(s);
    const click=async label=>{[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===label).click();await flush(3)};
    const fill=(selector,value)=>{
      const input=q(selector);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);
      input.dispatchEvent(new Event('input',{bubbles:true}));
    };
    const submit=()=>q('.login-card form > button');
    const ensure=(ok,what)=>{if(!ok)throw Error(what)};
    ensure(submit().disabled,'untested');
    desktop.testProxy=async()=>{throw Error('demo offline')};
    await click('测试代理连接');ensure(submit().disabled && document.body.innerText.includes('demo offline'),'offline');
    desktop.testProxy=async()=>12;
    await click('测试代理连接');ensure(!submit().disabled,'tested');
    fill('.login-card input:not([name])','127.0.0.1:7777');await flush(2);ensure(submit().disabled,'changed port');
    await click('测试代理连接');await click('手机号登录');
    let receive,finish,tries=0;
    desktop.login=(args,cb)=>new Promise(resolve=>{
      ensure(args.proxy==='127.0.0.1:7777','address mismatch');receive=cb;finish=resolve;cb({event:'code'});
    });
    desktop.answer=async action=>{
      if(!tries++)throw Error('demo retry');
      if(action==='code')receive({event:'password'});
      else if(action==='password'){receive({event:'saved',user:'DEMO-ACCOUNT'});finish()}
    };
    fill('[name=api]','1');fill('[name=hash]','a'.repeat(32));fill('[name=phone]','+10000000000');
    await click('获取验证码');
    for(const expected of ['Telegram 验证码','Telegram 验证码','二步验证密码']){
      ensure(q('[name=answer]')?.closest('label').textContent.includes(expected),'answer step '+expected);
      fill('[name=answer]','demo');await click('确认');
    }
    await wait(()=>q('.groups aside'),'workspace');
    desktop.folder=async()=>({free:50e9,path:'demo-low'});
    await click('选择媒体目录');ensure(q('.groups aside [role=alert]')?.textContent.includes('50 GB'),'reserve warning');
    desktop.folder=async()=>({free:75e9,path:'demo-ok'});
    await click('更换媒体目录');ensure(q('.groups aside').textContent.includes('25.0 GB'),'headroom');
    ensure(q('.account-network').textContent.includes('尚未联网核验'),'initial network state');
    await click('读取群组');
    ensure(q('.account-card')?.textContent.includes('@sample') && q('.account-card .mark')?.textContent==='样','profile fallback');
    ensure(q('.account-network').textContent.includes('上次代理连接成功'),'verified snapshot');
    fill('.groups aside input','127.0.0.1:7778');await flush(2);
    ensure(q('.account-network').textContent.includes('重新核验'),'changed endpoint');
    const avatar=document.createElement('canvas').toDataURL();
    desktop.groups=async()=>({groups:[],me:{title:'样例',username:null,avatar}});
    await click('刷新群组');
    await wait(()=>q('.account-card img')?.naturalWidth>0,'profile avatar');
    desktop.groups=async()=>{throw Error('demo offline')};
    await click('刷新群组');
    ensure(!q('.account-card') && q('.account-network').textContent.includes('核验失败'),'clear stale profile');
    await window.__design.activate('queue');
    await wait(()=>q('[name=daily]'),'quota form');
    q('[name=daily]').closest('details').open=true;
    const readQuota=desktop.quota;
    let saved;
    desktop.quota=async data=>{if(data)saved=data;return readQuota()};
    desktop.quotaFile=async exporting=>exporting?true:[12500000000,300000000000,1380,60];
    await click('备份已保存额度');
    await click('载入额度预览');
    ensure(!saved && q('[name=daily]').value==='12.5' && q('[name=start]').value==='23:00','preview only');
    await click('保存额度');
    ensure(JSON.stringify(saved)==='[12500000000,300000000000,1380,60]','confirmed quota');
    await window.__design.activate('groups');
    let requested;
    desktop.logout=async account=>{requested=account;return false};
    await click('注销本机账号 / 切换账号');
    ensure(requested==='DEMO-ACCOUNT' && !q('.groups aside input').disabled && q('.groups aside').textContent.includes('demo-ok'),'logout cancellation');
    return true;
  })()`);
  assert.equal(wizard,true);
  console.log('PASS simulated first run: proxy failure, address invalidation, code retry, 2FA, saved account, 50 GB boundary and 25 GB headroom');

  // ---------- 主题持久化：新文档仅加载 theme.ts ----------
  await navigate(base + 'design-blank');
  const persisted = await evaluate(`(async()=>{const theme=await import('/src/theme.ts'); const resolved=theme.initTheme(); return {theme:document.documentElement.dataset.theme,preference:document.documentElement.dataset.themePreference,resolved,stored:localStorage.getItem('tgd.theme'),scheme:document.documentElement.style.colorScheme}})()`);
  assert.equal(persisted.theme, 'dark');
  assert.equal(persisted.preference, 'dark');
  assert.equal(persisted.resolved, 'dark');
  assert.equal(persisted.stored, 'dark');
  assert.equal(persisted.scheme, 'dark');
  await evaluate(`localStorage.removeItem('tgd.theme')`);
  console.log('PASS theme persistence: fresh document restores stored dark preference and color-scheme');

  // ---------- 浏览器入口（真实 main.tsx → WebApp 配对页） ----------
  await media([{name: 'prefers-color-scheme', value: 'light'}]);
  await metrics(360, 740, 1, true);
  await navigate(base);
  await waitFor(`document.querySelector('input[name=code]') && document.querySelector('.web-pair')`, 'web pairing view');
  await settle(60);
  const webInitial = await evaluate(`(()=>{
    const W=innerWidth; const issues=[];
    if(document.documentElement.scrollWidth>W+1) issues.push('document scrollWidth '+(document.documentElement.scrollWidth)+'>'+W);
    if(document.body.scrollWidth>W+1) issues.push('body scrollWidth');
    const hdr=document.querySelector('.web-app header');
    const kids=[...hdr.children].filter(el=>{const r=el.getBoundingClientRect();return r.width>0&&r.height>0});
    for(const el of kids){const r=el.getBoundingClientRect(); if(r.left<-1||r.right>W+1) issues.push('header child outside '+el.className+' '+r.left+'..'+r.right);}
    for(let i=0;i<kids.length;i++)for(let j=i+1;j<kids.length;j++){const a=kids[i].getBoundingClientRect(),b=kids[j].getBoundingClientRect(); if(Math.min(a.right,b.right)-Math.max(a.left,b.left)>1.5&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1.5) issues.push('header overlap '+i+'/'+j);}
    for(const s of ['.web-card','.web-pair aside','.web-pair article','.web-pair form','.web-pair input','.web-pair button']){const el=document.querySelector(s); if(!el) continue; const r=el.getBoundingClientRect(); if(r.left<-1||r.right>W+1) issues.push(s+' outside '+r.left+'..'+r.right); if(el.scrollWidth>el.clientWidth+1) issues.push(s+' overflow '+el.scrollWidth+'>'+el.clientWidth);}
    return {issues, storage:localStorage.length, session:sessionStorage.length, theme:document.documentElement.dataset.theme, preference:document.documentElement.dataset.themePreference, bodyBg:getComputedStyle(document.body).backgroundColor, cardBg:getComputedStyle(document.querySelector('.web-card')).backgroundColor, hero:getComputedStyle(document.querySelector('.web-pair aside')).backgroundImage, themeOptions:document.querySelectorAll('.theme-option').length, themeLabels:getComputedStyle(document.querySelector('.theme-label')).display, ariaLabels:[...document.querySelectorAll('.theme-option')].map(b=>b.getAttribute('aria-label')), nativeBridge:!!window.__TAURI_INTERNALS__};
  })()`);
  assert.deepEqual(webInitial.issues, [], `web 360 initial: ${webInitial.issues.join(' | ')}`);
  assert.equal(webInitial.storage, 0, 'WebApp load must not create storage');
  assert.equal(webInitial.session, 0);
  assert.equal(webInitial.theme, 'light');
  assert.equal(webInitial.preference, 'system');
  assert.equal(webInitial.themeOptions, 3);
  assert.equal(webInitial.themeLabels, 'none');
  assert.deepEqual(webInitial.ariaLabels, ['浅色主题', '深色主题', '跟随系统主题']);
  assert.equal(webInitial.nativeBridge, false);
  expectColor(webInitial.bodyBg, [243, 246, 250], 'web light body');
  expectColor(webInitial.cardBg, [255, 255, 255], 'web light card');
  const webDark = await evaluate(`(()=>{document.querySelector('.theme-option[aria-label="深色主题"]').click(); return new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>{
    const W=innerWidth; const issues=[];
    if(document.documentElement.scrollWidth>W+1) issues.push('document scrollWidth');
    const hdr=document.querySelector('.web-app header'); const kids=[...hdr.children].filter(el=>{const r=el.getBoundingClientRect();return r.width>0&&r.height>0});
    for(const el of kids){const r=el.getBoundingClientRect(); if(r.left<-1||r.right>W+1) issues.push('header child outside '+el.className);}
    for(let i=0;i<kids.length;i++)for(let j=i+1;j<kids.length;j++){const a=kids[i].getBoundingClientRect(),b=kids[j].getBoundingClientRect(); if(Math.min(a.right,b.right)-Math.max(a.left,b.left)>1.5&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1.5) issues.push('header overlap');}
    const el=document.querySelector('.web-card'); const r=el.getBoundingClientRect(); if(r.left<-1||r.right>W+1||el.scrollWidth>el.clientWidth+1) issues.push('web-card overflow');
    resolve({issues, theme:document.documentElement.dataset.theme, stored:localStorage.getItem('tgd.theme'), storage:localStorage.length, bodyBg:getComputedStyle(document.body).backgroundColor, cardBg:getComputedStyle(document.querySelector('.web-card')).backgroundColor, hero:getComputedStyle(document.querySelector('.web-pair aside')).backgroundImage});
  })))})()`);
  assert.deepEqual(webDark.issues, [], `web 360 dark: ${webDark.issues.join(' | ')}`);
  assert.equal(webDark.theme, 'dark');
  assert.equal(webDark.stored, 'dark');
  assert.equal(webDark.storage, 1);
  expectColor(webDark.bodyBg, [11, 19, 27], 'web dark body');
  expectColor(webDark.cardBg, [18, 29, 39], 'web dark card');
  assert.notEqual(webDark.hero, webInitial.hero, 'web hero gradient changes with theme');
  await evaluate(`document.querySelector('.theme-option[aria-label="跟随系统主题"]').click()`);
  await settle(30);
  const webReset = await evaluate(`({storage:localStorage.length, theme:document.documentElement.dataset.theme})`);
  assert.equal(webReset.storage, 0);
  assert.equal(webReset.theme, 'light');
  console.log('PASS web entry 360x740: pairing view, no native bridge, zero storage on load, compact theme switch, dark switch without overflow');

  assert.deepEqual(exceptions, [], `page runtime exceptions: ${exceptions.join(' | ')}`);
  console.log('PASS Chrome runtime exceptions: none');
  }
} finally {
  clearTimeout(deadline);
  if (ws?.readyState === 1) {
    try { ws.send(JSON.stringify({id: 999999, method: 'Browser.close'})); } catch {}
  } else browser.kill();
  if (browser.exitCode === null) await Promise.race([once(browser, 'exit'), new Promise(resolve => setTimeout(resolve, 3000))]);
  if (browser.exitCode === null) browser.kill();
  ws?.close();
  await server.close();
  rmSync(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
}
