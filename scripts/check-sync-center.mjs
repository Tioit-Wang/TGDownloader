// Isolated Chromium check for SyncCenter (T3e sync center + T3g unified activity).
// Run from the repository root with PI_SCRATCH_DIR set:
//   node scripts/check-sync-center.mjs [--suite t3e|t3g|all]
// Uses an in-memory Vite build, loopback-only local server, isolated browser
// profile, synthetic IPC and synthetic screenshots. No user config or network.
import {build,version} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createHash} from 'node:crypto';

const args=process.argv.slice(2);
let suiteArg='all';
for(let i=0;i<args.length;i++){
  if(args[i]==='--suite'&&args[i+1]){suiteArg=args[++i]}
  else if(args[i].startsWith('--suite=')){suiteArg=args[i].split('=')[1]}
}
const suites=suiteArg==='all'?['t3e','t3g']:[suiteArg];
if(!suites.every(suite=>suite==='t3e'||suite==='t3g'))throw Error('suite must be t3e, t3g or all');

const exe=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium','/usr/bin/google-chrome'].find(path=>path&&existsSync(path));
if(!exe)throw Error('Chromium not found');
const scratch=process.env.PI_SCRATCH_DIR||tmpdir();
const dirE='v1.1/process/T3e/ui';
const dirG='v1.1/process/T3g/ui';
mkdirSync(`${dirE}/tests`,{recursive:true});
mkdirSync(`${dirG}/tests`,{recursive:true});

const bundle=await build({
  configFile:false,
  envFile:false,
  publicDir:false,
  logLevel:'error',
  build:{write:false,rolldownOptions:{input:'scripts/sync-center-fixture.mjs'}},
  plugins:[{
    name:'isolate-tauri',
    enforce:'pre',
    resolveId(id){return id==='@tauri-apps/api/core'?'\0tauri-core':null},
    load(id){return id==='\0tauri-core'?'export const invoke=(cmd,args)=>window.fixture.invoke(cmd,args); export const isTauri=()=>false;':null},
  }],
});
const js=bundle.output.find(file=>file.type==='chunk'&&file.isEntry).code;
const css=bundle.output.filter(file=>file.type==='asset'&&file.fileName.endsWith('.css')).map(file=>String(file.source)).join('\n');

