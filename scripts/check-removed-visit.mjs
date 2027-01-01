// Run from the repository root. Vite serves the real app, not a component harness.
import {createServer as viteServer, version} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import workspace from './tracking-fixture.mjs';
import fixture from './removed-visit-fixture.mjs';

const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if(!exe||!process.env.PI_SCRATCH_DIR)throw Error('Chrome/Edge and PI_SCRATCH_DIR required');
const work=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'removed-')),profile=join(work,'profile');
let vite,http,browser,exited,ws,id=0,errors=[],loaded;
const pending=new Map();
function send(method,params={}){
  return new Promise((resolve,reject)=>{
    const key=++id,timer=setTimeout(()=>reject(Error('timeout:'+method)),15000);
    pending.set(key,msg=>{clearTimeout(timer);if(msg.error)reject(Error(method));else resolve(msg.result);});
    ws.send(JSON.stringify({id:key,method,params}));
  });
}
async function js(expression){
  const r=await send('Runtime.evaluate',{expression,returnByValue:true});
  if(r.exceptionDetails)throw Error('page-evaluation');
  return r.result.value;
}
async function wait(expression,label,timeout=4500){
  const until=Date.now()+timeout;
  do{
    const value=await js(expression);
    if(value)return value;
    await delay(45);
  }while(Date.now()<until);
  throw Error(label);
}
async function click(selector,text=''){
  const point=await wait(`(()=>{
    const el=[...document.querySelectorAll(${JSON.stringify(selector)})].find(e=>e.checkVisibility()&&!e.disabled&&e.innerText.includes(${JSON.stringify(text)}));
    if(!el)return;
    el.scrollIntoView({block:'nearest',behavior:'instant'});
    const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
    if(el.contains(document.elementFromPoint(x,y)))return {x,y};
  })()`,'click:'+selector);
  for(const type of ['mouseMoved','mousePressed','mouseReleased'])
    await send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:type==='mouseMoved'?0:1});
}
async function input(selector){await click(selector);await send('Input.insertText',{text:'same-file.mp4'});}
const clean=`!probe.errors.length&&!probe.tracking&&!probe.subscription&&!probe.queue`;
const ids=`[...document.querySelectorAll('.links .candidate-slot .cg-id')].filter(e=>e.checkVisibility()).map(e=>e.textContent).join(',')`;
async function assertUI(label,condition){
  if(errors.length||!await js(`(${clean})&&(${condition})`))throw Error(label);
  console.log('UI_ASSERT',label);
}
async function visit(){
  await js("probe.phase='idle'");
  await click('.removed-tracking summary');
  await wait(`document.querySelector('.removed-tracking').open`,'expand');
  await delay(400);await js('probe.advance()');
  await wait('probe.ticks>0','idle-tick');await delay(4900);
  await assertUI('A1 expand +65s tick; removed remote=0 visit=0',`!probe.remote&&!probe.opens`);
  await js("probe.phase='open'");
  await click('.removed-tracking button.removed-open');
  await wait(`probe.opens===1&&${ids}==='#20'`,'pending-local-feed');
  await delay(350);
  await assertUI('A1 UUID scoped open pending; cache #20, removed label + restore; remote=0',`
    !probe.remote&&${ids}==='#20'&&document.querySelector('.removed-visit')?.innerText.includes('已移除')&&
    [...document.querySelectorAll('.work-header button,.removed-visit button')].some(b=>b.checkVisibility()&&b.innerText.includes('重新跟踪'))`);
  await js('probe.authorize()');
  await wait(`probe.heads===1&&probe.held>0&&${ids}==='#21,#20'`,'authorized-head-and-cover');
  await assertUI('A1 authorized: #21 + cover, same visit',`!probe.released`);
  await js("probe.phase='refresh'");await click('.feed-sync button');
  await wait(`probe.heads===2&&${ids}==='#22,#21,#20'`,'manual-refresh');
  await assertUI('A1 refresh #22; heads=2 tracking/subscription/queue=0/0/0',`probe.opens===1&&!probe.closes&&probe.held>0`);
  const before=await js("probe.phase='leave';probe.remote");
  await click('.group-open[title="Fixture_T"]');
  const current=`${ids}==='#10'&&!document.querySelector('.removed-visit')&&document.querySelector('.work-header h1')?.innerText.includes('Fixture_T')`;
  await wait(`probe.closes===1&&${current}`,'same-visit-close');
  await assertUI('A2 switch T #10, same UUID revoked before releasing cover',`!probe.released&&probe.remote===${before}`);
  const ticks=await js("probe.phase='late';probe.release();probe.advance();probe.ticks");
  await wait(`probe.released===probe.held&&probe.ticks>${ticks}`,'release-and-idle');await delay(4800);
  await assertUI('A2 late cover +65s T only, removed continuation=0 tracking/subscription/queue=0/0/0',
    `${current}&&probe.remote===${before}&&probe.opens===1&&probe.closes===1`);
}
async function search(){
  await js("probe.phase='search'");await click('.desk-rail [aria-label="搜索"]');
  await input('.search-page input[type="search"]');await click('.ms-mode button','按资源');
  const origins=`[...document.querySelectorAll('.resource-search .cg-origin')].filter(e=>e.checkVisibility()).map(e=>e.innerText.split(' ')[0]).sort().join(',')`;
  const checkbox=`[...document.querySelectorAll('.resource-search label')].find(e=>e.innerText.includes('包含已移除'))?.querySelector('input')`;
  await wait(`${origins}==='Fixture_T'`,'default-search');
  await assertUI('A3 default=1 T; local only',`${checkbox}?.checked===false&&probe.queries.join()==='1'&&!probe.remote&&!probe.opens`);
  await click('.resource-search label','包含已移除');
  await wait(`${origins}==='Fixture_R,Fixture_T'`,'include-search');
  await delay(350);
  await assertUI('A3 include=2 T+R, first page; local only',`${checkbox}?.checked&&probe.queries.join()==='1,2'&&!probe.remote&&!probe.opens`);
  await js("probe.phase='library'");await click('nav [aria-label="媒体库"]');
  await click('.media-advanced summary');await input('.media-filters input[type="search"]');
  await click('.media-filters button[type="submit"]');
  await wait(`probe.library[0]===2&&document.querySelector('.media-card[data-id="702"]')!=null`,'library-query');
  await delay(400);
  await assertUI('A3 library same-name=2 T+R, remote=0 tracking/subscription/queue=0/0/0',`
    [...document.querySelectorAll('.media-card')].filter(e=>e.checkVisibility()&&e.innerText.includes('same-file.mp4')).map(e=>e.dataset.id).sort().join()==='701,702'&&!probe.remote&&!probe.opens`);
}
try{
  vite=await viteServer({configFile:false,envFile:false,cacheDir:join(work,'cache'),
    resolve:{dedupe:['react','react-dom']},
    optimizeDeps:{include:['react','react-dom/client','react/jsx-runtime','react/jsx-dev-runtime','@tauri-apps/api/core','@tauri-apps/api/event']},
    server:{middlewareMode:true,hmr:false,watch:null},logLevel:'silent'});
  http=createServer((req,res)=>{
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src blob:");
    vite.middlewares(req,res);
  });
  http.listen(0,'127.0.0.1');await once(http,'listening');
  const origin=`http://127.0.0.1:${http.address().port}`;
  browser=spawn(exe,['--headless=new','--disable-background-networking','--disable-sync','--no-first-run',
    '--disable-extensions','--disable-component-update','--no-proxy-server','--remote-debugging-port=0',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--window-size=1520,1000',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'});
  exited=once(browser,'exit');
  const portFile=join(profile,'DevToolsActivePort');
  for(let i=0;!existsSync(portFile);i++){
    if(i>=200||browser.exitCode!==null)throw Error('Chromium startup');await delay(100);
  }
  const port=Number(readFileSync(portFile,'utf8').split('\n')[0]);
  const pages=await (await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(5000)})).json();
  ws=new WebSocket(pages.find(p=>p.type==='page'&&p.url==='about:blank').webSocketDebuggerUrl);
  await once(ws,'open');
  ws.onmessage=({data})=>{
    const msg=JSON.parse(data),{id,method,params}=msg;
    if(id){pending.get(id)?.(msg);pending.delete(id);return;}
    if(method==='Page.loadEventFired')loaded=true;
    if(method==='Runtime.exceptionThrown')errors.push(params.exceptionDetails.exception?.description?.split('\n').slice(0,3).join(' ')??'page-exception');
    if(method==='Fetch.requestPaused'){
      const {requestId,request}=params,local=new URL(request.url).origin===origin;
      if(!local)errors.push('nonlocal-request');
      void (local?send('Fetch.continueRequest',{requestId}):send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'})).catch(()=>errors.push('request-handling'));
    }
  };
  console.log('FIXTURE synthetic IPC +65s clock',process.version,version,(await send('Browser.getVersion')).product);
  await send('Page.enable');await send('Runtime.enable');await send('Fetch.enable',{patterns:[{urlPattern:'http*'}]});
  await send('Page.addScriptToEvaluateOnNewDocument',{source:`(${fixture})(${workspace})`});
  for(const scenario of [visit,search]){
    errors=[];loaded=false;
    try{
      await send('Page.navigate',{url:`${origin}/?${scenario.name}`});
      for(let i=0;!loaded;i++){if(i>300)throw Error('load');await delay(50);}
      await wait(`document.querySelector('.group-open[title="Fixture_T"]')!=null&&document.querySelector('.removed-tracking summary')?.innerText.includes('1')`,'workspace');
      await delay(500);await scenario();
    }catch(e){console.log('FIXTURE FAIL',scenario.name,e.message);process.exitCode=1;}
    const state=await js('JSON.stringify(window.probe)').catch(()=>null);
    if(state){
      const {trace,...counts}=JSON.parse(state);
      console.log('FIXTURE',scenario.name,JSON.stringify(counts),errors.join(','));
      for(const entry of trace)console.log('FIXTURE IPC',entry);
      if(counts.errors.length||errors.length)process.exitCode=1;
    }else process.exitCode=1;
  }
}finally{
  if(ws?.readyState===WebSocket.OPEN){ws.send(JSON.stringify({id:++id,method:'Browser.close'}));ws.close();}
  if(browser?.pid&&browser.exitCode===null){const fallback=setTimeout(()=>browser.kill(),3000);await exited;clearTimeout(fallback);}
  if(http?.listening){http.closeAllConnections();await new Promise(resolve=>http.close(resolve));}
  await vite?.close();rmSync(work,{recursive:true,force:true,maxRetries:10,retryDelay:150});
  console.log('FIXTURE cleanup complete');
}
