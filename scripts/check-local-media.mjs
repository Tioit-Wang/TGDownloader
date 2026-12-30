// Isolated Chromium + simulated IPC. Only a synthetic canvas and disposable IndexedDB are used.
import assert from 'node:assert/strict';
import {createServer} from 'vite';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

async function fixture(reload) {
  const React = window.React = (await import('/node_modules/.vite/deps/react.js')).default;
  const {createRoot} = (await import('/node_modules/.vite/deps/react-dom_client.js')).default;
  const {desktop} = await import('/src/desktop.ts');
  const {default: Library} = await import('/src/MediaLibrary.tsx');
  const {default: Host} = await import('/src/MediaHost.tsx');
  const {collectionStoreFor} = await import('/src/CollectionStore.ts');
  const {cache} = await import('/src/Cover.tsx');
  const {startLocalVideoCover} = await import('/src/localVideoCover.ts');
  const scope = JSON.stringify(['42','test-root']);
  const store = collectionStoreFor(scope);
  const check = (ok, msg) => { if (!ok) throw Error(msg); };
  const {configurePreviewStore} = await import('/src/previewStore.ts');
  const warnings = [], reads = [], writes = [];
  const frameKey = id=>'local-video-v1:'+String(id).repeat(64);
  // Leave desktop.previewCache intact. Only the native side is simulated;
  // sessionStorage lasts across real page navigations in this throwaway tab.
  window.__TAURI_INTERNALS__ = {invoke:async (command,{account,root,key,value})=>{
    check(command==='preview_cache' && JSON.stringify([account,root])===scope,'unexpected frame IPC');
    check(key.peer==='local' && key.category==='cover' && key.variant==='jpeg','bad frame identity');
    const id = JSON.stringify([account,key]);
    if(value!==undefined){
      check(/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(value),'invalid frame');
      writes.push(key.resource);sessionStorage.setItem(id,value);
    }else reads.push(key.resource);
    return sessionStorage.getItem(id);
  }};
  const unregister = configurePreviewStore({account:'42',root:'test-root',onWarning:m=>warnings.push(m)});
  const wait = async (fn, msg) => {
    const end = Date.now()+4000;
    while (!fn()) { if (Date.now()>end) throw Error(msg+' '+document.body.innerText.slice(-300)); await new Promise(ok=>setTimeout(ok,20)); }
  };
  const rows = [2,1].map(id=>({id,peer:'-7',message:id,media_id:'doc:'+id,bytes:500,name:id+'.webm',format:'webm',favorite:id===2,finished:100,durationMs:100000}));
  const row = {line:1,peer:'-7',message_id:2,media_id:'doc:2',size:500,kind:'video',localId:2};
  let allowed = true, decode = 0, imports = 0, revision = 0;
  const queries = [];
  Object.assign(desktop, {
    available:()=>true, mediaGroups:async()=>[],
    mediaPage:async f=>{
      check(f.workspaceScope===scope,'scope missing');
      if (f.coverId) {
        const item = rows.find(item=>item.id===f.coverId);
        return {rows:allowed?[{...item,coverKey:String(item.id+revision).repeat(64)}]:[],more:false};
      }
      if (f.favorites && !f.favoriteKeys) { imports++;return {rows:[rows[0]],more:false}; }
      queries.push(f);
      return {rows:rows.filter(r=>!f.favorites||f.favoriteKeys.some(k=>k.join()===[r.peer,r.message,r.media_id].join())),more:false};
    },
    videoUrl:id=>{ decode++;return String(id+revision); },
  });
  // Exercise actual capture and preview IPC with deterministic decoded pixels, independent of GPU codecs.
  const create = document.createElement.bind(document);
  document.createElement = (name,...args)=>{
    if(name!=='video')return create(name,...args);
    const v=create('canvas');v.width=v.videoWidth=24;v.height=v.videoHeight=12;
    v.pause=()=>{};v.load=()=>{
      const ctx=v.getContext('2d');ctx.fillStyle=`rgb(${Number(v.src)*40},20,30)`;ctx.fillRect(0,0,24,12);
      queueMicrotask(()=>v.onloadeddata?.());
    };
    return v;
  };
  document.body.replaceChildren();
  const root = createRoot(document.body.appendChild(create('div')));
  const show = view=>root.render(React.createElement(Host,{key:view,scope,jobs:[],proxy:'',download:()=>{},view},view==='library'?React.createElement(Library,{path:'test-root'}):null));
  const $ = s=>document.querySelector(s);
  const ready = () => document.querySelectorAll('.media-thumb-img').length===2;
  show('library');await wait(ready,'library covers');
  check(store.persistent,'IDB unavailable');
  const frames=new Map();
  for(const {id} of rows){
    const frame = await cache(frameKey(id));
    check(frame && frame===$(`.media-card[data-id="${id}"] .media-thumb-img`).src,'frame was not saved');
    check(reads.filter(k=>k===frameKey(id)).length>=2,'library skipped frame lookup');
    frames.set(id,frame);
  }
  check(frames.get(1)!==frames.get(2),'distinct media shared a frame');
  if(!reload){
    check(imports===1 && store.favorite(row),'SQLite migration');
    check(decode===2,'cold cache did not decode');
    check(writes.length===2 && rows.every(({id})=>writes.includes(frameKey(id))),'cold frame writes');
    $('.media-card[data-id="2"] .media-star').click();await wait(()=>!store.favorite(row),'single unstar');
    for (const input of document.querySelectorAll('.media-pick-input')) input.click();
    await wait(()=>$('.media-sel-fav'),'selection');$('.media-sel-fav').click();
    await wait(()=>store.favoriteKeys.length===2,'batch star');
    store.toggle(row);await wait(()=>$('.media-card[data-id="2"] .media-star[aria-pressed=false]'),'global unstar');
    $('.media-check input').click();$('.media-filters button[type=submit]').click();
    await wait(()=>queries.at(-1)?.favoriteKeys?.length===1 && document.querySelectorAll('.media-card[data-id]').length===1,'only favorites');
    store.record({...row,path:'secret/A',imageUrl:'blob:temporary'},25,100);
    store.setHistoryEnabled(false);await store.flush();
  }else{
    check(!imports && !store.favorite(row) && store.favoriteKeys.length===1,'legacy favorite resurrected');
    check(!decode && !writes.length,'warm cache decoded or rewritten');
    const sibling=collectionStoreFor(JSON.stringify(['42','other']));await sibling.load();
    check(!sibling.historyEnabled && sibling.position(row)===25,'history was not persisted');
    const shared=sibling.history[0].row;
    check(!shared.path && !shared.localId && !shared.imageUrl,'cross-directory capability');
    show('watched');await wait(()=>$('.collection-thumb img[src]'),'history cover');check(!decode && !writes.length,'history ignored cache');
    revision=3;
    check((await startLocalVideoCover(scope,row,cache).promise)?.status==='ready' && decode===1,'changed file did not decode');
    const changed=await cache(frameKey(5));
    check(writes.length===1 && writes[0]===frameKey(5) && await cache(frameKey(2))===frames.get(2) && changed && changed!==frames.get(2),'revision overwrote old frame');
    allowed=false;
    const beforeDenied=reads.length;
    check((await startLocalVideoCover(scope,row,cache).promise)?.status==='error' && decode===1,'unauthorized cache hit');
    check(reads.length===beforeDenied,'unauthorized IPC');
    allowed=true;
    const late=startLocalVideoCover(scope,row,async key=>{allowed=false;return cache(key);});
    check((await late.promise)?.status==='error' && decode===1 && reads.length===beforeDenied+1,'authorization change during cache read');
    allowed=true;
    const cancelled=startLocalVideoCover(scope,row,cache);cancelled.cancel();check(await cancelled.promise===null,'cancelled hit');
    check(writes.length===1 && decode===1 && reads.length===beforeDenied+1,'cancelled or denied operation accessed frames');
  }
  root.unmount();unregister();
  const count=reads.length;
  check(!await cache(frameKey(2)) && reads.length===count && !warnings.length,'revoked workspace or warning');
  return {decode,imports,reads:count,writes:writes.length,revoked:true};
}

