// Isolated Vite/CDP workspace. Use the same native-IPC boundary as T1b.
import {createServer as viteServer, version} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import workspace from './tracking-fixture.mjs';
import removed from './removed-visit-fixture.mjs';

function fixture(){
 const ipc=window.__TAURI_INTERNALS__,base=ipc.invoke,p=window.probe;
 const access=location.search==='?access';
 let snapshot;
 const calls=p.calls=[];
 p.focus=[];p.listeners=[];
 const hold=Promise.withResolvers();p.releaseCheck=hold.resolve;
 function ensure(valid,key){if(!valid){p.errors.push(key);throw Error(key)}}
 ipc.invoke=async(cmd,a={})=>{
  if(cmd==='tracking_list'){
   const initial=await base(cmd,a);
   if(!snapshot){
    snapshot=initial;snapshot.groups[1].everSubscribed=true;
    if(access)snapshot.groups[0].permission='lost';
   }
   return structuredClone(snapshot);
  }
  if(cmd==='sync_center'){
   ensure(Object.keys(a).sort().join()==='account,action,generation,peer,root'&&a.account==='710'&&a.root==='visit-sandbox'&&a.generation===7&&a.action==='snapshot'&&a.peer===null,'snapshot-scope');
   return {account:a.account,generation:a.generation,root:a.root,sequence:1,groups:[]};
  }
  if(cmd==='tracking_check'||cmd==='tracking_manage'){
   const row=snapshot.groups[access?0:1];
   ensure(a.account==='710'&&a.generation===7&&a.peer===row.peer&&a.revision===row.revision&&a.proxy==='127.0.0.1:1','scope');
   if(cmd==='tracking_check'){
    ensure(access&&Object.keys(a).sort().join()==='account,generation,peer,proxy,revision','check-fields');
    calls.push('check');
    const n=calls.length;
    if(n===1)await hold.promise;
    const status=['unavailable','cooling','verified'][n-1];ensure(status,'extra-check');
    if(n===3){row.permission='allowed';row.revision++;row.accessStatus=null}
    else row.accessStatus=status;
    return {status,permission:row.permission,revision:row.revision};
   }
   const action=a.action;
   if(access){
    ensure(row.permission==='allowed'&&row.revision===4&&action.kind==='visit'&&calls.length===3,'unauthorized-visit');
    calls.push('visit');p.phase='leave';
   }else{
    const wanted=location.search.slice(1).split('-')[1];
    const expected=wanted==='default'?{kind:'restore'}:{kind:'restoreSubscription',catchUp:wanted==='both'};
    ensure(row.removed&&!calls.length&&JSON.stringify(action)===JSON.stringify(expected),'restore-options');
    calls.push(JSON.stringify(action));row.removed=false;row.revision++;
    row.subscribed=wanted!=='default';
   }
   return structuredClone(snapshot);
  }
  if(cmd==='plugin:event|listen'){
   ensure(['cadence-committed','cadence-cover'].includes(a.event)&&!p.listeners.includes(a.event),'event-scope');
   return p.listeners.push(a.event);
  }
  if(cmd==='cadence_focus'){
   ensure(a.account==='710'&&a.generation===7&&a.manual===false&&a.visit===null,'focus-scope');
   ensure(a.peer===(access&&calls.length===4?'-711':null),'focus-peer');p.focus.push(a.peer);return;
  }
  if(cmd==='cadence_head'){
   ensure(access&&calls.length===4&&a.peer==='-711'&&a.visit===null&&a.proxy==='127.0.0.1:1'&&!a.force,'head-scope');
   return base('preview_links',{group:a.peer,root:'visit-sandbox',proxy:a.proxy});
  }
  if(cmd==='preview_links'||cmd==='media_covers')ensure(access&&calls.join()==='check,check,check,visit','early-remote');
  return base(cmd,a);
 };
}
async function exercise(mode){
 const p=window.probe,trace=[];
 const one=s=>document.querySelector(s);
 const wait=async(fn,key)=>{for(let i=0;i<140;i++){if(fn())return;await new Promise(r=>setTimeout(r,35))}throw Error(key)};
 const click=async(s)=>{await wait(()=>one(s)?.checkVisibility()&&!one(s).disabled,'button:'+s);one(s).click()};
 const assert=(value,key)=>{if(!value||p.errors.length)throw Error(key);trace.push(key)};
 try{
  await wait(()=>one('.group-open')&&one('.removed-tracking summary')?.innerText.includes('1'),'workspace');
  await new Promise(r=>setTimeout(r,500));
  if(mode==='access'){
   assert(one('.group-open').title.includes('已失去访问权限')&&!p.calls.length,'T1d lost hover + boot probes=0');
   await click('.group-open');
   await wait(()=>p.calls.length&&one('.cg-id')?.textContent==='#10','cache');
   await click('.group-open');await new Promise(r=>setTimeout(r,120));
   assert(p.calls.length===1&&one('.access-note button').disabled&&p.trace[0]==='boot:feed:T:10','T1d repeated open coalesced, cached #10 visible while pending');
   p.releaseCheck();
   await wait(()=>one('.access-note')?.innerText.includes('暂时无法核验'),'offline');
   await click('.access-note button');await wait(()=>one('.access-note')?.innerText.includes('平台等待'),'cooling');
   assert(p.calls.join()==='check,check'&&!p.remote,'T1d unavailable/cooling local only; zero visits');
   await click('.access-note button');await wait(()=>p.calls.length===4&&!one('.access-note'),'recovered');
   assert(p.calls.join()==='check,check,check,visit'&&one('.group-open').innerText.includes('已跟踪'),'T1d verified -> visit revision 4; no grant writes');
  }else{
   const [via,wanted]=mode.split('-');
   if(via==='add')await click('[aria-label="添加群组"]');else await click('.removed-tracking summary');
   const button=via==='add'?'.track-option button':'.removed-tracking button:not(.removed-open)';
   await click(button);await wait(()=>one('.restore-dialog[open]'),'modal');
   const options=()=>[...document.querySelectorAll('.restore-dialog input')];
   const defaults=()=>options().length===2&&options().every(o=>!o.checked)&&options()[1].disabled;
   assert(defaults()&&!p.calls.length,mode+' defaults=0/0 gated');
   const toggle=async i=>{options()[i].click();await new Promise(r=>setTimeout(r,35))};
   await toggle(0);await toggle(1);await toggle(0);assert(defaults(),mode+' parent off clears catch-up');
   await click('.restore-dialog footer .plain');await wait(()=>!one('.restore-dialog'),'cancel');
   await click(button);await wait(()=>one('.restore-dialog[open]'),'reopen');assert(defaults()&&!p.calls.length,mode+' cancel no write');
   if(wanted!=='default')await toggle(0);if(wanted==='both')await toggle(1);
   await click('.restore-dialog footer button:last-child');
   await wait(()=>!one('.restore-dialog')&&document.querySelectorAll('.group-open').length===2,'restored');
   await new Promise(r=>setTimeout(r,200));
   assert(p.calls.length===1&&p.focus.length===1&&p.focus[0]===null&&p.listeners.length===2,mode+' one request '+p.calls[0]);
  }
  assert(!p.queue&&!p.subscription&&!p.tracking&&!p.errors.length,mode+' queue/grant/extra writes=0/0/0');
  return {trace};
 }catch(e){return {trace,error:e.message,violations:p.errors,events:p.trace,calls:p.calls,focus:p.focus,ipc:window.trackingProbe.trace.slice(0,10)}}
}
const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if(!exe||!process.env.PI_SCRATCH_DIR)throw Error('isolated browser required');
const work=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'interrupt-')),profile=join(work,'profile');
let vite,http,browser,exited,ws,id=0,errors=[],loaded;
const pending=new Map();
function send(method,params={}){
 return new Promise((resolve,reject)=>{
  const key=++id,timer=setTimeout(()=>reject(Error('timeout:'+method)),15000);
  pending.set(key,msg=>{clearTimeout(timer);if(msg.error)reject(Error(method));else resolve(msg.result)});
  ws.send(JSON.stringify({id:key,method,params}));
 });
}
try{
 vite=await viteServer({configFile:false,envFile:false,cacheDir:join(work,'cache'),server:{middlewareMode:true,hmr:false,watch:null},logLevel:'silent'});
 http=createServer((req,res)=>{
  res.once('finish',()=>{if(res.statusCode>=400)console.log('FIXTURE HTTP',res.statusCode,req.url.split('?')[0].split('/').pop())});
  res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src blob:");
  vite.middlewares(req,res);
 });
 http.listen(0,'127.0.0.1');await once(http,'listening');
 const origin=`http://127.0.0.1:${http.address().port}`;
 browser=spawn(exe,['--headless=new','--disable-background-networking','--disable-sync','--no-first-run','--disable-extensions','--disable-component-update','--no-proxy-server','--remote-debugging-port=0','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--window-size=1520,1000',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'});
 exited=once(browser,'exit');
 const portFile=join(profile,'DevToolsActivePort');
 for(let i=0;!existsSync(portFile);i++){if(i>=200||browser.exitCode!==null)throw Error('Chromium startup');await delay(100)}
 const port=Number(readFileSync(portFile,'utf8').split('\n')[0]);
 const pages=await (await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(5000)})).json();
 ws=new WebSocket(pages.find(p=>p.type==='page'&&p.url==='about:blank').webSocketDebuggerUrl);
 await once(ws,'open');
 ws.onmessage=({data})=>{
  const msg=JSON.parse(data),{id,method,params}=msg;
  if(id){pending.get(id)?.(msg);pending.delete(id);return}
  if(method==='Page.loadEventFired')loaded=true;
  if(method==='Runtime.exceptionThrown')errors.push('page-exception');
  if(method==='Fetch.requestPaused'){
   const {requestId,request}=params,local=new URL(request.url).origin===origin;
   if(!local)errors.push('nonlocal-request');
   void (local?send('Fetch.continueRequest',{requestId}):send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'})).catch(()=>errors.push('request-handling'));
  }
 };
 console.log('FIXTURE isolated IPC',process.version,version,(await send('Browser.getVersion')).product);
 await send('Page.enable');await send('Runtime.enable');await send('Fetch.enable',{patterns:[{urlPattern:'http*'}]});
 await send('Page.addScriptToEvaluateOnNewDocument',{source:`(${removed})(${workspace});(${fixture})();`});
 for(const mode of ['bottom-default','add-default','bottom-both','add-future','access']){
  loaded=false;await send('Page.navigate',{url:`${origin}/?${mode}`});
  for(let i=0;!loaded;i++){if(i>300)throw Error('load');await delay(50)}
  const result=await send('Runtime.evaluate',{expression:`(${exercise})('${mode}')`,awaitPromise:true,returnByValue:true,userGesture:true});
  const r=result.result.value;
  for(const event of r?.trace??[])console.log('UI_ASSERT',event);
  if(!r||r.error||errors.length){console.log('FIXTURE FAIL',mode,JSON.stringify(r),errors);process.exitCode=1}
 }
}finally{
 if(ws?.readyState===WebSocket.OPEN){ws.send(JSON.stringify({id:++id,method:'Browser.close'}));ws.close()}
 if(browser?.pid&&browser.exitCode===null){const fallback=setTimeout(()=>browser.kill(),3000);await exited;clearTimeout(fallback)}
 if(http?.listening){http.closeAllConnections();await new Promise(resolve=>http.close(resolve))}
 await vite?.close();rmSync(work,{recursive:true,force:true,maxRetries:10,retryDelay:150});
 console.log('FIXTURE cleanup complete');
}
