// Node 22 + Chrome/Edge, from the repository root. No app profile or network.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createServer,version} from 'vite';

const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(exe&&process.env.PI_SCRATCH_DIR,'Local browser and PI_SCRATCH_DIR required');
const work=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'cover-')),profile=join(work,'profile');
const entry='/scripts/photo-policy-fixture.mjs';
const source=`import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import Cover,{cache,coverKey,warmCover,coversIdle} from '/src/Cover.tsx';
import {MediaContext} from '/src/mediaContext.ts';
import {configurePreviewStore} from '/src/previewStore.ts';
import PhotoSettings from '/src/PhotoSettings.tsx';
window.exercise=${exercise.toString()};`;
let server,browser,ws,exit,id=0,loaded=false;
const errors=[],pending=new Map();
function send(method,params={}){
 return new Promise((resolve,reject)=>{
  const key=++id,timeout=setTimeout(()=>reject(Error('timeout '+method)),20000);
  pending.set(key,m=>{clearTimeout(timeout);if(m.error)reject(Error(method));else resolve(m.result)});
  ws.send(JSON.stringify({id:key,method,params}));
 });
}
try{
 server=await createServer({configFile:false,envFile:false,cacheDir:join(work,'vite'),logLevel:'silent',
  resolve:{dedupe:['react','react-dom']},
  optimizeDeps:{include:['react','react-dom/client','react/jsx-runtime','react/jsx-dev-runtime','@tauri-apps/api/core']},
  plugins:[{name:'fixture',resolveId(id){if(id===entry)return id},load(id){if(id===entry)return source},
   transformIndexHtml(html){return html.replace('/src/main.tsx',entry)}}],
  server:{host:'127.0.0.1',port:0,hmr:false,watch:null,headers:{'Content-Security-Policy':"default-src 'self'; img-src data: blob:; style-src 'self' 'unsafe-inline'"}}});
 await server.listen();
 browser=spawn(exe,['--headless=new','--disable-background-networking','--disable-sync','--no-first-run','--disable-extensions',
  '--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  '--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'});
 exit=once(browser,'exit');
 const portFile=join(profile,'DevToolsActivePort');
 for(let i=0;!existsSync(portFile);i++){assert(i<150&&browser.exitCode===null,'Chrome startup');await delay(100)}
 const port=Number(readFileSync(portFile,'utf8').split('\n')[0]);
 const tabs=await (await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(5000)})).json();
 ws=new WebSocket(tabs.find(t=>t.type==='page'&&t.url==='about:blank').webSocketDebuggerUrl);await once(ws,'open');
 ws.onmessage=({data})=>{
  const msg=JSON.parse(data);
  if(msg.id){pending.get(msg.id)?.(msg);pending.delete(msg.id)}
  if(msg.method==='Page.loadEventFired')loaded=true;
  if(msg.method==='Runtime.exceptionThrown')errors.push('page exception');
  if(msg.method==='Network.requestWillBeSent'&&/^https?:/.test(msg.params.request.url)&&!msg.params.request.url.startsWith(server.resolvedUrls.local[0]))errors.push('external request');
 };
 console.log('FIXTURE',process.version,'Vite',version,(await send('Browser.getVersion')).product);
 await send('Page.enable');await send('Runtime.enable');await send('Network.enable');
 await send('Emulation.setFocusEmulationEnabled',{enabled:true});
 await send('Emulation.setDeviceMetricsOverride',{width:1100,height:900,deviceScaleFactor:2,mobile:false});
 for(const reload of [false,true,1]){
  if(reload===1)await send('Emulation.setDeviceMetricsOverride',{width:1100,height:900,deviceScaleFactor:1,mobile:false});
  loaded=false;await send('Page.navigate',{url:server.resolvedUrls.local[0]+`?reload=${reload}`});
  for(let i=0;!loaded;i++){assert(i<250,'fixture load');await delay(60)}
  const {result,exceptionDetails}=await send('Runtime.evaluate',{expression:`window.exercise(${reload})`,awaitPromise:true,returnByValue:true});
  assert(!exceptionDetails,exceptionDetails?.exception?.description?.split('\n')[0]||'fixture error');
  assert.deepEqual(errors,[]);assert(result.value.length>0);
  for(const label of result.value)console.log('UI_ASSERT',reload?'reopen':'cold',label);
 }
}finally{
 if(ws?.readyState===1){ws.send(JSON.stringify({id:++id,method:'Browser.close'}));ws.close()}
 if(browser?.pid&&browser.exitCode===null){const timer=setTimeout(()=>browser.kill(),3000);await exit;clearTimeout(timer)}
 await server?.close();rmSync(work,{recursive:true,force:true,maxRetries:10,retryDelay:150});
}