const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(exe,'Chrome/Edge required');
const profile=mkdtempSync(join(process.env.PI_SCRATCH_DIR||tmpdir(),'local-media-'));
const server=await createServer({configFile:false,envDir:false,optimizeDeps:{entries:['src/main.tsx']},server:{host:'127.0.0.1',port:0,watch:null,hmr:false}});
await server.listen();
const browser=spawn(exe,['--headless=new','--disable-background-networking','--disable-sync','--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--no-first-run','--disable-extensions','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:['ignore','ignore','pipe']});
const deadline=setTimeout(()=>browser.kill(),30000);
let ws;
try{
  let log='';const port=await new Promise((ok,fail)=>{browser.stderr.on('data',b=>{log+=b;const match=log.match(/DevTools listening on ws:\/\/127.0.0.1:(\d+)/);if(match)ok(match[1]);});browser.once('exit',()=>fail(Error('browser stopped')));});
  const page=await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`,{method:'PUT'})).json();
  ws=new WebSocket(page.webSocketDebuggerUrl);await once(ws,'open');let sequence=0;
  const send=(method,params={})=>new Promise((ok,fail)=>{const id=++sequence;function receive(e){const msg=JSON.parse(e.data);if(msg.id!==id)return;ws.removeEventListener('message',receive);if(msg.error)fail(Error(msg.error.message));else ok(msg.result);}ws.addEventListener('message',receive);ws.send(JSON.stringify({id,method,params}));});
  await send('Page.enable');
  console.log('Browser', (await send('Browser.getVersion')).product);
  for(const reload of [false,true]){
    const loaded=new Promise(ok=>{function receive(e){if(JSON.parse(e.data).method==='Page.loadEventFired'){ws.removeEventListener('message',receive);ok();}}ws.addEventListener('message',receive);});
    await send('Page.navigate',{url:server.resolvedUrls.local[0]+`src/desktop.ts?raw&reload=${reload}`});await loaded;
    const result=await send('Runtime.evaluate',{awaitPromise:true,userGesture:true,returnByValue:true,expression:`(${fixture.toString()})(${reload})`});
    assert(!result.exceptionDetails,result.exceptionDetails?.exception?.description||'browser error');
    console.log('PASS synthetic local media',reload?'reload':'cold',result.result.value);
    console.log('UI_ASSERT '+JSON.stringify({reload,...result.result.value}));
  }
}finally{
  clearTimeout(deadline);if(ws?.readyState===1)ws.send(JSON.stringify({id:9999,method:'Browser.close'}));else browser.kill();
  if(browser.exitCode===null)await once(browser,'exit');ws?.close();await server.close();rmSync(profile,{recursive:true,force:true,maxRetries:3});
}
