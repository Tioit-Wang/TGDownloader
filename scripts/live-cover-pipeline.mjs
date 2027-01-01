// Requires the signed-in opt-in harness. Private values stay inside the WebView.
// Never print raw DOM, identifiers, request arguments, native exceptions or images.
export default async function run({read,until,waitFor,click,button,option,configure,q,summary,passed,check,setStage}) {
 const target=JSON.stringify(process.env.TGD_COVER_TEST_GROUP.trim());
 const match=`(()=>{const list=[...document.querySelectorAll('.tracked-entry .group-open')];
 const matched=list.filter(b=>b.querySelector(':scope > span > b:last-of-type')?.textContent.replace(/^置顶 · /,'').replace(/[\\p{Cf}\\s]/gu,'').includes(${target}));
 return matched.length===1?matched[0]:null})()`;
 const active=`(${match})?.closest('.tracked-entry')?.dataset.active==='true'`;
 setStage('unique target');
 await waitFor(`!!${match}`);
 if(!await read(active))await click(match);
 await until(()=>read(`(${active})&&!!${button('在线去重','.group-feed')}&&!${button('在线去重','.group-feed')}.disabled&&document.querySelectorAll('.group-feed .candidate-slot').length>=2`),35000);
 passed('unique selected group');
 setStage('viewport ready');
 const inspect=`(()=>{const main=document.querySelector('main.desk-pane'),p=main.getBoundingClientRect();
 const visible=[...document.querySelectorAll('.group-feed .cg-face')].filter(el=>{const r=el.getBoundingClientRect();return r.bottom>Math.max(0,p.top)+10&&r.top<Math.min(p.bottom,innerHeight)-10});
 return {visible:visible.length,ready:visible.filter(el=>el.querySelector('img')?.naturalWidth>0).length}})()`;
 const fullViewport=async()=>{const v=await read(inspect);return v.visible>0&&v.ready===v.visible?v:false};
 await until(fullViewport,90000);
 const start=await read(`(()=>{const pane=document.querySelector('main.desk-pane');const el=getComputedStyle(pane).overflowY==='visible'?document.scrollingElement:pane;window.coverScroller=el;return {offset:el.scrollTop,max:el.scrollHeight-el.clientHeight}})()`);
 if(start.max>80){
  setStage('scroll and reverse');
  try{
   const result=await read(`(async()=>{const el=window.coverScroller,origin=el.scrollTop;const sign=el.scrollHeight-el.clientHeight-origin>80?1:-1;for(let i=0;i<4;i++){el.scrollTop+=sign*Math.min(220,el.clientHeight*0.35);await new Promise(r=>requestAnimationFrame(r))}return Math.abs(el.scrollTop-origin)>30})()`);
   check(result);console.log('VIEWPORT',await until(fullViewport,60000));
  }finally{await read(`window.coverScroller.scrollTop=${Number(start.offset)};delete window.coverScroller;true`)}
  console.log('REVERSE',await until(fullViewport,60000));passed('scroll and reverse');
 }
 setStage('comparison preparation');
 check(await read(active));await configure();await click(option('全选（全部时间）'));
 const count=await read(`Number(${summary}.textContent.match(/[0-9]+/)[0])`);
 check(count>=2&&count<=5000);
 await read(`(()=>{const log=console.debug;window.coverChecks=[];
 console.debug=(tag,s,...extra)=>{if(tag==='[comparison-covers]'){try{const r=JSON.parse(s);if(['prepared','checked','waiting','incomplete'].includes(r.phase)){const data={phase:r.phase};for(const k of ['total','ms','remaining','ready','flat','seconds','remote','cacheHit','saved','batches','platformWait','cooldown','network','verify','read','empty','offline'])if(Number.isFinite(r[k]))data[k]=r[k];window.coverChecks.push(data)}}catch{}}log(tag,s,...extra)};
 window.coverEarly=false;window.coverWatch=new MutationObserver(()=>{const p=document.querySelector('.od-summary')?.dataset.phase;if(p&&p!=='done'&&document.querySelector('.od-results section'))window.coverEarly=true});window.coverWatch.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['data-phase']});return true})()`);
 await click(option('开始去重'));await waitFor(q('.od-results'));
 setStage('completed full comparison');
 await until(()=>read(`['incomplete','done'].includes(${summary}?.dataset.phase)`),360000);
 const result=await read(`(()=>{window.coverWatch.disconnect();const phase=document.querySelector('.od-summary')?.dataset.phase;
 const sections=[...document.querySelectorAll('.od-results section')];return {phase,early:window.coverEarly,logs:window.coverChecks,groups:sections.length,valid:sections.every(s=>s.querySelectorAll('article').length>=2),threshold:Number(document.querySelector('.od-dialog input[type=range]')?.value)}})()`);
 console.log('COMPARISON',JSON.stringify({count,...result}));
 check(result.valid&&!result.early&&result.phase==='done'&&result.logs.some(v=>v.phase==='prepared'&&v.remaining===0));
 await click(q('.od-dialog header button'));await waitFor(`!${q('.od-dialog')}`);passed('complete comparison');
 if(!process.argv.includes('--verify-remote'))return;
 // Explicit, bounded check of existing unblocked posters. Keep sampling state
 // inside the WebView; never request a full photo, frame, download or player.
 setStage('native cover stream');check(await read(active));
 await read('window.coverSampled=new Set();true');
 for(const sample of [0,1]){
  await waitFor(`(${active})&&document.querySelectorAll('.group-feed .candidate-slot').length>=16`);
  await read(`(()=>{window.coverProbe=null;(${probe.toString()})(${target},()=>${active}).then(v=>window.coverProbe=v,()=>window.coverProbe={failed:true});return true})()`);
  const stats=await until(()=>read('window.coverProbe'),125000);
  console.log('STREAM',JSON.stringify({sample,...stats}));
  check(!stats.failed&&stats.count===8&&stats.count===stats.streamed&&stats.complete&&stats.ready===stats.count&&stats.first<=stats.elapsed);
 }
 check(await read('window.coverSampled.size===16'));await read('delete window.coverSampled');
 passed('bounded real JPEG streams');
}