async function exercise(reload){
 const trace=[],sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 function check(ok,label){if(!ok)throw Error(label);trace.push(label)}
 async function until(fn,label){for(let i=0;i<160;i++){if(fn())return;await sleep(15)}throw Error('timeout '+label)}
 const app=createRoot(document.querySelector('#root')),canvas=document.createElement('canvas');
 function jpeg(width){canvas.width=width;canvas.height=12;return canvas.toDataURL('image/jpeg')}
 const ordinary=(id,size=98304)=>({line:id,kind:'photo',peer:'-5',message_id:id,media_id:'photo:'+id,size});
 const calls=[],writes=[],invalid=[],warnings=[];
 let active=0,peak=0,release,fail=false,hold=false,broken=false;
 const db=(account,key)=>JSON.stringify([account,key.resource]);
 window.__TAURI_INTERNALS__={invoke:async(cmd,args)=>{
  if(cmd==='preview_cache'){
   const {account,key,value}=args;
   if(broken)throw '空间不足';
   if(value){writes.push(key.resource);sessionStorage.setItem(db(account,key),value)}
   return sessionStorage.getItem(db(account,key));
  }
  if(cmd!=='media_covers'){invalid.push(cmd);throw Error(cmd)}
  calls.push(args);peak=Math.max(peak,++active);
  try{
   if(hold){hold=false;await new Promise(resolve=>{release=resolve})}
   await sleep(30);
   if(fail)throw 'offline';
   if(args.choices[0].message_id===31)return [{temporary:jpeg(9).split(',')[1],warning:'合成预留空间限制'}];
   return args.choices.map(({photo})=>jpeg(({hd:30,balanced:20,economy:10})[photo?.mode]??8).split(',')[1]);
  }finally{active--}
 }};
 let scope,clean;
 function workspace(account='11',root='A'){
  clean?.();scope=JSON.stringify([account,root]);
  clean=configurePreviewStore({account,root,visit:'synthetic',onWarning:m=>warnings.push(m)});
 }
 workspace();
 function show(rows=[ordinary(1)],localOnly=false,offset=0){
  app.render(h(MediaContext.Provider,{value:{scope,proxy:''}},h(PhotoSettings),
   h('main',{style:{height:540,overflow:'auto'}},h('div',{style:{height:offset}}),
    ...rows.map(row=>h('div',{key:row.line,style:{width:240,height:rows.length>4?72:132}},h(Cover,{row,localOnly,ahead:100}))))));
 }
 const $=s=>document.querySelector(s),img=()=>$('main img'),ready=w=>img()?.naturalWidth===w;
 const input=()=>$('input'),mode=i=>document.querySelectorAll('button')[i].click();
 function cap(n){const el=input();el.focus();el.value=String(n);el.blur()}
 const last=()=>calls.at(-1)?.choices[0].photo;
 show();
 if(reload===1){
  await until(()=>ready(20),'DPR 1');
  check(calls.length===1&&last().dpr===1&&writes.length===1,'DPR 1 did not reuse DPR 2 JPEG');
  await warmCover(scope,'',ordinary(22),()=>true,()=>true);
  check(calls.at(-1).idle&&last().mode==='balanced'&&last().fullKiB===48&&last().width===400&&last().height===300,'idle uses current settings and a separate nominal box');
  show([ordinary(22)]);await until(()=>last().width===240&&coversIdle(),'idle vs card');
  check(calls.length===3,'idle nominal box not treated as exact card hit');
  await until(()=>ready(20),'card decoded');fail=true;
  img().parentElement.style.width='251px';await until(()=>last().width===251&&coversIdle(),'new size failure');
  for(const [i,name] of [[0,'economy'],[1,'balanced'],[2,'hd']]){
   mode(i);await until(()=>last()?.mode===name&&coversIdle(),'failure '+name);
   check(writes.length===3&&ready(20),name+' error retains image without new write');
  }
 }else if(reload){
  await until(()=>ready(20),'restored balanced image');await sleep(200);
  check(input().value==='48'&&$('button[aria-pressed=true]').textContent==='均衡'&&!calls.length&&!writes.length,'balanced 48 KiB persisted; exact hit with zero IPC fetch/write');
 }else{
  await until(()=>ready(30),'initial HD');
  check(last().mode==='hd'&&last().fullKiB===96&&getComputedStyle(img()).objectFit==='contain','HD 96 KiB default; uncropped fit');
  for(const [i,name,w] of [[0,'economy',10],[1,'balanced',20],[2,'hd',30]]){
   mode(i);await until(()=>ready(w),name);
   const box=img().parentElement;
   box.style.width=(288+12*i)+'px';box.style.height=(140+10*i)+'px';
   await until(()=>last().width===box.clientWidth&&last().height===box.clientHeight&&coversIdle(),'resize '+name);
   check(last().mode===name&&last().dpr===2,name+' '+last().width+'x'+last().height+' DPR 2');
   box.style.width='240px';box.style.height='132px';await sleep(190);
  }
  const previous=calls.length;
  for(const [i,w] of [[0,10],[1,20],[2,30]]){mode(i);await until(()=>ready(w),'warm '+i);await sleep(140)}
  check(calls.length===previous&&previous===6&&new Set(writes).size===6,'three modes cold and warm; six distinct JPEG keys');
  show([ordinary(2),ordinary(3,98305),ordinary(4,131072)]);
  await until(()=>writes.length===9,'threshold fixtures');
  check(calls.slice(previous).flatMap(c=>c.choices).every(c=>c.photo.fullKiB===96),'96 KiB, +1 B, 128 KiB all forward 96 KiB');
  cap(721);await until(()=>$('[role=alert]'),'input error');check(input().value==='96','invalid cap restored');
  cap(48);await until(()=>writes.length===12,'lower cap');
  check(calls.slice(-2).flatMap(c=>c.choices).every(c=>c.photo.fullKiB===48),'all three reloaded at 48 KiB');
  const legacy=ordinary(5);sessionStorage.setItem(db('11',{resource:coverKey(scope,legacy)}),jpeg(7));
  const before=calls.length;show([legacy],true);await until(()=>ready(7),'offline legacy');
  check(calls.length===before,'legacy key readable offline');
  fail=true;show([legacy]);await until(()=>calls.length>before&&coversIdle(),'failed upgrade');
  check(ready(7)&&writes.length===12,'failed HD upgrade retains legacy without write');
  fail=false;show([ordinary(6)],true);await until(()=>!img().src,'offline miss');show([legacy]);await until(()=>ready(30),'upgrade');
  check(writes.length===13,'legacy not reused as HD');
  broken=true;show([ordinary(7)]);await until(()=>warnings.some(m=>m.includes('未写入'))&&ready(30),'cache error');
  check(warnings.some(m=>m.includes('读取失败'))&&ready(30),'cache failure warning, JPEG visible');broken=false;
  const docs=[{...ordinary(8),media_id:'document:8'},{...ordinary(9),kind:'file',media_id:'document:9'}];
  show([...docs,...[10,11,12,13,14].map(id=>ordinary(id))]);await until(()=>writes.length===19,'mixed batch');
  const choices=calls.flatMap(c=>c.choices);
  check(choices.some(c=>c.message_id===8&&!('photo' in c))&&!choices.some(c=>c.message_id===9),'document thumb only; file never requested');
  check(peak===2&&calls.every(c=>c.visit==='synthetic'&&c.choices.length<=2),'visit retained; peak two batches of <=2');
  const count=calls.length;show([ordinary(20)],false,660);await sleep(210);check(calls.length===count,'outside 100px ahead no fetch');
  $('main').scrollTop=100;await until(()=>writes.length===20,'inside ahead');check(last().fullKiB===48,'inside ahead fetched');
  hold=true;show([ordinary(21)]);await until(()=>release,'held response');workspace('22');show([ordinary(21)],true);await sleep(80);release();await until(coversIdle,'settled');
  check(!img().src&&writes.length===20,'account switch drops delayed JPEG');
  workspace('11','B');show([ordinary(20)],true);await sleep(180);check(!img().src&&writes.length===20,'directory switch cannot see A');
  workspace();show([{...ordinary(31),catalog:{version:'v31',item:1,remote:'normal'}}]);
  await until(()=>ready(9)&&warnings.some(m=>m.includes('合成预留空间限制')),'temporary preview');
  check(writes.length===20&&calls.at(-1).choices[0].identity.version==='v31','temporary fallback visible, no exact-key write, version forwarded');
  workspace();show();await until(()=>ready(30),'back to A');mode(1);await until(()=>ready(20),'balanced 48');
  check(calls.every(c=>c.choices.every(q=>q.media_id.startsWith('photo:')?Object.keys(q.photo).sort().join()==='dpr,fullKiB,height,mode,width':!q.photo))&&!invalid.length,'only preview IPC, exact five fields; no prefix or body');
 }
 app.unmount();clean();return trace;
}
