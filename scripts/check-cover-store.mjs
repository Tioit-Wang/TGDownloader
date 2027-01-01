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
const entry='/scripts/cover-fixture.mjs';
const source=`import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import Cover,{cache,coverKey,warmCover,coversIdle,comparisonBatch} from '/src/Cover.tsx';
import {useComparisonCovers} from '/src/useComparisonCovers.ts';
import {MediaContext} from '/src/mediaContext.ts';
import {configurePreviewStore} from '/src/previewStore.ts';
import {remember,snapshot} from '/src/browseCache.ts';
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
 for(const reload of [false,true]){
  loaded=false;await send('Page.navigate',{url:server.resolvedUrls.local[0]+`?reload=${reload}`});
  for(let i=0;!loaded;i++){assert(i<250,'fixture load');await delay(60)}
  const {result,exceptionDetails}=await send('Runtime.evaluate',{expression:`window.exercise(${reload})`,awaitPromise:true,returnByValue:true});
  assert(!exceptionDetails,exceptionDetails?.exception?.description?.split('\n')[0]||'fixture error');
  assert.deepEqual(errors,[]);assert(result.value.length>0);
  console.log('UI_ASSERT',reload?'reopen':'cold',JSON.stringify(result.value));
 }
}finally{
 if(ws?.readyState===1){ws.send(JSON.stringify({id:++id,method:'Browser.close'}));ws.close()}
 if(browser?.pid&&browser.exitCode===null){const timer=setTimeout(()=>browser.kill(),3000);await exit;clearTimeout(timer)}
 await server?.close();rmSync(work,{recursive:true,force:true,maxRetries:10,retryDelay:150});
}

async function exercise(reload){
 const trace=[],sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 function check(ok,label){if(!ok)throw Error(label);trace.push(label)}
 async function until(fn,label){for(let n=0;n<180;n++){if(fn())return;await sleep(15)}throw Error('timeout '+label)}
 const account='11',root='fixture-A',scope=JSON.stringify([account,root]);
 const snap=i=>JSON.stringify(['browse-v2',account,root,String(i)]);
 if(!reload){
  for(let i=1;i<=45;i++)if(!await remember(snap(i),{i}))throw Error('snapshot write');
  check(!!await remember('groups',[]),'45 snapshots written; group list cleared');
 }else{
  const now=Date.now;Date.now=()=>now()+8*86400000;
  await remember(snap(46),{i:46});
  const snapshots=await Promise.all(Array.from({length:45},(_,i)=>snapshot(snap(i+1))));
  check(snapshots.every((s,i)=>s?.value.i===i+1&&s.at<=now()),'45/45 retained after 8 days, reload and write');
  await remember(snap(1));check(!await snapshot(snap(1))&&!!await snapshot(snap(2)),'explicit delete scoped');Date.now=now;
 }
 const warnings=[],calls=[],unexpected=[];
 const canvas=document.createElement('canvas');canvas.width=canvas.height=240;
 const jpeg=canvas.toDataURL('image/jpeg'),bytes=jpeg.split(',')[1];
 let hold,release,rejectHeld,fail=false;
 window.__TAURI_INTERNALS__={invoke:async(cmd,args)=>{
  calls.push({cmd,...args});
  if(hold===cmd){hold=undefined;return new Promise((resolve,reject)=>{release=resolve;rejectHeld=reject})}
  if(cmd==='preview_cache'){
   const {account,root,key,value}=args;
   // Like the native store, the fake DB keys by account and Key, NOT download directory.
   const id=JSON.stringify([account,key]);
   if(!account||!root||!key.resource||!key.peer||key.variant!=='jpeg')unexpected.push('invalid key');
   if(fail)throw value?'预留空间不足':'目录暂不可用';
   if(value)sessionStorage.setItem(id,value);
   return sessionStorage.getItem(id);
  }
  if(cmd==='media_covers')return args.choices.map(()=>bytes);
  if(cmd==='media_action'&&args.action==='thumb')return jpeg;
  if(cmd==='media_page')return {rows:[{id:7,peer:'-5',message:10,media_id:'document:7',bytes:21,coverKey:'a'.repeat(64)}]};
  unexpected.push(cmd);throw Error('unexpected command');
 }};
 const row={kind:'video',line:1,peer:'-5',message_id:10,media_id:'document:7',size:21,catalog:{version:'v1',item:1,remote:'normal'}};
 const configure=(a=account,r=root,localOnly=false)=>configurePreviewStore({account:a,root:r,localOnly,onWarning:m=>warnings.push(m)});
 let clean=configure();
 const app=createRoot(document.getElementById('root'));
 const img=()=>document.querySelector('#root img'),ready=()=>img()?.src===jpeg&&img().naturalWidth===canvas.width;
 const reads=()=>calls.filter(c=>c.cmd==='preview_cache'&&!c.value).length;
 const writes=()=>calls.filter(c=>c.cmd==='preview_cache'&&c.value).length;
 const remote=()=>calls.filter(c=>c.cmd==='media_covers').length;
 async function show(r,localOnly=false,s=scope){
  const before=reads();
  app.render(h(MediaContext.Provider,{value:{scope:s,proxy:''}},h(Cover,{row:r,localOnly})));
  await until(()=>reads()>before,'read '+r.message_id);
 }
 await show(row,reload);await until(ready,'initial cover');
 if(reload){
  check(!remote()&&!writes(),'localOnly after reopen: hit, zero remote/write');
 }else{
  const first=calls[0];
  check(remote()===1&&writes()===1&&first.account===account&&first.root===root&&first.key.peer===row.peer&&first.key.category==='cover'&&first.key.resource===coverKey(scope,row),'read -> one remote -> one scoped write');
  const changed=[{media_id:'document:8'},{catalog:{...row.catalog,item:2}},{catalog:{...row.catalog,version:'v2'}},{peer:'-6'}];
  check(changed.every(p=>coverKey(scope,{...row,...p})!==first.key.resource),'source/item/version/peer distinct');
  await show({...row,message_id:12,imageUrl:'https://invalid.invalid/test'},true);await sleep(180);
  check(!img().src&&remote()===1,'localOnly miss: no remote URL or IPC');
  for(const state of ['deleted','denied','unknown']){
   await show({...row,message_id:13+reads(),catalog:{...row.catalog,remote:state}});await sleep(120);
  }
  check(remote()===1,'unavailable metadata: no remote');
  const other=JSON.stringify([account,'fixture-B']);clean();clean=configure(account,'fixture-B',true);
  await show(row,false,other);await warmCover(other,'',row,()=>true,()=>true);await sleep(150);
  check(!img().src&&remote()===1&&calls.at(-1).root==='fixture-B'&&calls.at(-1).key.resource!==first.key.resource,'directory isolated; read-only blocks idle and foreground');
  clean();clean=configure('22',root,true);await show(row,false,JSON.stringify(['22',root]));await sleep(140);
  check(!img().src&&remote()===1&&calls.at(-1).account==='22','account isolated');
  clean();clean=configure();
  hold='media_covers';await show({...row,message_id:33});await until(()=>release,'slow cover');
  await show({...row,message_id:34},true);release([bytes]);release=undefined;await until(coversIdle,'queue idle');await sleep(40);
  check(!img().src&&writes()===1,'late remote response discarded');
  hold='preview_cache';await show({...row,message_id:35});await until(()=>release,'slow cache');
  clean();configure('22');clean=configure();await show({...row,message_id:36},true);release(jpeg);release=undefined;await sleep(140);
  check(!img().src&&remote()===2&&writes()===1,'A-B-A stale cache discarded');
  hold='media_covers';let live=true;
  const warm=warmCover(scope,'',{...row,message_id:37},()=>true,()=>live);await until(()=>release,'warm');
  live=false;release([bytes]);await warm;check(writes()===1,'cancelled warm response not written');
  fail=true;await show({...row,message_id:38});await until(()=>ready()&&img().title.includes('空间不足'),'display on failure');
  check(warnings.some(m=>m.includes('读取失败'))&&warnings.some(m=>m.includes('空间不足')),'read/write failures reported, image visible');fail=false;
  await show({...row,kind:'photo',localId:4},true);await until(ready,'photo');
  check(calls.at(-1).key.category==='photo'&&calls.at(-1).value===jpeg,'local photo thumb written');
  const localKey='local-video-v1:'+'a'.repeat(64);
  await cache(localKey,jpeg);await show({...row,localId:7},true);await until(ready,'local video');
  check(calls.filter(c=>c.cmd==='media_page').length===2&&await cache(localKey)===jpeg,'local video shares validated entity with library');
  hold='preview_cache';release=undefined;await show({...row,message_id:39},true);await until(()=>release,'stale warning');
  const count=warnings.length;await show({...row,message_id:40},true);rejectHeld('旧目录不可用');await sleep(80);
  check(warnings.length===count&&!img().title,'late cache failure not reported');
  const grid=(r,n=1)=>app.render(h(MediaContext.Provider,{value:{scope,proxy:''}},
   ...Array.from({length:n},(_,i)=>h('div',{key:i,style:{width:240,height:150}},h(Cover,{row:r,ahead:800})))));
  const compare=(r,local=false)=>comparisonBatch(scope,'',[r],local,new AbortController().signal,()=>{});
  const quality={...row,message_id:42},start=remote(),latest=()=>calls.filter(c=>c.cmd==='media_covers').at(-1);
  grid(quality,2);await until(()=>document.querySelectorAll('#root img[src]').length===2,'shared thumbnails');
  check(remote()===start+1&&latest().small&&latest().choices.length===1,'two mounted grid consumers share one small request');
  const smallKey=calls.filter(c=>c.cmd==='preview_cache'&&c.value).at(-1).key.resource;
  check(!(await compare(quality,true))[0]&&smallKey!==coverKey(scope,quality),'small document cache cannot satisfy comparison');
  check((await compare(quality))[0]===jpeg&&latest().comparison&&!latest().small&&remote()===start+2,'HD comparison fetch uses separate key');
  app.render(null);await until(()=>!img(),'hide small cards');
  sessionStorage.removeItem(JSON.stringify([account,{...first.key,resource:smallKey}]));
  grid(quality);await until(ready,'HD reused in grid');
  check(remote()===start+2,'grid reuses HD cache without network');
  const shared={...row,message_id:43};hold='media_covers';release=undefined;
  const high=compare(shared);await until(()=>release,'comparison in flight');
  grid(shared);await sleep(120);check(remote()===start+3,'grid adopts in-flight HD comparison');
  release([bytes]);await high;await until(ready,'shared HD decoded');
  const late={...row,message_id:44};hold='media_covers';release=undefined;
  grid(late);await until(()=>release,'grid in flight');grid(late,2);await sleep(100);
  release([bytes]);await until(()=>document.querySelectorAll('#root img[src]').length===2&&coversIdle(),'late duplicate joined');
  check(remote()===start+4,'late-mounted duplicate does not dispatch again after first batch');
  app.render(null);await until(()=>!img(),'hide shared card');
  clean();clean=configurePreviewStore({account,root,visit:'first-visit'});
  check(!(await compare(quality,true))[0],'new visit cannot read an earlier access scope');
  await compare(quality);clean();clean=configurePreviewStore({account,root,visit:'other-visit'});
  check(!(await compare(quality,true))[0]&&latest().visit==='first-visit','distinct visit keys and request authorization');
  const items=Array.from({length:65},(_,i)=>({key:String(i),previewable:true,row:{...row,message_id:100+i,media_id:'document:'+(100+i)}}));
  let status;
  function Scan(){status=useComparisonCovers(items,false).progress;return null}
  const beforeScan=remote();
  app.render(h(MediaContext.Provider,{value:{scope,proxy:''}},h(Scan)));
  await until(()=>status?.phase==='done','65 comparisons');
  const scan=calls.filter(c=>c.cmd==='media_covers').slice(beforeScan);
  check(status.downloaded===65&&scan.every(c=>c.comparison&&!c.small&&c.visit==='other-visit')&&scan.map(c=>c.choices.length).join()==='32,32,1','65 comparison misses submitted in 32,32,1 batches');
  app.render(null);await until(()=>!img(),'unmount');clean();
  const before=calls.length;
  await warmCover(scope,'',{...row,message_id:41},()=>true,()=>true);
  check(calls.length===before,'revoked workspace cannot warm');
 }
 check(!unexpected.length&&!warnings.some(m=>m.includes('unexpected')),'expected IPC only');
 app.unmount();clean();return trace;
}