async function probe(name,isActive){
 const ipc=window.__TAURI_INTERNALS__,invoke=(cmd,args)=>ipc.invoke(cmd,args);
 const {user:account,proxy}=await invoke('login_state');
 const {groups}=await invoke('tracking_list',{account});
 const found=groups.filter(g=>!g.removed&&g.dialog.title?.replace(/[\p{Cf}\s]/gu,'').includes(name));
 if(found.length!==1||found[0].permission!=='allowed'||found[0].dialog.protected)return {failed:true,scope:true};
 const peer=found[0].peer,root=(await invoke('pick_root',{restore:true})).path;
 const {rows,cooling}=await invoke('catalog_feed',{account,root,peer});
 if(cooling)return {failed:true,cooling:true};
 // An index refresh can temporarily unmount cards while catalog_feed resolves.
 // Recheck the active feed after IPC; never substitute undisplayed catalog rows.
 const deadline=performance.now()+12000;
 let displayed,eligible,choices;
 do{
  if(!isActive())return {failed:true,scope:true};
  const blocked=new Set(JSON.parse(localStorage.getItem('workbench-blocks-v1:'+account)||'[]'));
  displayed=new Set([...document.querySelectorAll('.group-feed .candidate-slot')].map(el=>Number(el.dataset.message)));
  eligible=rows.filter(r=>displayed.has(r.message_id)&&!window.coverSampled.has(r.message_id)&&r.peer===peer&&!r.downloadBlocked&&!r.catalog?.historical&&['normal','replaced'].includes(r.catalog?.remote)&&r.size>0&&!blocked.has(r.media_id)&&!r.variants?.some(v=>blocked.has(v.media_id)));
  const videos=eligible.filter(r=>r.kind==='video'&&r.media_id?.startsWith('document:'));
  const photos=eligible.filter(r=>r.kind==='photo'&&r.media_id?.startsWith('photo:'));
  const unique=new Map([...videos,...photos].map(r=>[r.message_id,r]));
  choices=Array.from(unique.values()).slice(0,8).map(r=>({message_id:r.message_id,media_id:r.media_id,size:r.size,
   ...(r.kind==='photo'?{identity:{item:r.catalog.item,version:r.catalog.version},photo:{mode:'balanced',width:320,height:240,dpr:1,fullKiB:0}}:{})}));
  if(choices.length===8)break;
  await new Promise(resolve=>setTimeout(resolve,125));
 }while(performance.now()<deadline);
 if(choices.length!==8)return {failed:true,insufficient:true,eligible:eligible.length,displayed:displayed.size,indexed:rows.length};
 for(const choice of choices)window.coverSampled.add(choice.message_id);
 const start=performance.now(),received=new Set(),images=[];let first,malformed=false;
 let finish;const done=new Promise(resolve=>{finish=resolve});
 const callback=ipc.transformCallback(event=>{
  if(event.end)return; // Large IPC payloads may arrive after the terminal marker.
  const {index,value}=event.message;
  if(!Number.isInteger(index)||index<0||index>=choices.length||received.has(index)){malformed=true;return}
  received.add(index);
  if(typeof value==='string'&&value.startsWith('/9j/')){
   first??=Math.round(performance.now()-start);
   const img=new Image();img.src='data:image/jpeg;base64,'+value;
   images.push(img.decode().then(()=>img.naturalWidth>0,()=>false));
  }
  if(received.size===choices.length)finish();
 });
 try{
  const result=await invoke('media_covers',{peer,proxy,choices,small:true,token:crypto.randomUUID(),stream:'__CHANNEL__:'+callback});
  await Promise.race([done,new Promise(resolve=>setTimeout(resolve,8000))]);
  const ready=(await Promise.all(images)).filter(Boolean).length;
  return {count:choices.length,streamed:result.streamed,complete:!malformed&&!result.error&&received.size===choices.length,ready,first,elapsed:Math.round(performance.now()-start)};
 }catch(e){
  const text=String(e);return {failed:true,category:/平台等待|冷却/.test(text)?'cooldown':/核验/.test(text)?'verification':/权限|禁止/.test(text)?'permission':/账号|跟踪|工作区|范围/.test(text)?'scope':/网络|连接/.test(text)?'network':/引擎/.test(text)?'engine':/读取异常/.test(text)?'delivery':/读取失败/.test(text)?'read':'unknown'};
 }finally{ipc.unregisterCallback(callback)}
}