function shellHtml(){
  const rows=[
    ['甲','合成群组·甲','only local · preview'],
    ['乙','合成群组·乙','行业观察 · 12 项'],
    ['丙','合成群组·丙','资料归档 · 8 项'],
    ['丁','合成群组·丁','摄影参考 · 21 项'],
    ['戊','合成群组·戊','课程记录 · 6 项'],
    ['己','合成群组·己','剪辑素材 · 15 项'],
    ['庚','合成群组·庚','字幕样例 · 4 项'],
    ['辛','合成群组·辛','设计灵感 · 9 项'],
    ['壬','合成群组·壬','音频片段 · 3 项'],
    ['癸','合成群组·癸','归档备份 · 18 项'],
    ['子','合成群组·子','文档摘录 · 7 项'],
    ['丑','合成群组·丑','参考资料 · 11 项'],
    ['寅','合成群组·寅','测试样本 · 5 项'],
    ['卯','合成群组·卯','占位群组 · 2 项'],
    ['辰','合成群组·辰','额外列表 · 1 项'],
    ['巳','合成群组·巳','滚动校验 · 4 项'],
  ].map(([letter,name,sub],index)=>`<div class="group-entry${index===4?' group-row-focus':''}"${index===4?' data-fake-active="true"':''}><span class="group-av">${letter}</span><b>${name}</b><small>${sub}</small></div>`).join('');
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SyncCenter 合成隔离</title><style>${css}</style><style>
  .fixture-hero{padding:6px 0 14px;border-bottom:1px solid var(--line);margin-bottom:16px}
  .fixture-hero h1{margin:0;font-size:20px;font-weight:750;letter-spacing:-.01em}
  .fixture-hero p{margin:4px 0 0;font-size:12px;color:var(--ink-muted)}
  .fixture-card{border:1px solid var(--line);border-radius:16px;background:var(--surface);padding:16px;max-width:420px;margin:0 0 14px}
  .fixture-card h2{margin:0 0 6px;font-size:15px}
  .fixture-card p{margin:0;font-size:12px;color:var(--ink-muted);line-height:1.6}
  .fixture-chip{display:inline-flex;align-items:center;gap:6px;margin:8px 6px 0 0;padding:4px 10px;border-radius:999px;background:var(--accent-soft);color:var(--accent-ink);font-size:11px;font-weight:650}
  .group-row-focus{background:var(--surface-hover)}
  @media(max-width:600px){.fixture-card{max-width:none}}
  </style></head><body><div class="desk">
  <nav class="desk-rail" aria-label="合成导航"><span class="tg-logo">TG</span><span class="nav-item" aria-current="page">群组</span><span class="nav-item">队列</span><span class="nav-item">媒体</span><span class="nav-item">设置</span></nav>
  <section class="group-column" aria-label="合成群组栏">
    <div class="column-top"><div class="track-query"><input type="search" aria-label="搜索本地资源" placeholder="搜索本地资源" value=""><button type="button" aria-label="添加群组">＋</button></div><div class="track-heading"><h2>已跟踪群组 <small>16</small></h2></div></div>
    <div class="group-list">${rows}</div>
    <div id="sync-slot"></div>
    <div class="column-foot"><button type="button" class="plain">合成账号 · 演示</button></div>
  </section>
  <main class="desk-pane" aria-label="合成工作台">
    <div class="work-header"><div><h1>合成工作台</h1><p>隔离合成画面 · 不读取账号、目录或网络</p></div></div>
    <div class="fixture-hero"><h1>同步中心 · 离线合成装配</h1><p>群组栏底部常驻入口与统一后台活动面板；全部数值为合成夹具。</p></div>
    <div class="fixture-card"><h2>当前群组</h2><p>此区域只用于核对展开面板不会改变列表滚动与当前群，不参与真实浏览或下载。</p><span class="fixture-chip">合成预览</span><span class="fixture-chip">无网络</span></div>
    <div class="fixture-card"><h2>本次隔离检查</h2><p>真实组件、真实 CSS、真实键盘事件与布局；IPC 全部由页面内夹具返回，截图保存在离线测试目录。</p></div>
  </main>
  </div><script type="module" src="/fixture.js"></script></body></html>`;
}

const server=createServer((req,res)=>{
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'none'");
  if(req.url==='/fixture.js'){
    res.setHeader('Content-Type','text/javascript; charset=utf-8');
    res.end(js);
    return;
  }
  if(req.url!=='/'&&req.url!=='/index.html'){res.writeHead(404).end();return}
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.end(shellHtml());
});
const profile=mkdtempSync(join(scratch,'sync-center-'));
let browser,ws,id=0,errors=0,externalRequests=0;
const pending=new Map();
function send(method,params={}){
  return new Promise((resolve,reject)=>{
    const seq=++id;
    const timer=setTimeout(()=>reject(Error('timeout-'+method)),20000);
    pending.set(seq,message=>{
      clearTimeout(timer);
      pending.delete(seq);
      if(message.error)reject(Error(method));
      else resolve(message.result);
    });
    ws.send(JSON.stringify({id:seq,method,params}));
  });
}
async function evaluate(expression,awaitPromise=false,userGesture=false){
  const result=await send('Runtime.evaluate',{expression,awaitPromise,returnByValue:true,userGesture});
  if(result.exceptionDetails){
    const text=result.exceptionDetails.exception&&result.exceptionDetails.exception.description||result.exceptionDetails.text||'evaluation';
    throw Error(String(text).split('\n')[0]);
  }
  return result.result.value;
}
const key=new Date().toISOString().replace(/[:.]/g,'');
const shots={t3e:[],t3g:[]};
async function screenshot(suite,name){
  const dir=suite==='t3e'?dirE:dirG;
  const relative=`tests/${key}-${name}.png`;
  const png=Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64');
  writeFileSync(`${dir}/${relative}`,png,{flag:'wx'});
  shots[suite].push(relative);
  console.log(`FIXTURE shot ${suite}/tests/${key}-${name}.png ${createHash('sha256').update(png).digest('hex').slice(0,12)}`);
}
async function test(phase){
  try{
    const lines=await evaluate(`window.test(${JSON.stringify(phase)})`,true,true);
    for(const line of lines||[])console.log(`UI_ASSERT ${line}`);
    return lines||[];
  }catch(error){
    const message=String(error&&error.message||error).replace(/[A-Za-z]:[\\/][^\s]*/g,'[path]').replace(/https?:\/\/[^\s]*/g,'[url]');
    console.log(`UI_ASSERT FAIL ${message}`);
    throw Error(message);
  }
}
async function scrollBody(selector){
  if(selector){
    await evaluate(`(()=>{const p=document.querySelector('.sync-center .sc-panel');const b=p&&p.querySelector('.sc-body');const t=p&&p.querySelector(${JSON.stringify(selector)});if(b&&t){b.scrollTop+=t.getBoundingClientRect().top-b.getBoundingClientRect().top-6}})()`);
  }else{
    await evaluate("(()=>{const b=document.querySelector('.sync-center .sc-body');if(b)b.scrollTop=0})()");
  }
  await delay(70);
}
async function press(name){
  const map={
    Enter:{key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'},
    Tab:{key:'Tab',code:'Tab',windowsVirtualKeyCode:9},
    Escape:{key:'Escape',code:'Escape',windowsVirtualKeyCode:27},
  };
  const spec=map[name];
  const base={key:spec.key,code:spec.code,windowsVirtualKeyCode:spec.windowsVirtualKeyCode,nativeVirtualKeyCode:spec.windowsVirtualKeyCode};
  if(spec.text)await send('Input.dispatchKeyEvent',{type:'keyDown',...base,text:spec.text});
  else await send('Input.dispatchKeyEvent',{type:'rawKeyDown',...base});
  await send('Input.dispatchKeyEvent',{type:'keyUp',...base});
  await delay(80);
}
function writePreview(dir,suite){
  const list=shots[suite];
  if(!list.length)return;
  const title=suite==='t3e'?'T3e · 同步中心离线合成截图':'T3g · 统一后台活动离线合成截图';
  const figures=list.map(path=>`<figure><img alt="${path}" src="${path}"><figcaption>${path}</figcaption></figure>`).join('\n');
  writeFileSync(`${dir}/preview.html`,`<!doctype html><html lang="zh"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self'; style-src 'unsafe-inline'"><title>${title}</title><style>body{margin:0;padding:24px;background:#f3f6fa;color:#172e47;font:14px/1.6 "Segoe UI","Microsoft YaHei UI",sans-serif}h1{font-size:20px;margin:0 0 6px}p{color:#51677a;font-size:12px;margin:0 0 18px}figure{margin:0 0 20px;background:#fff;border:1px solid #dfe7ef;border-radius:14px;padding:10px;box-shadow:0 8px 24px rgba(15,23,42,.05)}img{display:block;width:100%;height:auto;border-radius:10px}figcaption{color:#5f7387;font-size:11px;margin-top:6px;font-family:Consolas,monospace}</style><h1>${title}</h1><p>仅本地合成数据与模拟 IPC；不含账号、真实群组、网络或私人画面。可离线打开。</p>${figures}</html>`,'utf8');
}
try{
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)});
  const origin=`http://127.0.0.1:${server.address().port}`;
  browser=spawn(exe,['--headless=new','--disable-background-networking','--disable-sync','--disable-component-update','--disable-extensions','--no-first-run','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'});
  const portFile=join(profile,'DevToolsActivePort');
  for(let i=0;!existsSync(portFile);i++){if(i>=200)throw Error('Chromium startup');await delay(100)}
  const port=Number(readFileSync(portFile,'utf8').split('\n')[0]);
  const pages=await(await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(5000)})).json();
  ws=new WebSocket(pages.find(page=>page.type==='page'&&page.url==='about:blank').webSocketDebuggerUrl);
  await once(ws,'open');
  ws.onmessage=({data})=>{
    const message=JSON.parse(data);
    if(message.id){pending.get(message.id)?.(message);return}
    if(message.method==='Runtime.exceptionThrown')errors++;
    if(message.method==='Network.requestWillBeSent'){
      try{if(new URL(message.params.request.url).origin!==origin&&!message.params.request.url.startsWith('data:'))externalRequests++}catch{externalRequests++}
    }
  };
  console.log(`FIXTURE node ${process.version} vite ${version} ${(await send('Browser.getVersion')).product}`);
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  const loaded=await send('Page.navigate',{url:origin});
  for(let i=0;!await evaluate('!!window.fixture&&!!window.setupSuite');i++){
    if(i>=250)throw Error('page load');
    await delay(50);
  }
  if(loaded.errorText)throw Error('navigation');

  for(const suite of suites){
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    await send('Emulation.setEmulatedMedia',{features:[]});
    await evaluate(`document.documentElement.removeAttribute('data-theme')`);
    await evaluate(`window.setupSuite(${JSON.stringify(suite)})`,true);
    if(suite==='t3e'){
      await test('t3e-loading');
      await screenshot('t3e','t3e-collapsed');
      await test('t3e-expanded');
      await scrollBody(null);
      await screenshot('t3e','t3e-expanded');
      await scrollBody('.sc-groups');
      await screenshot('t3e','t3e-groups');
      await test('t3e-calibrate');
      await scrollBody('.sc-groups');
      await screenshot('t3e','t3e-calibrated');
      await test('t3e-controls');
      await scrollBody('.sc-groups');
      await screenshot('t3e','t3e-controls');
      await test('t3e-failure');
      await test('t3e-paused');
      await scrollBody(null);
      await screenshot('t3e','t3e-allpaused');
      await scrollBody('.sc-groups');
      await screenshot('t3e','t3e-paused-groups');
      await test('t3e-resumed');
      await scrollBody(null);
      await screenshot('t3e','t3e-resumed');
      await test('t3e-stale');
      await test('t3e-focus');
      await press('Enter');
      await test('t3e-keyboard-open');
      await press('Tab');
      await test('t3e-keyboard-tab');
      await press('Escape');
      await test('t3e-keyboard-closed');
      await test('t3e-outside');
      await send('Emulation.setDeviceMetricsOverride',{width:900,height:820,deviceScaleFactor:1,mobile:false});
      await delay(120);
      await test('t3e-compact');
      await screenshot('t3e','t3e-compact');
      await send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
      await delay(100);
    }else{
      await test('t3g-rates');
      await scrollBody(null);
      await screenshot('t3g','t3g-rates');
      await test('t3g-switch');
      await scrollBody(null);
      await screenshot('t3g','t3g-switch');
      await scrollBody('.sc-activity');
      await screenshot('t3g','t3g-switch-activity');
      await test('t3g-background');
      await scrollBody(null);
      await screenshot('t3g','t3g-background');
      await scrollBody('[data-activity-id="migration"]');
      await screenshot('t3g','t3g-background-activity');
      await test('t3g-background-resume');
      await test('t3g-compound');
      await scrollBody(null);
      await screenshot('t3g','t3g-compound');
      await scrollBody('[data-activity-id="subscription-live"]');
      await screenshot('t3g','t3g-compound-activity');
      await test('t3g-expired');
      await scrollBody(null);
      await screenshot('t3g','t3g-expired');
      await scrollBody('[data-activity-id="subscription-live"]');
      await screenshot('t3g','t3g-expired-activity');
      await scrollBody(null);
      await send('Emulation.setDeviceMetricsOverride',{width:340,height:640,deviceScaleFactor:1,mobile:false});
      await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
      await delay(120);
      await test('t3g-narrow');
      await screenshot('t3g','t3g-narrow');
      await send('Emulation.setEmulatedMedia',{features:[]});
      await send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
      await delay(120);
      await test('t3g-dark');
      await screenshot('t3g','t3g-dark');
      await test('t3g-cleanup');
    }
    if(errors||externalRequests)throw Error(`page errors=${errors} external=${externalRequests}`);
  }

  const artifacts=await evaluate('window.getArtifacts()',true);
  const generatedAt=new Date().toISOString();
  if(suites.includes('t3e')){
    writePreview(dirE,'t3e');
    writeFileSync(`${dirE}/tests/${key}-t3e-evidence.json`,JSON.stringify({...artifacts.t3e,generatedAt,note:'合成隔离证据，非真实账号、网络或调度验收'},null,2),'utf8');
  }
  if(suites.includes('t3g')){
    writePreview(dirG,'t3g');
    writeFileSync(`${dirG}/tests/${key}-t3g-evidence.json`,JSON.stringify({...artifacts.t3g,generatedAt,note:'合成隔离证据，非真实账号、网络或调度验收'},null,2),'utf8');
  }
  console.log(`FIXTURE pass suites=${suites.join(',')} screenshots=${shots.t3e.length+shots.t3g.length} errors=${errors} external=${externalRequests}`);
}catch(error){
  const message=String(error&&error.message||error).replace(/[A-Za-z]:[\\/][^\s]*/g,'[path]').replace(/https?:\/\/[^\s]*/g,'[url]');
  console.log(`FIXTURE failed ${message}`);
  process.exitCode=1;
  try{const trace=await evaluate('window.getTrace()');for(const line of trace.slice(-12))console.log(`UI_ASSERT trace ${line}`)}catch{}
}finally{
  try{if(ws?.readyState===WebSocket.OPEN){ws.send(JSON.stringify({id:++id,method:'Browser.close'}));ws.close()}}catch{}
  if(browser?.pid&&browser.exitCode===null){const fallback=setTimeout(()=>browser.kill(),3000);await once(browser,'exit').catch(()=>{});clearTimeout(fallback)}
  try{server.closeAllConnections()}catch{}
  await new Promise(resolve=>server.close(resolve));
  rmSync(profile,{recursive:true,force:true,maxRetries:10,retryDelay:150});
  if(!process.exitCode)console.log('FIXTURE cleanup complete');
}
