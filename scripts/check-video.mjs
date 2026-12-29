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
const server=await createServer({configFile:false,optimizeDeps:{entries:['src/main.tsx']},esbuild:{jsx:'automatic'},server:{host:'127.0.0.1',port:0,watch:null,hmr:false}});
await server.listen();
const browser=spawn(exe,['--headless=new','--disable-background-networking','--no-first-run','--disable-extensions','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:['ignore','ignore','pipe']});
let ws;
const deadline=setTimeout(()=>{browser.kill();process.exit(1)},50000);
try{
 const port=await new Promise((ok,fail)=>{let log='';browser.stderr.on('data',b=>{log+=b;const m=log.match(/DevTools listening on ws:\/\/127.0.0.1:(\d+)/);if(m)ok(m[1])});browser.once('exit',()=>fail(Error('Chrome exited')))});
 const page=await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`,{method:'PUT'})).json();
 ws=new WebSocket(page.webSocketDebuggerUrl);await once(ws,'open');let id=0;
 const send=(method,params={})=>new Promise((resolve,reject)=>{const key=++id;function read(e){const m=JSON.parse(e.data);if(m.id===key){ws.removeEventListener('message',read);if(m.error)reject(Error(m.error.message));else resolve(m.result)}}ws.addEventListener('message',read);ws.send(JSON.stringify({id:key,method,params}))});
 await send('Page.enable');
 const loaded=new Promise(ok=>ws.addEventListener('message',e=>{if(JSON.parse(e.data).method==='Page.loadEventFired')ok()}));
 await send('Page.navigate',{url:server.resolvedUrls.local[0]+'src/desktop.ts?raw'});await loaded;
 const test=process.argv.includes('--queue')?(await import('./queue-fixture.mjs')).default:fixture;
 const result=await send('Runtime.evaluate',{awaitPromise:true,userGesture:true,returnByValue:true,expression:`(${test.toString()})()`});
 assert(!result.exceptionDetails,result.exceptionDetails?.exception?.description||'browser error');
 console.log(test===fixture?'PASS Chrome synthetic silent WebM:':'PASS Chrome queue:',result.result.value);
}finally{
 clearTimeout(deadline);if(ws?.readyState===1)ws.send(JSON.stringify({id:9999,method:'Browser.close'}));else browser.kill();
 if(browser.exitCode===null)await once(browser,'exit');ws?.close();await server.close();rmSync(profile,{recursive:true,force:true,maxRetries:3});
}
async function fixture(){
 const React=window.React=(await import('/node_modules/.vite/deps/react.js')).default;
 const {createRoot}=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
 const {desktop}=await import('/src/desktop.ts');const {default:Library}=await import('/src/MediaLibrary.tsx');
 const {cache}=await import('/src/Cover.tsx');
 const now=Date.now;
 try {
   Date.now=()=>100;
   const access=(key,value)=>cache(key,value,8);
   await access('a','aa');await access('b','bb');await access('a');await access('c','cc');
   if(await access('b')!==undefined||await access('a')!=='aa')throw Error('same-ms LRU eviction');
   await access('a','a');await access('d','d');
   if(await access('c')!=='cc')throw Error('replacement size overcounted');
   await access('d','dddd');
   if(await access('a')||await access('c')||await access('d')!=='dddd')throw Error('multi-row eviction');
 } finally {Date.now=now}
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
 Object.assign(desktop,{mediaGroups:async()=>[],preview:async({before})=>{if(offline)throw Error('offline');return before?page(before-1,null):page(newest,newest-31)},stream:async(_proxy,_row,close)=>{if(close)closed++;return 9000}});
 const {default:Host}=await import('/src/MediaHost.tsx');
 const workspaceScope=JSON.stringify(['test-user','demo-root']);
 const enqueue=async rows=>{received.push(...rows.map(r=>r.message_id));return {status:'added',count:rows.length,message:'ok'}};
 desktop.covers=async(_proxy,_peer,rows)=>rows.map(()=>poster);
 const show=key=>root.render(React.createElement(Host,{key,scope:workspaceScope,view:'groups',jobs:[],proxy:args.proxy,download:enqueue},React.createElement(GroupFeed,{scope,args,active:true,busy:false,enqueue})));
 show(1);const first=await wait('.candidate-check');first.click();await wait('.candidate-slot:nth-child(32)');window.scrollTo(0,document.body.scrollHeight);
 await wait('.candidate-slot:nth-child(64)');document.querySelector('.candidate-slot:last-child .candidate-check').click();
 newest=65;(await wait('.preview-tools button.plain:not(:disabled)')).click();await wait('.candidate-slot:nth-child(65)');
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
 (await wait('.selection-bar button:last-child')).click();(await wait('dialog[open] button:last-child')).click();
 if(received.join()!=='64,1'||closed!==1)throw Error('selection or release '+JSON.stringify({received,closed}));
 offline=true;show(2);await wait('[role=alert]');if(document.querySelectorAll('.candidate').length!==65)throw Error('offline cache miss');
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
   if(!before)return page(150,119);
   if(before===119)return {...page(118,87),rows:[]};
   if(before===87)return new Promise(ok=>{finishGap=()=>ok(page(86,55))});
   throw Error('gap skipped '+before);
 };
 const pin=document.querySelector('.candidate-slot:nth-child(36)');pin.querySelector('.candidate-check').click();
 pin.scrollIntoView({block:'center'});await new Promise(ok=>setTimeout(ok,100));
 const pinY=pin.getBoundingClientRect().top;
 (await wait('.preview-tools button.plain:not(:disabled)')).click();
 await until(()=>!!finishGap,'automatic gap backfill');
 if(!pin.isConnected||!pin.querySelector('.candidate-check').checked||document.querySelectorAll('.candidate-slot').length!==65)throw Error('partial snapshot replaced selection');
 finishGap();await wait('.candidate-slot:nth-child(118)');
 if(catchUp.join()!=='0,119,87'||!pin.querySelector('.candidate-check').checked||!pin.isConnected||Math.abs(pin.getBoundingClientRect().top-pinY)>3)throw Error('gap anchor or selection '+JSON.stringify([catchUp,pinY,pin.getBoundingClientRect().top]));
 await wait('.preview-tools button.plain:not(:disabled)');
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
 let endQueue, starts=0, stops=0, runArgs, groupReads=0;
 Object.assign(desktop,{
   folder:async()=>({path:'simultaneous',free:1e12}),subscriptions:async()=>[],
   groups:async()=>{groupReads++;return {me:{title:'offline'},groups:['-7','-8'].map(id=>({id,kind:'group',title:'group'+id,protected:false}))}},
   queue:async()=>({rows:[{id:1,state:'waiting',peer:'-7',message:1,bytes:321,attempt:0,available:0,path:'sample.webm'}],changed:0}),
   preview:async f=>({root:f.root,rows:[{...rowOf(f.group==='-7'?701:801),peer:f.group,duration:45}],count:1,bytes:1000,next:null}),
   mediaPage:async()=>({rows:[],more:false}),mediaGroups:async()=>[],
   quota:async()=>({daily:1e8,monthly:1e9,start:0,end:0,today:0,month:0,confirmed:0,day:'test',open:true}),
   bot:async()=>({running:false,status:''}),web:async()=>({running:false}),
   stream:async(_proxy,row,close)=>{if(close){stops++;return 0}starts++;return 9000+starts},
   run:async(_proxy,...args)=>{runArgs=args.slice(0,3);return new Promise(ok=>{endQueue=ok})},
 });
 const workspace=view=>root.render(React.createElement(Groups,{user:'84',version:'test',view,proxy:'127.0.0.1:11080',navigate:()=>{}}));
 workspace('groups');(await wait('.group-open:not(:disabled)')).click();
 (await wait('.candidate-play')).click();const concurrent=await wait('.fp-video[src]');
 concurrent.muted=true;await concurrent.play();await until(()=>concurrent.currentTime>.05,'before queue');
 const beforeQueue=concurrent.currentTime;
 workspace('queue');(await wait('.queue-primary:not(:disabled)')).click();
 await until(()=>!!endQueue&&document.querySelector('.queue-running'),'queue pending');
 if(runArgs.join()!=='4,6,0'||previewTuning().join()!=='6,0')throw Error('inconsistent tuning '+runArgs);
 await until(()=>!concurrent.paused&&concurrent.currentTime>beforeQueue+.1,'playback continues while downloading');
 if(starts!==1||stops!==0)throw Error('queue disrupted video');
 press(' ');await until(()=>stops===1&&!concurrent.hasAttribute('src'),'pause while downloading');
 press(' ');await until(()=>starts===2&&!concurrent.paused,'resume while downloading');
 workspace('groups');(await wait('.group-entry:nth-child(2) .group-open:not(:disabled)')).click();
 await wait('.group-entry:nth-child(2)[data-active="true"]');
 await wait('.candidate-play[aria-label*="801.webm"]');
 (await wait('.column-foot button:not(:disabled)')).click();await until(()=>groupReads>=2,'group refresh while downloading');
 (await wait('.candidate-play')).click();await until(()=>starts>=3&&document.querySelector('.fp-title')?.textContent==='m801','switch during queue');
 const switched=await wait('.fp-video[src]');await until(()=>switched.currentTime>.05,'second video started');
 const beforeEnd=switched.currentTime;endQueue(1);await until(()=>!document.querySelector('.queue-running')&&!switched.paused&&switched.currentTime>beforeEnd+.05,'queue ended without interrupting playback');
 root.render(React.createElement('div'));await wait('body:not(:has(.fp-video))');
 localStorage.removeItem(transferKey);
 const clockOpens=[];
 desktop.stream=async(_proxy,row,close)=>{if(close)return 0;clockOpens.push(row.media_id);return 9000};
 const longRow={...rowOf(501),duration:45,variants:[
   {media_id:'document:501',size:1000,width:1920,height:1080},
   {media_id:'document:1501',size:750,width:1280,height:720},
 ]};
 hostFor('clock',undefined,longRow,[longRow,rowOf(502)]);
 (await wait('.test-open')).click();const movie=await wait('.fp-video[src]');
 await until(()=>movie.duration===45,'45s video');
 function press(key,options={},target=document.body){
   return !target.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...options}));
 }
 const input=document.body.appendChild(document.createElement('input'));
 if(press('ArrowRight',{},input)||press('c',{},input))throw Error('input shortcut intercepted');input.remove();
 await movie.play();press(' ');await until(()=>movie.paused,'Space pause');
 (await wait('.fp-chip[aria-label^="播放版本"]')).click();
 await wait('.fp-menu-quality button');
 Array.from(document.querySelectorAll('.fp-menu-quality button')).find(b=>b.textContent.includes('720')).click();
 await wait('.fp-chip[aria-label*="手选 720"]');
 for(const [key,shiftKey,expected] of [['ArrowRight',false,5],['ArrowRight',true,35],['ArrowLeft',true,5],['ArrowLeft',false,0]]){
   if(!press(key,{shiftKey})||movie.hasAttribute('src'))throw Error('paused seek attached source or ignored key');
   await until(()=>document.querySelector('.fp-time')?.textContent===`0:${String(expected).padStart(2,'0')}`,'paused seek '+expected);
 }
 const modes=new Set();for(let i=0;i<5;i++){
   const label=()=>document.querySelector('.fp-mode-btn').ariaLabel;
   const old=label();modes.add(old);press('r');await until(()=>label()!==old,'cycle mode');
 }
 if(modes.size!==5)throw Error('missing modes');
 press('ArrowRight');await until(()=>document.querySelector('.fp-time')?.textContent==='0:05','resume target');
 press('f');await wait('.fp-btn[aria-label="退出全屏"]');press('Escape');await wait('.fp-btn[aria-label="全屏"]');
 if(clockOpens.join()!=='document:501'||movie.hasAttribute('src'))throw Error('paused quality switch fetched data '+clockOpens);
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
 URL.revokeObjectURL(longUrl);
 root.unmount();return 'concurrent queue/playback, 4 files unlimited, pause/resume, group switch and refresh, group gap backfill, scroll, selection, offline cache, library auto-fill, VP8 playback, fallback, close, frozen pagination, hover, LRU, shortcuts, five modes, 12s watch history reload';
}
