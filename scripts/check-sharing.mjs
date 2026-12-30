// Run from the project root with Node 22, PI_SCRATCH_DIR and an installed Chromium.
import {createServer as viteServer,version} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
const pending=new Map();
let work, browser, exited, vite, http, ws, id=0, errors=[], passed=0;
let env=[process.platform,process.arch,process.version,'Vite',version].join(' ');
function send(method,params={}) {
  return new Promise((resolve,reject)=>{
    const key=++id;
    const timer=setTimeout(()=>{pending.delete(key);reject(Error('timeout:'+method));},35000);
    pending.set(key,m=>{clearTimeout(timer); if(m.error)reject(Error(method));else resolve(m.result);});
    ws.send(JSON.stringify({id:key,method,params}));
  });
}
try {
  const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
  if(!exe||!process.env.PI_SCRATCH_DIR) throw Error('Local Chromium and PI_SCRATCH_DIR required');
  work=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'sharing-'));
  const profile=join(work,'profile');
  vite=await viteServer({configFile:false,envFile:false,cacheDir:join(work,'cache'),
    server:{middlewareMode:true,hmr:false,watch:null},logLevel:'silent'});
  http=createServer((req,res)=>{
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src blob:");
    if(req.url==='/') {
      res.setHeader('Content-Type','text/html;charset=utf-8');
      return res.end('<!doctype html><html lang="zh"><style>*{box-sizing:border-box}body{font:14px system-ui;padding:24px}#root{height:92vh}</style>合成数据 · 模拟桌面 IPC<div id="root"></div><script type="module" src="/scripts/sharing-fixture.mjs"></script></html>');
    }
    vite.middlewares(req,res);
  });
  http.listen(0,'127.0.0.1'); await once(http,'listening');
  const origin=`http://127.0.0.1:${http.address().port}`;
  browser=spawn(exe,['--headless=new','--disable-background-networking','--disable-sync','--no-first-run',
    '--disable-extensions','--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0','--window-size=1440,1200',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'});
  exited=once(browser,'exit');
  const portFile=join(profile,'DevToolsActivePort');
  for(let i=0;!existsSync(portFile);i++) {
    if(i>=200||browser.exitCode!==null) throw Error('Chromium startup');
    await delay(100);
  }
  const port=Number(readFileSync(portFile,'utf8').split('\n')[0]);
  const pages=await (await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(5000)})).json();
  ws=new WebSocket(pages.find(p=>p.type==='page'&&p.url==='about:blank').webSocketDebuggerUrl);
  await once(ws,'open');
  ws.onmessage=({data})=>{
    const {id,method,params,...message}=JSON.parse(data);
    if(id){pending.get(id)?.(message);pending.delete(id);return;}
    if(method==='Runtime.exceptionThrown') errors.push('page-exception');
    if(method==='Fetch.requestPaused') {
      const {requestId,request}=params, local=new URL(request.url).origin===origin;
      if(!local) errors.push('nonlocal-request');
      void (local?send('Fetch.continueRequest',{requestId}):send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'}))
        .catch(()=>errors.push('request-handling'));
    }
  };
  env+=' '+(await send('Browser.getVersion')).product;
  await send('Page.enable'); await send('Runtime.enable');
  await send('Fetch.enable',{patterns:[{urlPattern:'http*'}]});
  console.log('FIXTURE',env);
  async function run(expression) {
    const response=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture:true});
    if(response.exceptionDetails) throw Error('page-evaluation: '+expression.slice(0,90));
    return response.result.value;
  }
  async function wait(expr) {
    for(let i=0;i<100;i++){if(await run(`!!(${expr})`))return;await delay(50);}
    throw Error('timeout '+expr);
  }
  async function check(expr,label) {
    if(!await run(expr))throw Error(label);
    console.log('UI_ASSERT',++passed,label);
  }
  async function key(key,modifiers=0){
    for(const type of ['keyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key,code:key,modifiers,windowsVirtualKeyCode:{Tab:9,Escape:27,ArrowRight:39}[key]});
    await delay(80);
  }
  async function menu(id){
    await run(`q('.media-card[data-id="${id}"]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:260,clientY:180}))`);
    await wait(`q('.media-menu')`);
  }
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
  await send('Emulation.setDeviceMetricsOverride',{width:360,height:760,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:origin});
  await wait(`window.probe && activePolicy()`);
  await key('Tab');
  await check(`document.activeElement===q('select') && getComputedStyle(q('select')).outlineStyle!=='none' && matchMedia('(prefers-reduced-motion:reduce)').matches`,'A1 keyboard focus and reduced motion');
  await check(`activePolicy().includes('继续下载并标记 · 继承全局') && probe.policies[0].write===false`,'A1 initial A mark from global');
  await run(`change(1,'-42')`);
  await wait(`probe.policies.at(-1).peer==='-42' && activePolicy()`);
  await check(`q('.sharing-settings').scrollWidth<=q('.sharing-settings').clientWidth && document.body.scrollWidth<=360`,'A1 long group fits 360px');
  await run(`probe.hold=true;change(2,'mark')`);
  await wait(`probe.release && q('select').disabled`);
  await check(`document.querySelectorAll('select:disabled').length===3`,'A1 writes lock controls');
  await run(`probe.release()`);await wait(`activePolicy().includes('本群设置')`);
  await run(`change(0,'review')`);await wait(`q('select')?.value==='review'`);
  await check(`activePolicy().includes('继续下载并标记 · 本群设置') && probe.policies.filter(r=>r.write).length===2 && !probe.errors.length`,'A1 B explicit mark unchanged after global review');
  await run(`window.probe=null`);await send('Page.reload');await wait(`window.probe && activePolicy()`);
  await check(`activePolicy().includes('进入待确认列表 · 继承全局')`,'A1 reload A inherits review');
  await run(`change(1,'-42')`);await wait(`activePolicy().includes('本群设置')`);
  await check(`activePolicy().includes('继续下载并标记')`,'A1 reload B still mark');
  await run(`change(2,'')`);await wait(`activePolicy().includes('继承全局')`);
  await check(`activePolicy().includes('进入待确认列表') && probe.policies.at(-1).policy===null && probe.policies.at(-1).write && probe.policies.at(-1).peer==='-42'`,'A1 null clears B immediately');
  await run(`probe.fail=true;change(2,'mark')`);await wait(`q('[role=alert]')`);
  await check(`!q('select') && !!button('重新读取')`,'A1 failed write not shown as saved');
  await run(`button('重新读取').click()`);await wait(`activePolicy().includes('进入待确认列表')`);
  await run(`probe.settings('421',true)`);await wait(`document.body.innerText.includes('还没有跟踪群组')`);
  await check(`q('select').value==='mark' && probe.policies.at(-1).peer===null`,'A1 retry plus isolated empty account default');
  await send('Emulation.clearDeviceMetricsOverride');
  await run(`probe.before=probe.policies.length;probe.library()`);await wait(`q('.media-card[data-id="9"]')`);
  await menu(1);
  await check(`!!button('另存一份') && !!button('查找本地重复')`,'A3 single video copy and duplicate coexist');
  await run(`{const b=button('另存一份');b.click();b.click()}`);await wait(`probe.finish && !q('.media-menu')`);
  await menu(9);
  await check(`button('另存一份').disabled && probe.copies.length===1 && document.body.innerText.includes('正在保存独立副本')`,'A3 double submit one IPC, other actions locked for copy');
  await key('Escape');await run(`probe.finish()`);await wait(`button('重试另存')`);
  await run(`probe.prev=probe.pages;button('重试另存').click()`);await wait(`probe.copies.length===2`);
  await run(`probe.finish()`);await wait(`document.body.innerText.includes('已保存独立副本') && probe.pages>probe.prev`);
  await check(`probe.copies.every(c=>c.account==='420' && c.root==='demo' && c.id===1)`,'A3 failed copy retried same workspace task, success refreshed');
  await check(`!q('.media-card[data-id="-1"]') && document.querySelectorAll('.media-card').length===2`,'A3 negative id excluded from library and copy');
  await run(`q('[data-id="1"] .media-pick-input').click()`);await delay(80);
  await run(`q('[data-id="9"] .media-pick-input').click()`);await delay(80);await menu(9);
  await check(`q('.media-menu').innerText.includes('已选 2 项') && !button('另存一份')`,'A3 no bulk copy');await key('Escape');
  await run(`q('[data-id="1"] .media-pick-input').click()`);await delay(80);await menu(9);
  await run(`button('另存一份').click()`);await wait(`probe.copies[2]?.id===9`);
  await run(`probe.library('421','other')`);await delay(180);await run(`probe.finish()`);await delay(120);
  await wait(`q('.media-card[data-id="9"]')`);await menu(9);
  await check(`!button('另存一份') && !document.body.innerText.includes('独立副本')`,'A3 image late response ignored and mismatched root blocked');await key('Escape');
  await run(`probe.library('421')`);await delay(160);await wait(`q('.media-card[data-id="9"]')`);
  await run(`window.isTauri=false`);await menu(9);
  await check(`!button('另存一份') && probe.policies.length===probe.before && probe.copies.length===3 && !probe.errors.length`,'A3 desktop unavailable hides action; no extra commands or preference changes');
  if(errors.length) throw Error(errors.join());
} catch(e) {
  process.exitCode=1;console.log('FIXTURE failure',e.message,'passed',passed,errors);
  if(ws?.readyState===WebSocket.OPEN)console.log('FIXTURE IPC', (await send('Runtime.evaluate',{expression:'window.probe?.errors.join()'})).result.value);
} finally {
  if(ws?.readyState===WebSocket.OPEN){ws.send(JSON.stringify({id:++id,method:'Browser.close'}));ws.close();}
  if(browser?.pid && browser.exitCode===null) {
    const fallback=setTimeout(()=>browser.kill(),3000); await exited; clearTimeout(fallback);
  }
  if(http?.listening){http.closeAllConnections();await new Promise(resolve=>http.close(resolve));}
  await vite?.close(); if(work)rmSync(work,{recursive:true,force:true,maxRetries:10,retryDelay:150});
}
