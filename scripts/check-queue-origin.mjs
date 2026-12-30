// Isolated browser verification for T4a S4 / T5d manual save-copy UI.
// Run at repo root: PI_SCRATCH_DIR=<temp> node scripts/check-queue-origin.mjs
// Uses only synthetic rows, a temporary Chromium profile and loopback Vite dev server.
import {createServer as viteServer,version} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createHash} from 'node:crypto';

const pending=new Map();
let work,browser,exited,vite,http,ws,id=0,errors=[],asserts=[],shots=[];
let passed=0;
const env0=[process.platform,process.arch,process.version,'Vite',version].join(' ');
const UI_DIR='v1.1/process/T4a/ui';
const TEST_DIR=UI_DIR+'/tests';
const SOURCES=[
  'src/QueueCards.tsx','src/QueueSourceFilter.tsx','src/QueueOrigin.css','src/SaveCopyOption.tsx','src/SaveCopyOption.css','src/LinkPreview.tsx',
  'scripts/queue-origin-fixture.mjs','scripts/check-queue-origin.mjs',
];
const pad=(value,width=2)=>String(value).padStart(width,'0');
function localIso(date=new Date()){
  const offset=-date.getTimezoneOffset(),sign=offset>=0?'+':'-',abs=Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth()+1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(abs/60))}:${pad(abs%60)}`;
}
function stampOf(date=new Date()){
  const offset=-date.getTimezoneOffset(),sign=offset>=0?'+':'-',abs=Math.abs(offset);
  return `${date.getFullYear()}${pad(date.getMonth()+1)}${pad(date.getDate())}T${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}${pad(date.getMilliseconds(),3)}${sign}${pad(Math.floor(abs/60))}${pad(abs%60)}`;
}
const escapeHtml=value=>String(value).replace(/[&<>"]/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[char]));
function send(method,params={}) {
  return new Promise((resolve,reject)=>{
    const key=++id;
    const timer=setTimeout(()=>{pending.delete(key);reject(Error('timeout:'+method));},45000);
    pending.set(key,message=>{clearTimeout(timer);if(message.error)reject(Error(method));else resolve(message.result);});
    ws.send(JSON.stringify({id:key,method,params}));
  });
}
const startedAt=new Date();
const stamp=stampOf(startedAt);
mkdirSync(TEST_DIR,{recursive:true});
try {
  const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
  if(!exe||!process.env.PI_SCRATCH_DIR)throw Error('Local Chromium and PI_SCRATCH_DIR required');
  work=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'queue-origin-'));
  const profile=join(work,'profile');
  vite=await viteServer({configFile:false,envFile:false,cacheDir:join(work,'cache'),
    server:{middlewareMode:true,hmr:false,watch:null},logLevel:'silent'});
  http=createServer((req,res)=>{
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src blob:");
    if(req.url==='/') {
      res.setHeader('Content-Type','text/html;charset=utf-8');
      return res.end('<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>合成队列来源与另存 · 隔离测试</title></head><body><div id="root"></div><script type="module" src="/scripts/queue-origin-fixture.mjs"></script></body></html>');
    }
    vite.middlewares(req,res);
  });
  http.listen(0,'127.0.0.1');await once(http,'listening');
  const origin=`http://127.0.0.1:${http.address().port}`;
  browser=spawn(exe,['--headless=new','--disable-background-networking','--disable-sync','--no-first-run',
    '--disable-extensions','--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0','--window-size=1280,1200',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'});
  exited=once(browser,'exit');
  const portFile=join(profile,'DevToolsActivePort');
  for(let i=0;!existsSync(portFile);i++){
    if(i>=200||browser.exitCode!==null)throw Error('Chromium startup');
    await delay(100);
  }
  const port=Number(readFileSync(portFile,'utf8').split('\n')[0]);
  const pages=await(await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(5000)})).json();
  ws=new WebSocket(pages.find(page=>page.type==='page'&&page.url==='about:blank').webSocketDebuggerUrl);
  await once(ws,'open');
  ws.onmessage=({data})=>{
    const message=JSON.parse(data);
    if(message.id){pending.get(message.id)?.(message);pending.delete(message.id);return;}
    if(message.method==='Runtime.exceptionThrown')errors.push('page-exception:'+String(message.params?.exceptionDetails?.exception?.description||'').split('\n')[0]);
    if(message.method==='Fetch.requestPaused') {
      const {requestId,request}=message.params;
      const local=new URL(request.url).origin===origin || request.url.startsWith('data:') || request.url.startsWith('blob:');
      if(!local)errors.push('nonlocal-request');
      void (local?send('Fetch.continueRequest',{requestId}):send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'})).catch(()=>errors.push('request-handling'));
    }
  };
  let product=env0;
  product+=' '+(await send('Browser.getVersion')).product;
  await send('Page.enable');await send('Runtime.enable');
  await send('Fetch.enable',{patterns:[{urlPattern:'http*'}]});
  console.log('FIXTURE',product);
  async function run(expression) {
    const response=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture:true});
    if(response.exceptionDetails) throw Error('page-evaluation: '+String(response.exceptionDetails.exception?.description||response.exceptionDetails.text||expression).split('\n')[0]);
    return response.result.value;
  }
  async function wait(expression) {
    for(let i=0;i<240;i++){if(await run(`!!(${expression})`))return;await delay(50);}
    throw Error('timeout '+expression);
  }
  function record(label,detail='') {
    asserts.push({label,detail:String(detail)});
    console.log('UI_ASSERT',++passed,label,detail?('· '+String(detail).slice(0,220)):'');
  }
  function check(ok,label,detail='') {
    if(!ok)throw Error(label+(detail?' '+detail:''));
    record(label,detail);
  }
  async function key(key,modifiers=0){
    for(const type of ['keyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key,code:key,modifiers,windowsVirtualKeyCode:{Tab:9,Escape:27,ArrowRight:39}[key]});
    await delay(80);
  }
  const size=(width,height)=>send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
  async function shot(name){
    const file=`${stamp}-${name}.png`;
    const png=Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64');
    writeFileSync(join(TEST_DIR,file),png,{flag:'wx'});
    const meta={name:file,path:`tests/${file}`,bytes:png.length,sha256:createHash('sha256').update(png).digest('hex')};
    shots.push(meta);
    console.log('UI_SHOT',meta.path,meta.sha256);
  }
  async function phase(name,label,screenshot){
    const result=await run(`window.t4a.phase(${JSON.stringify(name)})`);
    record(label,result??'');
    if(screenshot)await shot(screenshot);
  }
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
  await size(1280,1200);
  await send('Page.navigate',{url:origin});
  await wait(`window.t4aReady && window.t4a`);
  await phase('queueMixed','混合来源：来源标签、起传/疑似重复、未派发原因、搜索与计数','queue-mixed');

  const lightBg=await run(`getComputedStyle(document.querySelector('.qc-card')).backgroundColor`);
  await run(`document.documentElement.dataset.theme='dark'; true`);
  await delay(100);
  const darkState=await run(`({bg:getComputedStyle(document.querySelector('.qc-card')).backgroundColor,ink:getComputedStyle(document.querySelector('.qc-card')).color,chip:getComputedStyle(document.querySelector('.qc-source-chip')).backgroundColor})`);
  check(darkState.bg!==lightBg,'深色主题来源筛选与卡片沿用语义变量',`light=${lightBg} dark=${darkState.bg}`);
  await shot('queue-mixed-dark');
  await run(`delete document.documentElement.dataset.theme; true`);
  await delay(80);

  check(await run(`window.t4a.focusSearch()`),'聚焦队列搜索框');
  for (const label of ['下载网格视图','下载列表视图']) {
    await key('Tab');
    const focused=await run(`document.activeElement.getAttribute('aria-label')===${JSON.stringify(label)}&&getComputedStyle(document.activeElement).outlineStyle!=='none'`);
    check(focused,`${label}键盘焦点可见`);
  }
  await key('Tab');
  const focusState=await run(`window.t4a.keyboardState()`);
  check(focusState.cls.includes('qc-source-chip')&&focusState.outlineStyle!=='none'&&focusState.outlineWidth==='3px','来源筛选键盘焦点可见',JSON.stringify(focusState));

  await phase('queueCombined','状态 + 来源 + 搜索组合筛选与空态说明','queue-combined');
  await phase('queueEmpty','来源与状态组合无结果时说明两个条件并可重置','queue-empty-filter');
  await phase('queueBatch','批操作与菜单严格限定当前筛选内所选任务','queue-batch-scope');

  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  await delay(80);
  const reduced=await run(`window.t4a.reducedMotionState()`);
  check(reduced.reduce&&/^[0,\s.]+s$/.test(reduced.chipTransition)&&reduced.cardAnimation==='none','减弱动态关闭来源筛选过渡和卡片入场',JSON.stringify(reduced));
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});

  await size(360,1000);
  await phase('queueNarrow','360px 窄屏来源筛选与卡片无横向溢出','queue-narrow');
  await size(1180,860);

  await phase('manualDefault','手动另存默认关：enqueue_group 的 saveCopy 为 false/缺省');
  await phase('manualCopyStart','勾选另存一份显示单次状态','manual-save-copy');
  await phase('manualCopySubmit','另存一份提交中锁定、saveCopy=true、成功复位并提示','manual-save-copy-reset');
  await phase('manualFailure','失败保留勾选、不显示复位提示并显示错误','manual-save-copy-error');
  await phase('manualRetry','失败重试成功携带 saveCopy 并复位');
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  await delay(80);
  const reducedOption=await run(`window.t4a.reducedMotionState()`);
  check(reducedOption.optionTransition==='0s','减弱动态关闭另存选项过渡',JSON.stringify(reducedOption));
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'no-preference'}]});
  await phase('manualReset','工作区切换与重开/重挂载复位另存选项');
  await phase('previewDefault','链接预览下载默认 saveCopy 为 false/缺省');
  await phase('previewCopy','链接预览 download_preview 带 saveCopy=true 且成功后复位','manual-preview-copy-reset');
  await phase('transferPolicy','仅真实 Tauri 标记同步 transfer_policy，夹具/浏览器不发送');

  if(errors.length)throw Error('browser errors: '+errors.join('; '));
  const endedAt=new Date();
  const sourceHashes=SOURCES.map(file=>{
    const digest=createHash('sha256').update(readFileSync(file)).digest('hex');
    return {file,digest};
  });
  const elapsed=((endedAt-startedAt)/1000).toFixed(3);
  const md=`# T4a S4 / T5d · 队列来源筛选与手动另存 UI · 通过
- 起止：${localIso(startedAt)} → ${localIso(endedAt)}；${elapsed}s，退出 0。Windows 本地隔离，合成夹具通过 \`scripts/check-queue-origin.mjs\` 运行。
- 环境：${product}
- 被测文件（相对路径 + 内容 SHA-256）：
${sourceHashes.map(item=>`  - \`${item.file}\`: ${item.digest}`).join('\n')}
- 输入及清理：合成队列行与合成 IPC；回环 Vite 开发页；临时 Chromium profile 位于 \`$PI_SCRATCH_DIR\` 下并在结束时删除；无真实账号、密钥、磁盘写入、公网请求、构建产物或总表修改。
- 复跑：项目根目录 \`PI_SCRATCH_DIR=<临时目录> node scripts/check-queue-origin.mjs\`。预期：全部断言通过并输出本记录与截图。
- 范围：仅验证前端组件在合成 IPC 下的来源展示、组合筛选、批操作限定、另存单次选项复位、键盘焦点、减弱动态与真实 Tauri 标记下的 \`transfer_policy\` 发送条件；不证明 Rust 授权/领取、真实另存文件独立或应用重启，不签收 T4a/T5d。
- 断言轨迹（${asserts.length} 条）：
${asserts.map((item,index)=>`  ${pad(index+1)}. ${item.label}${item.detail?` — ${item.detail}`:''}`).join('\n')}
- 截图（\`tests/\` 下，SHA-256 与字节数）：
${shots.map(item=>`  - \`${item.path}\` — ${item.bytes} 字节 — ${item.sha256}`).join('\n') || '  - 无'}
- 判定：通过；仅隔离 UI 合成验证，未签收。
`;
  const evidenceFile=join(TEST_DIR,`${stamp}-queue-origin.md`);
  writeFileSync(evidenceFile,md,{flag:'wx'});
  const gallery=`<!doctype html><html lang="zh"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'unsafe-inline'"><title>T4a S4 / T5d · 合成界面截图</title><style>body{font:15px/1.6 system-ui;margin:24px;color:#0f172a;max-width:1360px}h1{font-size:20px}li{margin:4px 0}figure{margin:18px 0}img{display:block;max-width:100%;border:1px solid #d5dde6;border-radius:10px}figcaption{font:12px/1.5 ui-monospace,monospace;color:#526477;margin-top:4px}</style><h1>T4a S4 / T5d · 队列来源筛选与手动另存 · 合成截图</h1><p>合成数据；由 <code>scripts/check-queue-origin.mjs</code> 更新。时间证据：<code>${escapeHtml(evidenceFile)}</code>，${asserts.length} 条断言。</p><ol>${asserts.map(item=>`<li>${escapeHtml(item.label)}${item.detail?` — ${escapeHtml(item.detail.slice(0,200))}`:''}</li>`).join('')}</ol>${shots.map(item=>`<figure><img alt="${escapeHtml(item.name)}" src="${escapeHtml(item.path)}"><figcaption>${escapeHtml(item.path)} · ${item.bytes} 字节 · ${item.sha256.slice(0,16)}…</figcaption></figure>`).join('')}</html>`;
  writeFileSync(join(UI_DIR,'preview.html'),gallery);
  console.log('UI_EVIDENCE',evidenceFile,'assertions',asserts.length,'screenshots',shots.length);
} catch(error) {
  process.exitCode=1;
  console.log('FIXTURE failure',error.message,'passed',passed,'errors',JSON.stringify(errors));
  if(ws?.readyState===WebSocket.OPEN){
    try{console.log('FIXTURE IPC',await send('Runtime.evaluate',{expression:'JSON.stringify(window.probe?.errors||[])'}).then(v=>v.result.value));}catch{}
  }
} finally {
  if(ws?.readyState===WebSocket.OPEN){ws.send(JSON.stringify({id:++id,method:'Browser.close'}));ws.close();}
  if(browser?.pid&&browser.exitCode===null){
    const fallback=setTimeout(()=>browser.kill(),3000);await exited;clearTimeout(fallback);
  }
  if(http?.listening){http.closeAllConnections();await new Promise(resolve=>http.close(resolve));}
  await vite?.close();
  if(work)rmSync(work,{recursive:true,force:true,maxRetries:10,retryDelay:150});
}
