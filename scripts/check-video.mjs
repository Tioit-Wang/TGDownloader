import {createServer} from 'vite';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(exe);
const profile=mkdtempSync(join(process.env.PI_SCRATCH_DIR||tmpdir(),'video-'));
const server=await createServer({configFile:false,envDir:false,optimizeDeps:{entries:['src/main.tsx']},esbuild:{jsx:'automatic'},server:{host:'127.0.0.1',port:0,watch:null,hmr:false}});
await server.listen();
const browser=spawn(exe,['--headless=new','--disable-background-networking','--disable-sync','--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--no-first-run','--disable-extensions','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:['ignore','ignore','pipe']});
let ws;
const deadline=setTimeout(()=>{browser.kill();process.exit(1)},50000);
try{
 const port=await new Promise((ok,fail)=>{let log='';browser.stderr.on('data',b=>{log+=b;const m=log.match(/DevTools listening on ws:\/\/127.0.0.1:(\d+)/);if(m)ok(m[1])});browser.once('exit',()=>fail(Error('Chrome exited')))});
 const page=await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`,{method:'PUT'})).json();
 ws=new WebSocket(page.webSocketDebuggerUrl);await once(ws,'open');let id=0;
 const send=(method,params={})=>new Promise((resolve,reject)=>{const key=++id;function read(e){const m=JSON.parse(e.data);if(m.id===key){ws.removeEventListener('message',read);if(m.error)reject(Error(m.error.message));else resolve(m.result)}}ws.addEventListener('message',read);ws.send(JSON.stringify({id:key,method,params}))});
 await send('Page.enable');
 console.log('Browser',(await send('Browser.getVersion')).product);
 async function navigate(phase){
   const loaded=new Promise(ok=>{function read(e){if(JSON.parse(e.data).method==='Page.loadEventFired'){ws.removeEventListener('message',read);ok()}}ws.addEventListener('message',read)});
   await send('Page.navigate',{url:server.resolvedUrls.local[0]+'src/desktop.ts?raw&phase='+phase});await loaded;
 }
 const native=process.argv.includes('--native-buffer');
 const search=process.argv.includes('--message-search');
 const test=search?(await import('./message-search-fixture.mjs')).default:native?(await import('./check-native-buffer.mjs')).default:process.argv.includes('--queue')?(await import('./queue-fixture.mjs')).default:fixture;
 if(test===fixture)for(const phase of ['cold','reopen','cleaned']){
   await navigate(phase);
   const checked=await send('Runtime.evaluate',{awaitPromise:true,returnByValue:true,expression:`(${retention.toString()})('${phase}',${previewIPC.toString()})`});
   assert(!checked.exceptionDetails,checked.exceptionDetails?.exception?.description||'retention error');
   console.log('PREVIEW_ASSERT',phase,checked.result.value);
   console.log('UI_ASSERT '+JSON.stringify({phase,...checked.result.value}));
 }
 await navigate('suite');
 const sample=search?fixture.toString().split('// BEGIN WEBVIEW VP8 FIXTURE')[1].split('// END WEBVIEW VP8 FIXTURE')[0]:'';
 const input=search?`async()=>{${sample};return URL.createObjectURL(new Blob(chunks,{type:'video/webm'}))}`:test===fixture?previewIPC.toString():'';
 const result=await send('Runtime.evaluate',{awaitPromise:true,userGesture:true,returnByValue:true,expression:`(${test.toString()})(${input})`});
 assert(!result.exceptionDetails,result.exceptionDetails?.exception?.description||'browser error');
 const suite=search?'message-search':native?'native-buffer':test===fixture?'video':'queue';
 console.log('PASS Chrome '+suite+':',result.result.value);
 console.log('UI_ASSERT '+JSON.stringify({suite,result:result.result.value}));
}finally{
 clearTimeout(deadline);if(ws?.readyState===1)ws.send(JSON.stringify({id:9999,method:'Browser.close'}));else browser.kill();
 if(browser.exitCode===null)await once(browser,'exit');ws?.close();await server.close();rmSync(profile,{recursive:true,force:true,maxRetries:3});
}
// Simulate only the native boundary. The real desktop.ts adapters must send
// flat account/root parameters. Like preview_ref, the key does not include root.
function previewIPC(){
 const stats={reads:0,writes:0,plans:0,confirmed:0,invalid:0};
 const entries=()=>Object.keys(sessionStorage).filter(id=>id.startsWith('preview:'));
 window.__TAURI_INTERNALS__={invoke:async(command,{account,root,key,value,scope,token,generation,action,peer,manual})=>{
   if(account==='84'&&generation===1){
     if(command==='sync_center'&&root==='simultaneous'&&action==='snapshot'&&peer===null)return {account,root,generation,sequence:1,groups:[]};
     if(command==='cadence_focus'&&manual===false&&[null,'-7','-8'].includes(peer))return;
   }
   const invalid=()=>{stats.invalid++;(stats.invalidCommands??=[]).push(command);throw Error('invalid preview IPC')};
   const roots={'42':['test-root','other'],'43':['test-root'],'test-user':['demo-root'],'84':['simultaneous']};
   if(!roots[account]?.includes(root))return invalid();
   if(command==='preview_cleanup'){
     if(account!=='42'||root!=='test-root'||scope.peer!=='local'||scope.categories.join()!=='cover')return invalid();
     const ids=entries().filter(id=>{const [owner,k]=JSON.parse(id.slice(8));return owner===account&&k.peer===scope.peer&&scope.categories.includes(k.category)});
     const result={count:ids.length,bytes:ids.reduce((n,id)=>n+atob(sessionStorage.getItem(id).split(',')[1]).length,0),busy:0,token:'fixture-confirm'};
     stats.selectedBytes=result.bytes;
     if(token===undefined)stats.plans++;
     else{
       if(!stats.plans||token!==result.token)return invalid();
       stats.confirmed++;ids.forEach(id=>sessionStorage.removeItem(id));
     }
     return result;
   }
   if(command!=='preview_cache'||!key?.peer||!key.resource||key.variant!=='jpeg'||!['photo','cover'].includes(key.category))return invalid();
   const id='preview:'+JSON.stringify([account,key]);
   if(value===undefined)stats.reads++;
   else{
     if(!value.startsWith('data:image/jpeg;base64,'))return invalid();
     stats.writes++;sessionStorage.setItem(id,value);
   }
   return sessionStorage.getItem(id);
 }};
 return stats;
}

async function retention(phase,install){
 const {desktop}=await import('/src/desktop.ts');
 const {configurePreviewStore,previewSession}=await import('/src/previewStore.ts');
 const {cache,coverKey}=await import('/src/Cover.tsx');
 const {remember,snapshot}=await import('/src/browseCache.ts');
 const stats=install(),ctx={account:'42',root:'test-root'},warnings=[];
 const check=(ok,label)=>{if(!ok)throw Error(phase+': '+label)};
 const scope=({account,root})=>JSON.stringify([account,root]);
 const register=(workspace=ctx)=>configurePreviewStore({...workspace,onWarning:m=>warnings.push(m)});
 let revoke=register();
 const local=n=>'local-video-v1:'+n.toString(16).padStart(64,'0');
 const snap=n=>JSON.stringify(['browse-v2',ctx.account,ctx.root,String(-n)]);
 const groupList=JSON.stringify(['groups',ctx.account,ctx.root]);
 const jpeg=(n,size=16)=>{
   const canvas=document.createElement('canvas');canvas.width=canvas.height=size;
   const c=canvas.getContext('2d');c.fillStyle=`rgb(${n*5},20,70)`;c.fillRect(0,0,size,size);
   c.fillStyle='white';for(let x=5;x<size;x+=7)c.fillRect(x,0,2,size);
   return canvas.toDataURL('image/jpeg');
 };
 const a=1,b=2,c=3,d=4,small=jpeg(a,4),large=jpeg(d,128);
 check(small.length<jpeg(a).length&&large.length>jpeg(d).length,'invalid size fixture');
 const expected=n=>n===a?small:n===d?large:jpeg(n);
 const write=async(n,value)=>check(await cache(local(n),value)===value,'write '+n);
 const verify=async(n,value)=>check(await cache(local(n))===value,'read '+n);
 const row={peer:'-7',message_id:7,media_id:'document:7',size:100,kind:'video'};
 const remote=workspace=>({peer:row.peer,resource:coverKey(scope(workspace),row),category:'cover',variant:'jpeg'});
 const group=remote(ctx),other={account:'43',root:ctx.root};
 const photo={...group,category:'photo',peer:'local',resource:local(1)};
 const now=Date.now;
 try{
   Date.now=()=>100+(phase==='cold'?0:8*86400000);
   if(phase==='cold'){
     // The historical same-ms access order, shrink and growth now require
     // every other entry to survive. No capacity or age based eviction.
     await write(a,jpeg(a));await write(b,jpeg(b));await verify(a,jpeg(a));await write(c,jpeg(c));
     for(const n of [b,a,c])await verify(n,jpeg(n));
     await write(a,small);await write(d,jpeg(d));
     for(const n of [c,a,b,d])await verify(n,n===a?small:jpeg(n));
     await write(d,large);
     for(const n of [a,b,c,d])await verify(n,expected(n));
     for(let n=5;n<=45;n++)await write(n,expected(n));
     check(await remember(groupList,[{id:row.peer}]),'seed group list');
     for(let n=1;n<=45;n++)check(await remember(snap(n),{n}),'snapshot write');
     check(await previewSession(scope(ctx)).cache(group,jpeg(47))===jpeg(47),'group write');
     check(await previewSession(scope(ctx)).cache(photo,jpeg(48))===jpeg(48),'photo write');
     check(await remember(groupList,[]),'clear group list');
     const sibling={...ctx,root:'other'};
     revoke();revoke=register(sibling);
     check(!previewSession(scope(ctx))&&remote(sibling).resource!==group.resource,'directory identity');
     check(await previewSession(scope(sibling)).cache(remote(sibling))===undefined,'cross-directory hit');
     revoke();revoke=register(other);await verify(a,undefined);await write(a,jpeg(8));
     revoke();revoke=register();
   }
   if(phase==='reopen')check(await remember(snap(46),{n:46}),'write after 8 days');
   const cleared=phase==='cleaned';
   check((await snapshot(groupList))?.value.length===0,'group list restored');
   let frames=0,snapshots=0;
   for(let n=1;n<=45;n++){
     await verify(n,cleared?undefined:expected(n));
     const entry=await snapshot(snap(n));
     check(cleared&&n===1?entry===undefined:entry?.value.n===n&&entry.at===100,'snapshot '+n);
     if(!cleared)frames++;
     if(entry)snapshots++;
   }
   if(phase==='reopen'){
     const selection={peer:'local',categories:['cover']};
     const plan=await desktop.previewCleanup(ctx,selection);
     const bytes=Array.from({length:45},(_,i)=>atob(expected(i+1).split(',')[1]).length).reduce((a,b)=>a+b);
     check(plan.count===45&&plan.bytes===bytes&&!plan.busy&&plan.token&&stats.plans===1&&!stats.confirmed,'cleanup plan');
     for(let n=1;n<=45;n++)await verify(n,expected(n));
     const result=await desktop.previewCleanup(ctx,selection,plan.token);
     check(stats.confirmed===1&&result.count===45&&result.bytes===bytes,'confirmation');
     for(let n=1;n<=45;n++){
       await verify(n,undefined);
       check((await snapshot(snap(n)))?.value.n===n,'preview cleanup deleted snapshot '+n);
     }
     check(await remember(snap(1))&&!await snapshot(snap(1)),'explicit snapshot delete');
   }
   check(await previewSession(scope(ctx)).cache(group)===jpeg(47),'unselected group lost');
   check(await previewSession(scope(ctx)).cache(photo)===jpeg(48),'unselected category lost');
   if(phase!=='cold')check((await snapshot(snap(46)))?.value.n===46,'new snapshot lost');
   revoke();revoke=register(other);await verify(a,jpeg(8));
   check(!warnings.length&&!stats.invalid&&stats.writes===(phase==='cold'?50:0),'unexpected IPC or warning');
   check(stats.confirmed===(phase==='reopen'?1:0)&&stats.plans===stats.confirmed,'unsolicited cleanup');
   return {...stats,framesOnLoad:frames,originalSnapshotsOnLoad:snapshots,isolated:true};
 }finally{Date.now=now;revoke()}
}

async function fixture(install){
 const React=window.React=(await import('/node_modules/.vite/deps/react.js')).default;
 const {createRoot}=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
 const {desktop}=await import('/src/desktop.ts');const {default:Library}=await import('/src/MediaLibrary.tsx');
 const {configurePreviewStore}=await import('/src/previewStore.ts');
 const stats=install();
 const register=()=>configurePreviewStore({account:'test-user',root:'demo-root'});
 let revoke=register();
 // BEGIN WEBVIEW VP8 FIXTURE
 const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
 // Assemble a deterministic one-second WebM without relying on headless MediaRecorder.
 const element=(id,...parts)=>{
   const bytes=parts.flatMap(p=>Array.from(p));
   if(bytes.length>=16383)throw Error('fixture too large');
   return [...id,0x40|(bytes.length>>8),bytes.length&255,...bytes];
 };
 const text=s=>new TextEncoder().encode(s);
 const header=element([26,69,223,163],element([66,130],text('webm')),element([66,135],[2]),element([66,133],[2]));
 const blocks=[];
 const encoder=new VideoEncoder({output:chunk=>{
   const frame=new Uint8Array(chunk.byteLength);chunk.copyTo(frame);
   const t=chunk.timestamp/1000;
   blocks.push(element([163],[129,t>>8,t&255,128],frame));
 },error:e=>console.error(e)});
 encoder.configure({codec:'vp8',width:300,height:150,framerate:10,bitrate:120000,hardwareAcceleration:'prefer-software'});
 for(let i=0;i<10;i++){
   ctx.fillStyle=i%2?'teal':'orange';ctx.fillRect(0,0,300,150);
   const frame=new VideoFrame(canvas,{timestamp:i*100000});encoder.encode(frame,{keyFrame:true});frame.close();
 }
 await encoder.flush();encoder.close();if(blocks.length!==10)throw Error('missing frames');
 const info=element([21,73,169,102],element([42,215,177],[15,66,64]),element([68,137],[68,122,0,0]),element([77,128],text('test')),element([87,65],text('test')));
 const tracks=element([22,84,174,107],element([174],element([215],[1]),element([115,197],[1]),element([131],[1]),element([134],text('V_VP8')),element([224],element([176],[1,44]),element([186],[150]))));
 const cluster=element([31,67,182,117],element([231],[0]),...blocks);
 const chunks=[new Blob([new Uint8Array([...header,...element([24,83,128,103],info,tracks,cluster)])])];
 // END WEBVIEW VP8 FIXTURE
 const urls=[null,URL.createObjectURL(new Blob(chunks,{type:'video/webm'})),URL.createObjectURL(new Blob(['bad'],{type:'video/webm'}))];
 const calls=[],pages=[];
 Object.assign(desktop,{available:()=>true,videoUrl:id=>urls[id===9000?1:3-id],mediaAction:async(id,action)=>calls.push([id,action]),mediaPage:async({before})=>{
   pages.push(before);const id=before?1:2;
   return {more:!before,rows:[{id,peer:'-7',message:id,name:id+'.webm',format:'webm',bytes:1000,finished:1700000000,durationMs:1000,favorite:false}]};
 }});
 document.body.replaceChildren();const root=createRoot(document.body.appendChild(document.createElement('div')));
 function wait(s){return new Promise((ok,fail)=>{const check=()=>{const node=document.querySelector(s);if(node){observer.disconnect();clearTimeout(timer);ok(node)}};const observer=new MutationObserver(check);const timer=setTimeout(()=>{observer.disconnect();fail(Error('missing '+s+' '+JSON.stringify([chunks.map(c=>c.size),Array.from(document.querySelectorAll('.media-video-cover-error'),e=>e.title),document.body.innerText.slice(-80)])))},5500);observer.observe(document.body,{childList:true,subtree:true,attributes:true});check()})}
 async function until(check,label){const end=Date.now()+5500;for(;;){if(check())return;if(Date.now()>end)throw Error('timeout '+label);await new Promise(ok=>setTimeout(ok,20))}}
 await import('/src/Groups.css');
 const {default:GroupFeed,mergePage}=await import('/src/GroupFeed.tsx');
 const {remember}=await import('/src/browseCache.ts');
 const args={root:'demo-root',group:'-7',proxy:'test',formats:['webm'],layout:'{group}/{file}',minBytes:0,maxBytes:8192};
 const scope='test-group';
 let newest=64,offline=false,closed=0;const received=[];
 const poster=canvas.toDataURL('image/jpeg').split(',')[1];
 function page(top,next){return {root:args.root,newest:top,next,rows:Array.from({length:32},(_,i)=>({line:i+1,peer:'-7',message_id:top-i,media_id:'document:'+(top-i),size:1000,poster,path:`-7/${top-i}.webm`,...(top-i===33?{downloadBlocked:'仅浏览',kind:'audio',name:'音轨.opus',path:'-7/33.audio'}:{})}))}}
 const live=page(64,33);
 const gap=mergePage(live,page(120,89));
 if(gap.next!==89||gap.rows.at(-1).message_id!==33)throw Error('gap skipped or old tail lost');
 const overlap=mergePage(gap,{...page(88,57),rows:page(88,57).rows.filter(r=>r.message_id!==60)},89);
 if(overlap.next!==33||overlap.newest!==120||overlap.rows.some(r=>r.message_id===60)||overlap.rows.length!==87||new Set(overlap.rows.map(r=>r.message_id)).size!==87)throw Error('incorrect overlap');
 const sparse=mergePage(gap,{...page(88,52),rows:[]},89);
 if(sparse.next!==33||sparse.rows[32].message_id!==51)throw Error('empty coverage');
 if(mergePage(gap,{...page(88,20),rows:[]},89).next!==20)throw Error('deep overlap cursor');
 for(const next of [89,90,-1,3.5]){
  let stopped=false;try{mergePage(gap,{rows:[],next},89)}catch{stopped=true}
  if(!stopped)throw Error('cursor did not stop '+next);
 }
 const recorded=new Map();
 const annotate=r=>({...r,catalog:{version:r.media_id,remote:'normal',local:'none',versions:1,item:0,category:r.kind??'video'}});
 let cursor=null,gaps=[];
 function commit(batch,next,gap=false){
   for(const r of batch.rows)recorded.set(r.message_id,annotate(r));
   cursor=next;gaps=gap?[{lo:66,hi:next-1}]:[];
   return batch;
 }
 // FeedReady now reads first-index counts independently of the preview cache.
 desktop.search=async(account,root,q)=>{
   if(account!=='test-user'||root!==args.root||q.peer!==args.group||q.includeRemoved||q.category!=='all'||q.limit!==1){
     stats.invalid++;throw Error('unexpected first-index query');
   }
   const all=recorded.size,audio=Number(recorded.has(33));
   return {rows:[...recorded.values()].slice(0,1),counts:{all,video:all-audio,audio,image:0,gif:0,files:0},total:newest,complete:all===newest};
 };
 desktop.preferences=async(account,root,peer)=>{
   if(account!=='test-user'||root!==args.root||peer!==args.group)throw Error('unexpected preference scope');
   // This mixed fixture includes a browse-only audio item (#33).
   return {category:'all',sort:'newest',filenameOnly:false};
 };
 Object.assign(desktop,{mediaGroups:async()=>[],feed:async(account,peer,root,anchor)=>{
   if(account!=='test-user'||peer!==args.group||root!==args.root||anchor)throw Error('unexpected catalog scope');
   const rows=Array.from(recorded.values()).sort((a,b)=>b.message_id-a.message_id);
   return {root,rows,anchor:null,next:cursor,gaps,newest:rows[0]?.message_id,count:rows.length,bytes:1000*rows.length};
 },preview:async({before})=>{if(offline)throw Error('offline');return before?commit(page(before-1,null),null):commit(page(newest,newest-31),recorded.has(1)?null:newest-31)},stream:async(_proxy,_row,close)=>{if(close)closed++;return 9000}});
 const {default:Host}=await import('/src/MediaHost.tsx');
 const workspaceScope=JSON.stringify(['test-user','demo-root']);
 const enqueue=async rows=>{received.push(...rows.map(r=>r.message_id));return {status:'added',count:rows.length,message:'ok'}};
 desktop.covers=async(_proxy,_peer,rows)=>rows.map(()=>poster);
 const show=key=>root.render(React.createElement(Host,{key,scope:workspaceScope,view:'groups',jobs:[],proxy:args.proxy,download:enqueue},React.createElement(GroupFeed,{account:'test-user',scope,args,active:true,busy:false,enqueue})));
 const loaded=n=>until(()=>document.querySelectorAll('.candidate-slot').length>=n,'media count '+n);
 const refreshFeed=()=>wait('.feed-sync button[aria-label="刷新当前群组"]:not(:disabled)');
 show(1);const first=await wait('.candidate-check');first.click();await loaded(32);window.scrollTo(0,document.body.scrollHeight);
 await loaded(64);document.querySelector('.candidate-slot:last-child .candidate-check').click();
 newest=65;(await refreshFeed()).click();await loaded(65);
 (await wait('.candidate-play')).click();const online=await wait('.fp-video[src]');online.muted=true;await online.play();if(!online.videoWidth)throw Error('no decoded preview');
 const {collectionStoreFor}=await import('/src/CollectionStore.ts');
 const store=collectionStoreFor(workspaceScope);await store.load();
 const playerRow={peer:'-7',message_id:65,media_id:'document:65'};
 if(store.favorite(playerRow))throw Error('playback changed favorite');
 await wait('.fp-btn[aria-label="收藏"]');
 document.querySelector('.fp-btn[aria-label="收藏"]').click();
 await wait('.fp-btn[aria-label="取消收藏"]');
 if(!store.favorite(playerRow))throw Error('favorite not persisted in store');
 document.querySelector('.fp-btn[aria-label="取消收藏"]').click();
 await wait('.fp-btn[aria-label="收藏"]');
 if(store.favorite(playerRow))throw Error('favorite still set');
 document.querySelector('.fp-btn-close').click();await wait('body:not(:has(.fp-video))');
 const selectedAnchor=document.querySelector('.candidate-slot:last-child');
 const submitSelected=await wait('.selection-bar button:last-child');submitSelected.click();submitSelected.click();
 await until(()=>received.length===2&&!document.querySelector('.candidate-check:checked'),'one-click group download');
 if(document.querySelector('dialog[open]')||!selectedAnchor.isConnected)throw Error('group download interrupted browsing');
 if(received.join()!=='64,1'||closed!==1)throw Error('selection or release '+JSON.stringify({received,closed}));
 // This offline visit needs a new head check, not the last refresh's 30s result.
 const realNow=Date.now;
 try{
   Date.now=()=>realNow()+30001;
   offline=true;show(2);await wait('[role=alert]');if(document.querySelectorAll('.candidate').length!==65)throw Error('offline cache miss');
 }finally{Date.now=realNow}
 const {createItem,matchesFilter,defaultFilter}=await import('/src/candidateModel.ts');
 const item=createItem({line:1,message_id:123,name:'Original.MP4',path:'1/123.mp4'},0,'test',{favorite:false,local:false,progress:0});
 const matches=query=>matchesFilter(item,{...defaultFilter,query},0);
 if(!matches('original #123')||matches('#12')||matches('wrong #123'))throw Error('original filename or exact message search');
 const blocked=await wait('.candidate-check:disabled');document.querySelector('.cg-select-all').click();
 await until(()=>document.querySelectorAll('.candidate-check:checked').length===64,'skip blocked on select all');
 if(blocked.checked)throw Error('browse-only included');document.querySelector('.cg-select-all').click();
 await until(()=>!document.querySelector('.candidate-check:checked'),'clear eligible selection');
 // A disjoint head must backfill even when the previous history cursor was null.
 const catchUp=[];let finishGap;
 desktop.preview=async({before})=>{
   catchUp.push(before??0);
   if(!before)return commit(page(150,119),119,true);
   if(before===119)return commit({...page(118,87),rows:[]},87,true);
   if(before===87)return new Promise(ok=>{finishGap=()=>ok(commit(page(86,55),null))});
   throw Error('gap skipped '+before);
 };
 const pin=document.querySelectorAll('.candidate-slot')[35];pin.querySelector('.candidate-check').click();
 pin.scrollIntoView({block:'center'});await new Promise(ok=>setTimeout(ok,100));
 const pinY=pin.getBoundingClientRect().top;
 (await refreshFeed()).click();
 await until(()=>!!finishGap,'automatic gap backfill');
 if(!pin.isConnected||!pin.querySelector('.candidate-check').checked||document.querySelectorAll('.candidate-slot').length!==65)throw Error('partial snapshot replaced selection');
 finishGap();await loaded(118);
 if(catchUp.join()!=='0,119,87'||!pin.querySelector('.candidate-check').checked||!pin.isConnected||Math.abs(pin.getBoundingClientRect().top-pinY)>3)throw Error('gap anchor or selection '+JSON.stringify([catchUp,pinY,pin.getBoundingClientRect().top]));
 await refreshFeed();
 await remember(scope);root.render(React.createElement(Library,{path:'test'}));
 await wait('.media-grid[aria-label="已加载 2 项媒体"]');if(pages.join()!=='0,2')throw Error('library cursor '+pages);
 (await wait('.media-play-overlay')).click();const v=await wait('dialog[open] video');v.muted=true;await v.play();if(!v.videoWidth)throw Error('no decoded video');
 document.querySelector('[aria-label="下一个视频"]').click();const fallback=await wait('.media-player-error .mp-primary');if(calls.length)throw Error('automatic fallback');fallback.click();await wait('.media-player-note');if(JSON.stringify(calls)!=='[[1,"open"]]')throw Error('wrong action');document.querySelector('.mp-close').click();await new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)));if(document.querySelector('dialog[open]')||document.body.style.overflow==='hidden')throw Error('dialog not released');
 const queries=[];
 desktop.mediaPage=async f=>{
   queries.push(f);const id=f.before?9:4;
   return {more:!f.before,rows:[{id,peer:'-7',message:id,name:id+'.opus',format:'opus',bytes:321,finished:1234,durationMs:null,favorite:false}]};
 };
 const categories=[...document.querySelectorAll('.media-kind-tab')];
 if(categories.map(b=>b.textContent).join()!=='全部,视频,图片,文件,音频,GIF')throw Error('library categories');
 categories[4].click();await wait('.media-card[data-id="9"]');
 for(const sort of ['oldest','smallest']){
   const select=await wait('.media-sort-select:not(:disabled)');
   select.value=sort;select.dispatchEvent(new Event('change',{bubbles:true}));
   await until(()=>queries.some(q=>q.sort===sort&&q.before===4),'sort '+sort);
   const [first,next]=queries.filter(q=>q.sort===sort);
   if(first.before!==0||first.cursorValue!==undefined||next.cursorValue!==(sort==='oldest'?1234:321)||next.category!=='audio')throw Error('bad cursor '+JSON.stringify(queries));
   await wait('.media-card[data-id="9"]');
   if([...document.querySelectorAll('.media-card[data-id]')].map(c=>c.dataset.id).join()!=='4,9')throw Error('ascending ids dropped');
 }
 // M6：media-need-more 接到宿主，群组浏览按游标追加后续行。
 const rowOf=id=>({line:id,peer:'-7',message_id:id,media_id:'document:'+id,size:1000,poster,path:`-7/${id}.webm`,title:'m'+id,duration:1});
 const moreCalls=[];let releaseFirst;
 desktop.preview=async filter=>{
  moreCalls.push(filter.before);
  if(filter.group!=='-7'||filter.root!=='demo-root')throw Error('wrong preview args '+JSON.stringify({group:filter.group,root:filter.root}));
  if(filter.before===47)return new Promise(ok=>{releaseFirst=()=>ok({root:'demo-root',rows:[46,45,44].map(rowOf),next:43,count:3,bytes:3000})});
  if(filter.before===43)return {root:'demo-root',rows:[42,41].map(rowOf),next:null,count:2,bytes:2000};
  throw Error('unexpected before '+filter.before);
 };
 const makePager=(group='-7',root='demo-root')=>({group,root,fetch:before=>desktop.preview({group,root,text:'',before,proxy:args.proxy,formats:['webm'],minBytes:0,maxBytes:8192,layout:'{group}/{file}'})});
 const {useMedia}=await import('/src/mediaContext.ts');
 const browse={root:args.root,next:47,sort:'default',now:0,filter:defaultFilter};
 function Opener({initial,rows,session}){const media=useMedia();return React.createElement('button',{className:'test-open',onClick:()=>media.open(initial,rows,session)},'open')}
 const hostFor=(key,pager,initial,rows,session)=>root.render(React.createElement(Host,{key,scope:workspaceScope,view:'groups',jobs:[],proxy:args.proxy,download:enqueue,pager},React.createElement(Opener,{initial,rows,session})));
 const initialRows=[50,49,48,47].map(rowOf);
 hostFor('more',makePager(),rowOf(47),initialRows,browse);
 await new Promise(ok=>setTimeout(ok,20));
 (await wait('.test-open')).click();
 await wait('.fp-title');await until(()=>moreCalls.length===1&&!!releaseFirst,'first more');
 if(moreCalls[0]!==47)throw Error('more cursor '+moreCalls);
 window.dispatchEvent(new CustomEvent('media-need-more',{detail:{row:rowOf(47),count:4}}));
 window.dispatchEvent(new CustomEvent('media-need-more',{detail:{row:{...rowOf(47),peer:'-9'},count:4}}));
 window.dispatchEvent(new CustomEvent('media-need-more',{detail:{row:rowOf(47),count:3}}));
 await new Promise(ok=>setTimeout(ok,60));if(moreCalls.length!==1)throw Error('duplicate more '+moreCalls);
 const video=await wait('.fp-video[src]');video.muted=true;await video.play().catch(()=>{});await until(()=>video.currentTime>0.02,'video progressing');video.pause();
 const at=video.currentTime;
 releaseFirst();
 await wait('.fp-items li:nth-child(7)');
 const titles=[...document.querySelectorAll('.fp-item b')].map(node=>node.textContent);
 if(titles.join()!=='m50,m49,m48,m47,m46,m45,m44')throw Error('more rows '+titles);
 if(document.querySelector('.fp-title').textContent!=='m47'||document.querySelector('.fp-item[aria-current="true"] b')?.textContent!=='m47')throw Error('current item moved');
 if(document.querySelector('.fp-list-count').textContent.replace(/\s+/g,' ').trim()!=='4 / 7')throw Error('index/count '+document.querySelector('.fp-list-count').textContent);
 if(document.querySelector('.fp-video')!==video||Math.abs(video.currentTime-at)>.12)throw Error('playback reset '+at+' -> '+video.currentTime);
 (await wait('.fp-items li:nth-child(7) .fp-item')).click();
 await until(()=>moreCalls.length===2,'second more');if(moreCalls[1]!==43)throw Error('next cursor '+moreCalls);
 await wait('.fp-items li:nth-child(9)');await new Promise(ok=>setTimeout(ok,80));
 if(moreCalls.length!==2)throw Error('requested past end '+moreCalls);
 if([...document.querySelectorAll('.fp-item b')].slice(-2).map(node=>node.textContent).join()!=='m42,m41')throw Error('last rows');
 document.querySelector('.fp-btn-close').click();await wait('body:not(:has(.fp-video))');
 window.dispatchEvent(new CustomEvent('media-need-more',{detail:{row:rowOf(41),count:9}}));
 await new Promise(ok=>setTimeout(ok,60));if(moreCalls.length!==2)throw Error('listener leaked after close');
 let stray=0;
 desktop.preview=async()=>{stray++;return {root:'demo-root',rows:initialRows,next:40,count:4,bytes:4000}};
 hostFor('foreign',makePager(),{...rowOf(47),peer:'-8'},initialRows.map(row=>({...row,peer:'-8'})),browse);
 await new Promise(ok=>setTimeout(ok,20));
 (await wait('.test-open')).click();await wait('.fp-title');
 window.dispatchEvent(new CustomEvent('media-need-more',{detail:{row:rowOf(47),count:4}}));
 await new Promise(ok=>setTimeout(ok,60));if(stray)throw Error('foreign source requested '+stray);
 root.render(React.createElement('div'));
 hostFor('none',makePager(),rowOf(47),initialRows);
 await new Promise(ok=>setTimeout(ok,20));
 (await wait('.test-open')).click();await wait('.fp-title');
 window.dispatchEvent(new CustomEvent('media-need-more',{detail:{row:rowOf(50),count:4}}));
 await new Promise(ok=>setTimeout(ok,60));if(stray)throw Error('non-browse requested '+stray);
 hostFor('end',makePager(),rowOf(47),initialRows,{...browse,next:null});
 await new Promise(ok=>setTimeout(ok,20));(await wait('.test-open')).click();await wait('.fp-title');
 await new Promise(ok=>setTimeout(ok,60));if(stray)throw Error('null cursor restarted history');
 root.render(React.createElement('div'));
 hostFor('unmount',makePager(),rowOf(50),initialRows,browse);
 await new Promise(ok=>setTimeout(ok,20));
 (await wait('.test-open')).click();await wait('.fp-title');
 root.render(React.createElement('div'));await new Promise(ok=>setTimeout(ok,50));
 window.dispatchEvent(new CustomEvent('media-need-more',{detail:{row:rowOf(50),count:4}}));
 await new Promise(ok=>setTimeout(ok,60));if(stray)throw Error('listener leaked after unmount');
 hostFor('repeat',makePager(),rowOf(47),initialRows,browse);
 await new Promise(ok=>setTimeout(ok,20));
 (await wait('.test-open')).click();await wait('.fp-title');await until(()=>stray===1,'repeat page');
 await new Promise(ok=>setTimeout(ok,80));if(stray!==1||document.querySelectorAll('.fp-item').length!==4)throw Error('duplicate snapshot page '+stray);
 window.dispatchEvent(new CustomEvent('media-need-more',{detail:{row:rowOf(47),count:4}}));
 await new Promise(ok=>setTimeout(ok,60));if(stray!==1)throw Error('terminal repeat '+stray);
 root.render(React.createElement('div'));
 await wait('body:not(:has(.test-open))');
 // Exercise the real grid opener, including a cursor below the last visible id.
 const {default:Grid}=await import('/src/CandidateGrid.tsx');
 const {saveView,defaultView}=await import('/src/candidateModel.ts');
 const sortedScope='filtered-grid',cursors=[];
 saveView(sortedScope,{...defaultView,sort:'size',filter:{...defaultFilter,kind:'video',query:'m',minDur:'1'}});
 const result={root:args.root,rows:[rowOf(79),rowOf(78),{...rowOf(70),kind:'audio'}],next:65};
 let continueSort;
 const filteredPager={group:args.group,root:args.root,fetch:async before=>{
   cursors.push(before);
   if(before>49)return {root:args.root,rows:[{...rowOf(before-1),kind:'audio'}],next:before-1};
   if(before===49)return new Promise(ok=>{continueSort=()=>ok({root:args.root,rows:[rowOf(48),{...rowOf(47),size:2000},rowOf(47),{...rowOf(46),peer:'-9'},{...rowOf(45),kind:'audio'}],next:null})});
   throw Error('bad filtered cursor '+before);
 }};
 root.render(React.createElement(Host,{key:'filtered',scope:workspaceScope,view:'groups',jobs:[],proxy:args.proxy,download:enqueue,pager:filteredPager},React.createElement(Grid,{group:true,scope:sortedScope,result,busy:false,enqueue})));
 const face=await wait('.cg-face');face.matches=s=>s===':hover';
 const src=Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype,'src');let cors;
 try{
   Object.defineProperty(HTMLMediaElement.prototype,'src',{...src,set(value){cors=this.crossOrigin;src.set.call(this,value)}});
   face.dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));await wait('.cg-face video[src]');
   if(cors!=='anonymous')throw Error('hover CORS not set before src');
   window.dispatchEvent(new Event('media-handoff'));
   if(face.querySelector('video'))throw Error('hover not stopped synchronously');
 }finally{Object.defineProperty(HTMLMediaElement.prototype,'src',src)}
 (await wait('.candidate-play')).click();
 const activeVideo=await wait('.fp-video[src]');activeVideo.muted=true;await activeVideo.play().catch(()=>{});
 await until(()=>activeVideo.currentTime>0.02,'sorted playback');activeVideo.pause();const playAt=activeVideo.currentTime;
 await until(()=>!!continueSort,'filtered continuation after 16 unmatched pages');
 const sort=document.querySelector('.cg-sort');sort.value='reverse';sort.dispatchEvent(new Event('change',{bubbles:true}));
 document.querySelector('.cg-kind-tab').click();await new Promise(ok=>requestAnimationFrame(ok));
 continueSort();await wait('.fp-items li:nth-child(4)');
 const ordered=[...document.querySelectorAll('.fp-item b')].map(el=>el.textContent);
 if(cursors.join()!==Array.from({length:17},(_,n)=>65-n).join()||ordered.join()!=='m47,m79,m78,m48'||document.querySelector('.fp-item[aria-current="true"] b')?.textContent!=='m79'||document.querySelector('.fp-video')!==activeVideo||Math.abs(activeVideo.currentTime-playAt)>.12)throw Error('frozen sort/filter or playback '+JSON.stringify([cursors,ordered]));
 root.render(React.createElement('div'));await wait('body:not(:has(.fp-video))');
 // Repeat keyframe clusters to exercise the real media clock, not a mocked timeupdate.
 const duration=new DataView(new ArrayBuffer(4));duration.setFloat32(0,45000);
 const longInfo=element([21,73,169,102],element([42,215,177],[15,66,64]),element([68,137],new Uint8Array(duration.buffer)),element([77,128],text('test')),element([87,65],text('test')));
 const clusters=Array.from({length:45},(_,i)=>element([31,67,182,117],element([231],[i*1000>>8,i*1000&255]),...blocks));
 const longUrl=URL.createObjectURL(new Blob([new Uint8Array([...header,24,83,128,103,255,...longInfo,...tracks,...clusters.flat()])],{type:'video/webm'}));
 desktop.videoUrl=()=>longUrl;
 // Keep the real queue promise unresolved while navigating to a different
 // group, pausing and opening a remote video. Neither side can wait on the other.
 const {default:Groups}=await import('/src/Groups.tsx');
 const {previewTuning,transferKey}=await import('/src/transfer.ts');
 localStorage.setItem(transferKey,JSON.stringify({files:4,connections:6,unlimited:true,rate:'1.5'}));
 let starts=0, stops=0, groupReads=0, downloadState='waiting', listener;
 const ipc=window.__TAURI_INTERNALS__, invokeBeforeDownloads=ipc.invoke;
 window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(){}};
 ipc.transformCallback=fn=>fn;
 ipc.invoke=async(command,args)=>{
   if(command==='plugin:event|listen'&&['cadence-committed','cadence-cover'].includes(args.event))return 2;
   if(command==='plugin:event|listen'&&args.event==='automatic-progress'){listener=args.handler;return 1}
   if(command==='plugin:event|unlisten')return;
   return invokeBeforeDownloads(command,args);
 };
 const reportProgress=p=>listener({payload:{account:'84',generation:1,root:'simultaneous',...p}});
 const verifiedDialogs=Promise.withResolvers();
 revoke(); // Groups registers its own workspace in its layout effect.
 Object.assign(desktop,{
   folder:async()=>({path:'simultaneous',free:1e12}),subscriptions:async()=>[],
   volume:async()=>({reserveGib:5,status:{allowed:true,warning:false}}),
   tracking:async()=>({generation:1,groups:['-7','-8'].map(peer=>({peer,removed:false,pending:false,permission:'allowed',dialog:{id:peer,title:'group'+peer,kind:'group',protected:false}}))}),
   preferences:async(account,root,peer)=>{
     if(account!=='84'||root!=='simultaneous'||!['-7','-8'].includes(peer))throw Error('incorrect tracked preference scope');
     return {category:'media',sort:'newest',filenameOnly:false};
   },
   dispatch:async()=>({idle:false,queued:0,running:0,cooling:false}),
   manage:async(account,generation,row,action)=>{
     if(account!=='84'||generation!==1||!['-7','-8'].includes(row.peer)||action.kind!=='visit')throw Error('unexpected tracking action');
     return desktop.tracking(account);
   },
   feed:async(account,peer,root)=>{
     if(account!=='84'||root!=='simultaneous'||!['-7','-8'].includes(peer))throw Error('incorrect workspace');
     return {root,rows:[annotate({...rowOf(peer==='-7'?701:801),peer,duration:45})],count:1,bytes:1000,next:null,anchor:null,gaps:[]};
   },
   groups:async()=>{groupReads++;await verifiedDialogs.promise;return {me:{title:'offline'},groups:['-7','-8'].map(id=>({id,kind:'group',title:'group'+id,protected:false}))}},
   queue:async()=>({rows:[{id:1,state:downloadState,peer:'-7',message:1,bytes:321,attempt:0,available:0,path:'sample.webm'}],changed:0}),
   preview:async f=>({root:f.root,rows:[{...rowOf(f.group==='-7'?701:801),peer:f.group,duration:45}],count:1,bytes:1000,next:null}),
   mediaPage:async()=>({rows:[],more:false}),mediaGroups:async()=>[],
   quota:async()=>({daily:1e8,monthly:1e9,start:0,end:0,today:0,month:0,confirmed:0,day:'test',open:true}),
   bot:async()=>({running:false,status:''}),web:async()=>({running:false}),
   stream:async(_proxy,row,close)=>{if(close){stops++;return 0}starts++;return 9000+starts},
 });
 const workspace=view=>root.render(React.createElement(Groups,{user:'84',version:'test',view,proxy:'127.0.0.1:11080',navigate:()=>{}}));
 workspace('groups');(await wait('.group-open:not(:disabled)')).click();
 (await wait('.candidate-play')).click();
 await until(()=>document.body.innerText.includes('当前来源不可用'),'unverified group refused');
 if(starts!==0||document.querySelector('.fp-video[src]'))throw Error('unverified group opened remote');
 document.querySelector('.fp-btn-close').click();await wait('body:not(:has(.fp-video))');
 verifiedDialogs.resolve();
 await until(()=>groupReads===1&&document.querySelector('.group-open')?.innerText.includes('已跟踪')&&!document.querySelector('.cg-meta [aria-label="暂时无法核验远端状态"]'),'online permission established');
 const originalInvoke=window.__TAURI_INTERNALS__.invoke, originalEmbedded=desktop.embeddedVideo;
 await import('/mpv-surface.js');
 await import('/adaptive-buffer.js');
 let nativeAttempts=0;
 {
 desktop.embeddedVideo=()=>true;
 const originalStream=desktop.stream, commands=[];
 let meter, starving=false, closed=0, opens=0;
 desktop.stream=async(_proxy,_row,close,part)=>{
   if(close){closed++;return 0}
   meter=part;return 2**52+1;
 };
 window.__TAURI_INTERNALS__.invoke=async(cmd,args)=>{
   if(cmd==='mpv_open'){opens++;return}
   if(cmd==='mpv_control'){commands.push(args);return}
   if(cmd==='mpv_stop')return;
   if(cmd!=='mpv_frame')return originalInvoke(cmd,args);
   const paused=commands.findLast(c=>c.action==='pause')?.value===1;
   const data=new ArrayBuffer(paused?48:52), view=new DataView(data);
   if(!paused){view.setUint32(0,1,true);view.setUint32(4,1,true);view.setUint32(48,0xff3366cc,true)}
   view.setUint32(32,paused?3:starving?21:1,true);
   view.setFloat64(8,2,true);view.setFloat64(16,45,true);view.setFloat64(24,paused?12:3,true);return data;
 };
 (await wait('.candidate-play')).click();await wait('canvas[data-active=true]');
 meter([1,2000]);await until(()=>commands.some(c=>c.action==='buffer'&&c.value===2),'online buffer policy');
 starving=true;const skip=await wait('.fp-buffering button');
 if(!skip.parentElement.textContent.includes('/ 8 秒'))throw Error('wrong recovery reserve');
 skip.click();await until(()=>commands.some(c=>c.action==='skipBuffer'),'bypass extra wait');
 if(closed||opens!==1||commands.some(c=>c.action==='pause'))throw Error('bypass disrupted stream');
 starving=false;await wait('body:not(:has(.fp-buffering))');
 const screen=document.querySelector('canvas[data-active=true]');
 const pixel=()=>screen.getContext('2d').getImageData(0,0,1,1).data.join();
 const frameBefore=pixel();
 document.querySelector('.fp-transport .fp-btn-primary').click();
 await until(()=>screen.dataset.paused==='true'&&parseFloat(document.querySelector('.fp-seek-loaded')?.style.width)>20,'pause retains frame and grows buffer');
 if(closed||!screen.dataset.active||pixel()!==frameBefore||frameBefore!=='204,102,51,255')throw Error('paused frame lost');
 press(' ');await until(()=>screen.dataset.paused==='false','mpv resume');
 if(opens!==1)throw Error('resume reopened mpv');
 document.querySelector('.fp-btn-close').click();await until(()=>closed===1,'adaptive release');
 desktop.stream=originalStream;
 }
 window.__TAURI_INTERNALS__.invoke=async(cmd,args)=>{
   if(cmd==='mpv_open'){nativeAttempts++;throw Error('fixture missing dll')}
   return originalInvoke(cmd,args);
 };
 (await wait('.candidate-play')).click();const concurrent=await wait('.fp-video[src]');
 concurrent.muted=true;await concurrent.play();await until(()=>concurrent.currentTime>.05,'before queue');
 if(nativeAttempts!==1||document.querySelector('.fp-btn-native,.fp-native,canvas[data-active=true]')||starts!==1||stops!==0)throw Error('automatic native fallback');
 desktop.embeddedVideo=originalEmbedded;window.__TAURI_INTERNALS__.invoke=originalInvoke;
 const beforeQueue=concurrent.currentTime;
 downloadState='downloading';workspace('queue');
 await until(()=>!!listener&&document.querySelector('.qc-name'),'background download visible');
 if(document.querySelector('.queue-primary')||previewTuning().join()!=='6,0')throw Error('unexpected download controls or tuning');
 reportProgress({at:1,bytes:128,total:321,bps:2048,eta:1});
 await until(()=>document.querySelector('.desk-stats b')?.textContent==='2.0 KB/s','active speed');
 reportProgress({at:1,bytes:321,total:321,bps:2048,eta:0});
 await until(()=>document.querySelector('.desk-stats b')?.textContent==='0 B/s'&&document.querySelector('.qc-progress-speed')?.textContent.includes('校验'),'no stale speed on verification');
 await until(()=>!concurrent.paused&&concurrent.currentTime>beforeQueue+.1,'playback continues while downloading');
 if(starts!==1||stops!==0)throw Error('queue disrupted video');
 press(' ');await until(()=>concurrent.paused,'pause while downloading');
 const frozenAt=concurrent.currentTime;
 await new Promise(ok=>setTimeout(ok,300));
 if(stops||!concurrent.hasAttribute('src')||concurrent.readyState<2||concurrent.currentTime!==frozenAt)throw Error('paused video lost');
 press(' ');await until(()=>starts===1&&!concurrent.paused,'resume while downloading');
 workspace('groups');(await wait('.group-entry:nth-child(2) .group-open:not(:disabled)')).click();
 await wait('.group-entry:nth-child(2)[data-active="true"]');
 await wait('.candidate-play[aria-label*="801.webm"]');
 const filterGroups=await wait('.track-actions [aria-label="筛选群组"]');
 if(filterGroups.nextElementSibling?.ariaLabel!=='添加群组'||document.querySelector('.group-column .account-card,.group-column .column-foot')||!document.querySelector('.group-column > .sync-center:last-child'))throw Error('group rail placement');
 filterGroups.click();const groupInput=await wait('[aria-label="筛选已跟踪群组"]');
 function filterNames(text){Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(groupInput,text);groupInput.dispatchEvent(new Event('input',{bubbles:true}))}
 filterNames('unmatched-fixture-group');await until(()=>!document.querySelector('.group-list .group-open'),'filter groups');
 filterNames('');await wait('.group-list .group-open');filterGroups.click();
 (await wait('.track-actions [aria-label="刷新群组"]:not(:disabled)')).click();await until(()=>groupReads>=2,'group refresh while downloading');
 (await wait('.candidate-play')).click();await until(()=>starts>=2&&document.querySelector('.fp-title')?.textContent==='m801','switch during download');
 const switched=await wait('.fp-video[src]');await until(()=>switched.currentTime>.05,'second video started');
 const beforeEnd=switched.currentTime;downloadState='completed';reportProgress({at:1,done:true,bytes:321,total:321});
 await until(()=>!switched.paused&&switched.currentTime>beforeEnd+.05,'download ended without interrupting playback');
 root.render(React.createElement('div'));await wait('body:not(:has(.fp-video))');
 revoke=register();
 localStorage.removeItem(transferKey);
 const clockOpens=[];
 desktop.stream=async(_proxy,row,close)=>{if(close)return 0;clockOpens.push(row.media_id);return 9000};
 const longRow={...rowOf(501),duration:45,variants:[
   {media_id:'document:501',size:1000,width:1920,height:1080},
   {media_id:'document:1501',size:750,width:1280,height:720},
 ]};
 hostFor('clock',undefined,longRow,[longRow,rowOf(502)]);
 (await wait('.test-open')).click();let movie=await wait('.fp-video[src]');
 await until(()=>movie.duration===45,'45s video');
 function press(key,options={},target=document.body){
   return !target.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...options}));
 }
 const input=document.body.appendChild(document.createElement('input'));
 if(press('ArrowRight',{},input)||press('c',{},input))throw Error('input shortcut intercepted');input.remove();
 await movie.play();press(' ');await until(()=>movie.paused,'Space pause');
 (await wait('.fp-chip[aria-label^="播放版本"]')).click();
 await wait('.fp-buttons .fp-menu-quality button');
 const choices=document.querySelectorAll('.fp-menu-quality [role=menuitemradio]');
 if(choices.length!==3||!choices[0].textContent.includes('自动选源')||choices[0].ariaChecked!=='true')throw Error('multi-quality options');
 Array.from(document.querySelectorAll('.fp-menu-quality button')).find(b=>b.textContent.includes('720')).click();
 await wait('.fp-chip[aria-label*="手选 720"]');
 movie=await wait('.fp-video[src]');
 await until(()=>movie.readyState>=2&&movie.paused,'paused quality frame');
 press('f');await wait('.fp-btn[aria-label="退出全屏"]');
 for(const [key,shiftKey,expected] of [['ArrowRight',false,5],['ArrowRight',true,35],['ArrowLeft',true,5],['ArrowLeft',false,0]]){
   if(!press(key,{shiftKey})||!movie.hasAttribute('src')||!movie.paused)throw Error('paused seek lost source or resumed');
   await until(()=>document.querySelector('.fp-time')?.textContent===`0:${String(expected).padStart(2,'0')}`,'paused seek '+expected);
 }
 const modes=new Set();for(let i=0;i<5;i++){
   const label=()=>document.querySelector('.fp-mode-btn').ariaLabel;
   const old=label();modes.add(old);press('r');await until(()=>label()!==old,'cycle mode');
 }
 if(modes.size!==5)throw Error('missing modes');
 press('ArrowRight');await until(()=>document.querySelector('.fp-time')?.textContent==='0:05','resume target');
 press('Escape');await wait('.fp-btn[aria-label="全屏"]');
 if(clockOpens.join()!=='document:501,document:1501'||!movie.paused)throw Error('paused quality switch lost position '+clockOpens);
 press(' ');await until(()=>!movie.paused,'Space resume');
 await until(()=>movie.currentTime>=5&&movie.currentTime<7,'restore paused seek');
 if(clockOpens.join()!=='document:501,document:1501')throw Error('wrong resumed source '+clockOpens);
 const handoffAt=movie.currentTime;window.dispatchEvent(new Event('media-handoff'));
 await until(()=>movie.paused&&!movie.hasAttribute('src'),'handoff detached network stream');
 press(' ');await until(()=>!movie.paused&&Math.abs(movie.currentTime-handoffAt)<1,'handoff resume point');
 press(']');await until(()=>movie.playbackRate>1,'faster');press('[');await until(()=>movie.playbackRate===1,'normal');
 await new Promise(ok=>setTimeout(ok,8000));if(store.position(longRow))throw Error('early history');
 await new Promise(ok=>setTimeout(ok,4000));movie.pause();await until(()=>store.position(longRow)>=10,'record after ten seconds');
 await store.flush();const {CollectionStore}=await import('/src/CollectionStore.ts');
 const reopened=new CollectionStore(workspaceScope);await reopened.load();
 if(!(reopened.position(longRow)>=10))throw Error('history missing after reopen');
 press('ArrowRight',{ctrlKey:true});await until(()=>document.querySelector('.fp-title')?.textContent==='m502','Ctrl next');
 press('ArrowLeft',{ctrlKey:true});await until(()=>document.querySelector('.fp-title')?.textContent==='m501','Ctrl previous');
 for(const [mode,start,end,stop] of [['单播',0,0,true],['顺序',0,1,false],['顺序',1,1,true],['单循环',0,0,false],['列表循环',1,0,false],['随机',0,1,false]]){
   root.render(React.createElement('div'));await wait('body:not(:has(.test-open))');
   const list=[rowOf(701),rowOf(702)];hostFor(mode+start,undefined,list[start],list);
   (await wait('.test-open')).click();const clip=await wait('.fp-video[src]');
   await until(()=>clip.duration===45&&!clip.paused,'start '+mode);
   const label=()=>document.querySelector('.fp-mode-btn').ariaLabel;
   for(let i=0;i<5&&label()!=='播放模式：'+mode;i++){
     const old=label();press('r');await until(()=>label()!==old,'mode '+mode);
   }
   if(label()!=='播放模式：'+mode)throw Error('wrong mode '+label());
   let ended=false;clip.addEventListener('ended',()=>{ended=true},{once:true});clip.currentTime=44.8;
   await until(()=>ended,'natural end '+mode);
   await until(()=>{
     const active=document.querySelector('.fp-video');
     return document.querySelector('.fp-title')?.textContent==='m'+(701+end)&&active&&
       (stop?active.paused&&!active.hasAttribute('src'):!active.paused&&active.currentTime>0&&active.currentTime<3);
   },'after end '+mode+start);
 }
 root.render(React.createElement('div'));await wait('body:not(:has(.test-open))');
 const photos=[810,811,812,813,814,815].map(id=>({...rowOf(id),kind:'photo',path:id+'.jpg',media_id:'photo:'+id}));
 photos[4]={...rowOf(814),kind:'video'};
 const requests=[],beforeWarm=clockOpens.length,beforeDownloads=received.length;
 const savedCovers=desktop.covers,savedCache=desktop.previewCache;
 desktop.previewCache=async()=>null;
 desktop.covers=async(_proxy,_peer,items,idle)=>items.map(r=>{requests.push([r.message_id,!!idle]);return poster});
 hostFor('viewer-warm',undefined,photos[1],photos);
 (await wait('.test-open')).click();
 await until(()=>document.querySelector('.fp-image')?.naturalWidth>0,'uncached viewer image');
 for(let i=0;i<5&&document.querySelector('.fp-mode-btn').ariaLabel!=='播放模式：顺序';i++){
   const old=document.querySelector('.fp-mode-btn').ariaLabel;press('r');
   await until(()=>document.querySelector('.fp-mode-btn').ariaLabel!==old,'select order for warm');
 }
 const warmed=()=>requests.filter(r=>r[1]).map(r=>r[0]).join();
 await until(()=>warmed()==='812,810','initial neighbors');requests.length=0;
 press('ArrowRight');await until(()=>warmed()==='813,814,815,811','forward warm');requests.length=0;
 press('ArrowLeft');await until(()=>warmed()==='810,812','backward warm');
 if(clockOpens.length!==beforeWarm||received.length!==beforeDownloads||!document.querySelector('.fp-root[data-paused=true]'))throw Error('prefetch started playback or download');
 desktop.covers=savedCovers;desktop.previewCache=savedCache;
 URL.revokeObjectURL(longUrl);
 root.unmount();revoke();
 if(stats.invalid||!stats.reads||stats.plans||stats.confirmed)throw Error('unexpected preview IPC '+JSON.stringify(stats));
 return 'concurrent queue/playback, 4 files unlimited, pause/resume, group switch and refresh, group gap backfill, scroll, selection, offline cache, library auto-fill, VP8 playback, fallback, close, frozen pagination, hover, retention and explicit cleanup, shortcuts, five modes, 12s watch history reload';
}
