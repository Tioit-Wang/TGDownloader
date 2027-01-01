// Opt-in, bounded Desktop/WebView2 benchmark. The native bridge enforces
// access and server waits; only anonymous timings and counts leave the WebView.
export default async function run({read,until,click,q,passed,check,setStage,limited}){
 const groups=[process.env.TGD_COVER_TEST_GROUP,process.env.TGD_COVER_PHOTO_GROUP];
 const verify=process.argv.includes('--bench-verify');
 const plan=verify?[[0,72,24,8],[1,0,32,8]]:
  [[0,0,8,8],...[2,4,5,8,8,5,4,2].map((lanes,i)=>[0,8+i*8,8,lanes])];
 setStage('isolate benchmark from feed prefetch');
 await click(q('.desk-rail [aria-label="搜索"]'));
 await until(()=>read(`!!document.querySelector('.search-page .ms-empty')`));
 await read('window.benchSeen=new Set();true');
 for(const [i,[group,offset,count,lanes]] of plan.entries()){
  setStage('cover benchmark '+(i+1));
  check(!limited());
  const args=JSON.stringify({name:groups[group],photo:!!group,offset,count,lanes});
  await read(`(()=>{window.benchResult=null;(${probe.toString()})(${args}).then(v=>window.benchResult=v,()=>window.benchResult={stop:'native'});return true})()`);
  const result=await until(()=>read('window.benchResult'),125000);
  console.log('COVER_BENCH',JSON.stringify({sample:i+1,kind:group?'photo':'video',lanes,count,...result}));
  check(!result.stop&&result.received===count&&result.decoded+result.missing===count&&result.decoded>=count*.875&&!limited());
 }
 check(await read(`window.benchSeen.size===${plan.reduce((n,p)=>n+p[2],0)}`));
 await read('delete window.benchSeen;delete window.benchResult;true');
 passed('bounded distinct covers, no account wait');
}

async function probe({name,photo,offset,count,lanes}){
 const ipc=window.__TAURI_INTERNALS__,invoke=(cmd,args)=>ipc.invoke(cmd,args);
 const {user:account,proxy}=await invoke('login_state');
 const {groups}=await invoke('tracking_list',{account});
 const found=groups.filter(g=>!g.removed&&g.dialog.title?.replace(/[\p{Cf}\s]/gu,'').includes(name));
 if(found.length!==1||found[0].permission!=='allowed'||found[0].dialog.protected!==false||found[0].accessStatus)return {stop:'scope'};
 const peer=found[0].peer,root=(await invoke('pick_root',{restore:true})).path;
 const {rows,cooling}=await invoke('catalog_feed',{account,peer,root});
 if(cooling||await invoke('comparison_wait',{account,root})!==0)return {stop:'cooldown'};
 const blocked=new Set(JSON.parse(localStorage.getItem('workbench-blocks-v1:'+account)||'[]'));
 const distinct=new Map();
 for(const r of rows){
  if(r.peer!==peer||!r.message_id||r.downloadBlocked||r.catalog?.historical||!['normal','replaced'].includes(r.catalog?.remote)||!r.size||blocked.has(r.media_id)||r.variants?.some(v=>blocked.has(v.media_id)))continue;
  if(r.kind!==(photo?'photo':'video')||!r.media_id?.startsWith(photo?'photo:':'document:'))continue;
  if(!distinct.has(r.media_id))distinct.set(r.media_id,r);
 }
 const choices=Array.from(distinct.values()).slice(offset,offset+count).map(r=>({message_id:r.message_id,media_id:r.media_id,size:r.size,
  ...(photo?{identity:{item:r.catalog.item,version:r.catalog.version},photo:{mode:'balanced',width:320,height:240,dpr:1,fullKiB:0}}:{})}));
 if(choices.length!==count||choices.some(c=>window.benchSeen.has(c.media_id)))return {stop:'insufficient',eligible:distinct.size};
 for(const c of choices)window.benchSeen.add(c.media_id);
 const started=performance.now(),now=()=>Math.round(performance.now()-started),seen=new Set(),images=[],times=[];
 let malformed=false,bytes=0,missing=0,finish;
 const ready=new Promise(resolve=>{finish=resolve});
 const callback=ipc.transformCallback(event=>{
  if(event.end)return;
  const {index,value}=event.message;
  if(!Number.isInteger(index)||index<0||index>=count||seen.has(index)){malformed=true;return}
  seen.add(index);
  const data=typeof value==='string'?value:value?.temporary;
  if(data?.startsWith('/9j/')){
   bytes+=atob(data).length;
   const img=new Image();img.src='data:image/jpeg;base64,'+data;
   images.push(img.decode().then(()=>{if(img.naturalWidth>0)times.push(now());else malformed=true},()=>{malformed=true}));
  }else missing++;
  if(seen.size===count)finish();
 });
 try{
  const result=await invoke('media_covers',{peer,proxy,choices,small:!photo,token:`bench-${lanes}-${crypto.randomUUID()}`,stream:'__CHANNEL__:'+callback});
  if(result.error||result.streamed!==count)return {stop:'partial',received:seen.size};
  let timer;
  try{await Promise.race([ready,new Promise(resolve=>{timer=setTimeout(resolve,8000)})])}finally{clearTimeout(timer)}
  await Promise.all(images);
  const elapsed=now(),wait=await invoke('comparison_wait',{account,root});
  return {received:seen.size,decoded:times.length,missing,bytes,first:times[0],p50:times[Math.ceil(times.length*.5)-1],p95:times[Math.ceil(times.length*.95)-1],elapsed,
   ...(wait?{stop:'cooldown'}:malformed||seen.size!==count?{stop:'invalid'}:{})};
 }catch(e){return {stop:/平台等待|冷却/.test(String(e))?'cooldown':/核验|权限/.test(String(e))?'verification':'request',received:seen.size}}
 finally{ipc.unregisterCallback(callback)}
}
