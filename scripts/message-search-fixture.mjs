// Isolated browser: actual LinkPreview, MediaHost, message cards, event/IPC adapters and download center.
// The native boundary is simulated here. The WebView2 suite covers actual ingestion and SQLite.
export default async function exerciseMessages(makeVideo){
 const uncaught=[];
 window.addEventListener('error',e=>uncaught.push(e.message));
 window.addEventListener('unhandledrejection',e=>uncaught.push(String(e.reason)));
 const React=window.React=(await import('/node_modules/.vite/deps/react.js')).default;
 const {createRoot}=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
 const {default:Panel}=await import('/src/LinkPreview.tsx');
 const {configurePreviewStore}=await import('/src/previewStore.ts');
 await import('/src/Groups.css');await import('/src/App.css');
 const user='84',directory='search-fixture',peer='-1000000000012';
 const host=document.createElement('main');host.className='desk-pane';
 const shell=document.createElement('div');shell.className='desk';shell.append(host);document.body.replaceChildren(shell);
 const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 const root=createRoot(host,{onUncaughtError:e=>uncaught.push(e.stack)}),checks=[],requests=[],failures=[],submissions=[],locations=[],copies=[],folders=[];
 const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
 const check=(value,label)=>{if(!value)throw Error(label);checks.push(label)};
 const canvas=document.createElement('canvas');canvas.width=128;canvas.height=72;const ctx=canvas.getContext('2d');
 const until=async (condition,label)=>{const end=performance.now()+6000;while(!condition()){if(uncaught.length)throw Error(uncaught[0]);if(performance.now()>end)throw Error(`timeout ${label} / ${failures.join(',')} / ${document.body.innerText.slice(0,140)}`);await wait(15)}};
 ctx.fillStyle='#467c90';ctx.fillRect(0,0,128,72);ctx.fillStyle='#ead692';ctx.fillRect(32,6,45,50);
 const cached=canvas.toDataURL('image/jpeg');
 const movie=await makeVideo(),opened=[],released=[],images=[],lease=2**51+7;
 Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{copies.push(text)}}});
 const photos=Array.from({length:5},(_,i)=>({kind:'photo',name:'图'+i+'.jpg',media_id:'photo:'+(i+1),width:800,height:640}));
 const create=(id,items)=>({key:`post-${id}`,published:1750000500-id,rows:items.map((item,i)=>({
   line:i+1,date:1750000500-id,peer,sourceTitle:'合成测试群',message_id:id+i,removed:false,size:30000,
   catalog:{item:0,local:'none',remote:'normal',versions:1,version:item.media_id,sources:[]},...item}))});
 const video={kind:'video',name:'中文课程.mp4',nameHit:true,media_id:'document:99',duration:125,width:1920,height:1080};
 const album=create(10,[...photos,video]);
 album.rows[1].catalog={...album.rows[1].catalog,local:'available',sources:[photos[1].media_id]};
 album.rows[0].caption='📸'.repeat(310)+'中文内容 <script>not markup</script>';album.rows[0].captionHit=true;
 const single=create(20,[{...video,name:'文件.mp4',referenceHit:true,nameHit:false,matchedName:video.name}]);
 const local=create(30,[{...video,variants:[{media_id:'document:101',width:1920,height:1080,size:42000},{media_id:video.media_id,width:1280,height:720,size:30000}],catalog:{item:0,version:video.media_id,remote:'normal',local:'available',sources:[video.media_id]}}]);
 const blocked=create(40,[{...video,downloadBlocked:'仅浏览'}]);
 const pair=create(50,[video,photos[0]]);
 let nextPage,appendCount=0;
 const change=(el,v)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,v);el.dispatchEvent(new Event('input',{bubbles:true}))};
 const type=value=>change($('.search-page input[type=search]'),value);
 const render=(view='search',revision='r1',trackedCount=1)=>root.render(React.createElement(Panel,{
   user,directory,peers:view==='search'?[peer]:[],generation:1,enabled:true,proxy:'127.0.0.1:1',busy:false,setBusy:()=>{},
   trackedCount,searchRevision:revision,view,category:'下载规则',locate:r=>locations.push(r.message_id),
   settings:()=>{},navigate:v=>render(v,revision),
 }));
 const release=configurePreviewStore({account:user,root:directory,searchPeers:new Set([peer])});
 const covers=[];
 let oldResolve,reads=0,failNext=false,jobList=[],listReads=0;
 window.isTauri=true;window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(){}};
 window.__TAURI_INTERNALS__={transformCallback:()=>1,unregisterCallback(){},convertFileSrc:(id,scheme)=>{
   if(scheme!=='tgdvideo'||![9000,lease].includes(Number(id)))failures.push('invalid stream');return movie;
 },invoke:async(cmd,args={})=>{
   if(cmd==='media_covers'){
     if(args.peer!==peer||args.choices.some(c=>c.message_id===40)||JSON.stringify(args).includes('中文'))failures.push('cover scope');
     covers.push(args.choices.length);return args.choices.map(()=>({temporary:cached.split(',')[1]}));
   }
   if(cmd==='report_playback')return;
   if(cmd==='preview_video'){
     if(args.close!=null){released.push(args.close);return}
     if(args.peer!==peer||args.media!==video.media_id||args.proxy!=='127.0.0.1:1')failures.push('invalid remote');
     opened.push(args.message);return 9000;
   }
   if(cmd==='catalog_local'||cmd==='catalog_image'){
     if(args.account!==user||args.root!==directory||args.peer!==peer||args.file.key.item!==0||args.file.version!==args.file.source)failures.push('invalid local');
     if(cmd==='catalog_image'){images.push(args.file.key.message);return cached}
     opened.push(`local:${args.file.key.message}`);return lease;
   }
   if(cmd==='catalog_release'){released.push(args.id);return}
   if(cmd.startsWith('plugin:event|'))return 1;
   if(cmd==='download_quota')return {daily:100,monthly:100,start:0,end:0,today:0,month:0,confirmed:0,day:'test',open:true};
   if(cmd==='queue_action'&&args.action==='list'){listReads++;return {rows:jobList,changed:0}}
   if(cmd==='media_page')return {rows:[],more:false};
   if(cmd==='catalog_search'){
     const q=args.query;requests.push(q);
     if(args.account!==user||args.root!==directory||!q.messages||q.limit!==24||q.includeRemoved)failures.push('query scope');
     const posts=structuredClone([album,single,local,blocked]);
     const page={posts,rows:[],after:null,counts:{all:4},matched:4,complete:false,total:null};
     if(q.text==='size')return {...page,posts:[single,pair,create(60,[photos[1]])],matched:3};
     if(q.text==='append'){
       if(!q.after)return {...page,posts:[single],after:{id:20,rank:1}};
       appendCount++;return new Promise(resolve=>{nextPage=()=>resolve({...page,posts:[single,pair]})});
     }
     if(q.text==='stuck')return {...page,posts:q.after?[pair]:[single],after:{id:20,rank:1}};
     if(q.text==='late')return new Promise(resolve=>{oldResolve=()=>resolve({...page,posts:[],matched:0})});
     if(failNext){failNext=false;throw Error('stale')}
     return page;
   }
   if(cmd==='preview_cache'&&args.value===undefined&&args.account===user&&args.root===directory&&args.key.peer===peer){reads++;return cached}
   if(cmd==='catalog_folder'){folders.push(args.file.key.message);return}
   if(cmd==='enqueue_group'){
     if(args.group!==peer||args.root!==directory||args.proxy!=='127.0.0.1:1'||!args.choices.every(c=>Object.keys(c).sort().join()==='media_id,message_id,size'))failures.push('download scope');
     submissions.push(args.choices.map(c=>c.message_id));
     jobList=args.choices.map((c,i)=>({id:i+1,state:'waiting',message:c.message_id,media_id:c.media_id,bytes:c.size,peer,attempt:0,available:0,path:`test${i}.mp4`}));
     await wait(35);return args.choices.length;
   }
   failures.push(cmd);throw Error('unexpected native command');
 }};
 const ready=()=>$('.ms-total')?.dataset.count==='4';
 const choose=async(label,value)=>{const n=requests.length;const el=$(`[aria-label="${label}"]`);el.value=value;el.dispatchEvent(new Event('change',{bubbles:true}));await until(()=>requests.length>n&&ready(),label);return requests.at(-1)};
 const menu=label=>$$('.cg-menu-item').find(el=>el.textContent.includes(label));
 const download=async(selector,ids)=>{
   const n=submissions.length,el=$(selector),anchor=$('.ms-post'),queries=requests.length,before=listReads;
   el.scrollIntoView({block:'center'});await wait(50);const y=host.scrollTop;
   el.click();el.click();
   await until(()=>submissions.length>n&&listReads>before&&!el.disabled,'background submission '+ids.length);
   check(submissions.length===n+1&&submissions[n].join()===ids.join(),'exact selection and one handoff: '+ids.join(','));
   check(anchor.isConnected&&el.isConnected&&!$('#queue-title')?.checkVisibility()&&!$('.ms-notice')&&!$('dialog[open]'),'silent submission stays on the original result');
   check(y>0&&Math.abs(host.scrollTop-y)<2&&requests.length===queries&&$('.ms-input input').value==='中文'&&$('[aria-label="资源状态"]').value==='downloaded','download keeps search position, keyword and filter');
 };
 try{
   render('search','r1',0);await until(()=>$('.ms-empty'),'empty page');
   check($('.ms-empty').textContent.includes('尚未跟踪群组'),'no tracked groups guidance');
   render();await until(()=>$('.ms-empty').textContent.includes('搜索已跟踪群组'),'tracked groups');
   type('    ');await wait(250);check(!requests.length&&!$('.ms-search'),'no lookup on blank input');
   type('quick');await until(()=>$('.ms-results'),'query mounted');$('.ms-input button').click();await wait(250);
   check(!requests.length&&!!$('.ms-empty')&&document.activeElement===$('.ms-input input'),'clear cancels debounce and refocuses input');
   type('late');await until(()=>oldResolve,'first request');type('中文');await until(ready,'newer response');oldResolve();await wait(90);
   check(ready()&&requests.length===2,'late reply ignored');
   window.dispatchEvent(new Event('catalog-committed'));window.dispatchEvent(new Event('catalog-committed'));await wait(230);
   check(ready()&&requests.length===2&&!!$('.ms-refresh'),'background sync does not clear the active result');
   $('.ms-refresh').click();await until(()=>requests.length===3&&ready(),'explicit refresh');
   check(!$('.ms-refresh'),'manual refresh acknowledges pending content');
   check($('.ms-caption mark')?.textContent==='中文'&&!$('.ms-caption script'),'long caption hit and escaping');
   $('.ms-caption button').click();await until(()=>$('.ms-caption button').ariaExpanded==='true','caption expand');
   check($('.ms-caption').textContent.startsWith('📸')&&!$('.ms-caption script'),'emoji preserved on expand');
   check($$('.ms-post')[0].querySelectorAll('.ms-line').length===2&&$$('.ms-post')[0].querySelectorAll('.ms-attachment').length===6,'compact 3 + 3 mosaic');
   await until(()=>$('.ms-face img')?.naturalWidth>0,'real cached image decode');
   check(reads>0&&$$('.ms-attachment[data-hit]')[0].querySelector('.ms-hit').textContent==='文件名命中','cached images and hit badge');
   type('size');await until(()=>$$('.ms-post').length===3,'geometry fixture');
   for(const w of [330,680,980]){
     host.style.cssText=`flex:none;width:${w}px;max-width:none;padding:12px`;await wait(60);
     check(host.scrollWidth<=host.clientWidth+1&&$$('.ms-face').every(el=>el.clientWidth>48&&el.clientHeight>48),'no overflow '+w);
     const [one,left,right,photo]=$$('.ms-face').map(el=>el.getBoundingClientRect());
     check([one,photo,right].every(r=>Math.abs(r.width-left.width)<1&&Math.abs(r.height-left.height)<1)&&one.width>=(w>540?260:140)&&one.height>=102,`equal single and paired media at ${w}: ${one.width}x${one.height} / ${left.width}x${left.height}`);
     const details=$('.ms-file-meta').getBoundingClientRect();check(details.left>=one.right&&details.right<=host.getBoundingClientRect().right,'single actions stay clear '+w);
   }
   host.style.cssText='flex:none;width:680px';document.documentElement.dataset.theme='dark';await wait(40);
   type('append');await until(()=>nextPage,'short viewport auto-fill');
   host.dispatchEvent(new Event('scroll'));window.dispatchEvent(new Event('resize'));await wait(280);
   check(appendCount===1&&!$('.ms-more'),'single in-flight prefetch, no button');
   nextPage();await until(()=>$$('.ms-post').length===2,'overlapping page');
   check(!$('.search-tail')&&$$('.ms-attachment').length===3,'overlap deduplicated without splitting an album');
   nextPage=undefined;type('中文');await until(ready,'reset before race');type('append');await until(()=>nextPage,'delayed append');
   type('中文');await until(ready,'new keyword');nextPage();await wait(250);
   check(ready()&&$$('.ms-post').length===4,'stale auto page cannot replace a new search');
   const beforeStuck=requests.length;type('stuck');await until(()=>$('.ms-results [role=alert]'),'cursor rejected');await wait(300);
   check(requests.length===beforeStuck+2,'unchanged cursor stops automatic loading');
   type('中文');await until(ready,'back to main scenario');
   check(getComputedStyle($('.ms-attachment[data-hit] .ms-face')).outlineWidth==='3px','dark hit outline');
   $('.ms-open').dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));await wait(850);
   check(!opened.length&&!submissions.length&&!failures.length,`hover never opens a stream or downloads: ${JSON.stringify({opened,submissions,failures})}`);
   const close=async()=>{$('.fp-btn-close').click();await until(()=>!$('.fp-btn-close'),'player closed')};
   const play=async el=>{
     el.click();await until(()=>$('.fp-video[src]')?.readyState>=2,'video decoded');
     const v=$('.fp-video');v.muted=true;await v.play();await until(()=>v.currentTime>.03,'media clock');
     $('.fp-btn-primary[aria-label="暂停"]').click();await until(()=>v.paused,'pause button');const t=v.currentTime;await wait(150);ctx.drawImage(v,0,0,128,72);
     check(v.paused&&Math.abs(v.currentTime-t)<.03&&ctx.getImageData(10,10,1,1).data[1]>50,'pause retains decoded frame');
     await close();
   };
   await choose('搜索范围','current');const anchor=$('.ms-post');
   host.scrollTop=220;await wait(60);const y=host.scrollTop,nBefore=requests.length;
   await play($('.ms-attachment[data-hit=name] .ms-open'));
   check(y>0&&Math.abs(host.scrollTop-y)<2&&anchor.isConnected&&requests.length===nBefore&&$('.ms-input input').value==='中文'&&$('[aria-label="搜索范围"]').value==='current','player close retains keyword, filters, results and scroll');
   await play($$('.ms-post')[1].querySelector('.ms-open'));
   const {selectPlayback}=await import('/src/quality.ts');selectPlayback(local.rows[0],local.rows[0].variants[0]);
   await play($$('.ms-post')[2].querySelector('.ms-open'));
   check(opened.join()==='15,20,local:30'&&released.join()===`9000,9000,${lease}`,'exact video references and local-first playback with release');
   $('.ms-open').click();await until(()=>$('.fp-image')?.naturalWidth===128,'photo viewer');await close();
   $$('.ms-open')[1].click();await until(()=>$('.fp-image')?.naturalWidth===128&&images.length,'local viewer');await close();
   check(images.every(id=>id===11),'viewer reads only selected verified local photo');
   $$('.ms-post')[3].querySelector('.ms-open').click();await until(()=>$('.ms-notice')?.textContent.includes('不可播放'),'blocked');
   check(!$('.fp-btn-close')&&opened.length===3&&!submissions.length&&!locations.length,'blocked source, no implicit handoff or navigation');
   await choose('搜索范围','all');
   const first=$('.ms-post');first.querySelector('footer button').click();check(locations[0]===15,'locate exact matching attachment');
   first.querySelectorAll('footer button')[1].click();await until(()=>copies.length===1,'copy post');
   check(copies[0]==='https://t.me/c/12/10','copy message');
   const openMenu=async el=>{el.scrollIntoView({block:'center'});await wait(65);el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:190,clientY:230}));await until(()=>menu('复制链接'),'context menu')};
   await openMenu(first.querySelectorAll('.ms-attachment')[3]);menu('定位到原群').click();await wait(30);
   check(locations.join()==='15,13','attachment menu targets the exact non-hit sibling, not the album match');
   await openMenu(first.querySelector('[data-hit]'));
   check(getComputedStyle($('.cg-menu')).position==='fixed','floating attachment menu');menu('复制链接').click();await wait(30);
   check(copies.at(-1)==='https://t.me/c/12/15','copy exact attachment');
   await openMenu($$('.ms-post')[2].querySelector('.ms-attachment'));menu('打开所在目录').click();await wait(30);check(folders[0]===30,'folder for available file');
   check(!$$('.ms-post')[3].querySelector('.ms-download'),'unsupported file not offered');
   check((await choose('搜索范围','current')).peer===peer,'current group');
   check(!(await choose('搜索范围','all')).peer,'all groups');
   check((await choose('资源状态','downloaded')).status==='downloaded','download status');
   $('.ms-tools details').open=true;
   const [min,max]=document.querySelectorAll('.ms-tools input[type=number]');change(min,'500');change(max,'10');await until(()=>$('.ms-results [role=alert]'),'range validation');
   check($('.ms-results [role=alert]').textContent.includes('范围'),'invalid range rejected');
   change(max,'1500');await until(()=>ready()&&requests.at(-1).maxBytes===1500,'range recovery');check(requests.at(-1).minBytes===500,'valid range forwarded');
   type('词 '.repeat(34));await until(()=>$('.ms-results [role=alert]'),'input limit');check(!$('.ms-post'),'old rows hidden for invalid input');
   failNext=true;type('中文');await until(()=>$('.ms-results [role=alert] button'),'failed search');$('.ms-results [role=alert] button').click();await until(ready,'retry');check(ready(),'retry recovered');
   const n=requests.length;render('search','r2');await until(()=>ready()&&requests.length>n,'scope recheck');check(requests.length===n+1,'revision invalidates results');
   await download('.ms-download-hit',[15]);await download('.ms-download',[10,11,12,13,14,15]);
   const before=listReads;await openMenu($('.ms-attachment'));menu('下载此附件').click();
   await until(()=>listReads>before&&submissions.length===3,'single download in background');
   check(submissions.at(-1).join()==='10'&&ready()&&!$('#queue-title')?.checkVisibility(),'single attachment stays in search');
   render('queue','r2');await until(()=>$('#queue-title')?.checkVisibility()&&$$('.qc-card').length===1,'manual download center visit');
   check(!$('.search-page')&&!$('.ms-post')&&!$('.queue-notice'),'manual visit shows submitted task without a stale notice');
   render('search','r2');await until(ready,'manual return to search');check($('.ms-input input').value==='中文','return keeps keyword');
   check(!failures.length,'no unrelated IPC: '+failures.join(','));return checks;
 }finally{root.unmount();release();URL.revokeObjectURL(movie)}
}
