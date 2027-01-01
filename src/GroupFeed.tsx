import {useBlockedMedia} from './BlockedMedia';
import FeedReady from './FeedReady';
import {target as waterTarget,verifyHead,type Water} from './feedWater';
import {useCallback,useEffect,useRef,useState} from 'react';
import {desktop,type Preview,type Row} from './desktop';
import {SyncAll} from './SyncAll';
import {serialized,warmingHead,mediaActive} from './browseCache';
import CandidateGrid from './CandidateGrid';
import {videoVersions} from './quality';
import {invalid,type SearchSettings} from './ResourceSearch';
import {FeedSync,useFeedNavigation} from './FeedNavigation';
import {FeedCalendar,FeedTimeline} from './FeedTimeline';
import {useReadingFeed} from './useReadingFeed';
import {useMedia} from './mediaContext';
import {collectionStoreFor} from './CollectionStore';

type Args=Parameters<typeof desktop.enqueueGroup>[0];
type Props={rules?:React.ReactNode;verificationScope?:string;visit?:string;account:string;localOnly?:boolean;target?:import('./ResourceSearch').SearchRow;scope:string;args:Args;active:boolean;busy:boolean;queueRunning?:boolean;enqueue:(rows:Row[])=>Promise<import('./desktop').EnqueueResult>};
// While the new head is disjoint, next advances through the gap, not the old tail.
// Keep both original coverage bounds even if some pages contain no visible media.
type FeedWindow=Preview & {gap?:{newest:number;next:Preview['next']}};
export function mergePage(old:FeedWindow|undefined,page:Preview,before?:number):FeedWindow{
 const floor=page.next??0;
 if(!Number.isSafeInteger(floor)||floor<0||(before!=null&&(before!==old?.next||floor>=before)))throw Error('历史游标未推进');
 const prior=old?.gap??{newest:old?.newest??old?.rows[0]?.message_id??old?.next??0,next:old?.next};
 const refreshing=before==null||!!old?.gap;
 const gap=refreshing&&prior.newest>0&&floor>prior.newest?prior:undefined;
 // Replace exactly [floor, before), including deleted/filtered messages, not just returned ids.
 const prefix=before!=null?old!.rows.filter(r=>r.message_id!>=before):[];
 const tail=refreshing&&floor>0?old?.rows.filter(r=>r.message_id!<floor)??[]:[];
 const seen=new Set<number>();
 const rows=[...prefix,...page.rows,...tail].filter(r=>{
  if(!r.message_id||seen.has(r.message_id))return false;
  seen.add(r.message_id);return true;
 });
 const next=refreshing&&!gap&&prior.newest>0&&floor>0&&(prior.next??0)<=floor?prior.next:page.next;
 return {root:page.root,rows,next,...(gap?{gap}:{}),newest:before?old?.newest:page.newest??page.rows[0]?.message_id,count:rows.length,bytes:rows.reduce((n,r)=>n+(r.size??0),0)};
}
type IndexedPage=Awaited<ReturnType<typeof desktop.feed>> & {cooling?:boolean;gaps?:{lo:number;hi:number}[]};
// SQLite exposes an exclusive cursor, with the highest gap before the old tail.
// A null cursor also describes a never-scanned catalog: require actual coverage.
function historyEnd(page:IndexedPage){
 return page.next===null&&!page.gaps?.length&&(page.newest??0)>0;
}
function historyProgress(before:number,page:IndexedPage){
 const next=page.next,gap=page.gaps?.[0];
 if(next==null)return historyEnd(page);
 if(!Number.isSafeInteger(next)||next<=1||gap&&gap.hi+1!==next)return false;
 return next<before||(next>before&&!!gap);
}
function syncStatus(page:IndexedPage){
 return historyEnd(page)?'历史已收全':
  page.gaps?.length?'历史仍有缺口，可继续补充':page.next?'索引已更新，历史未收全':'尚未确认历史范围';
}
function offlineRow(row:Row,denied=false,error=''):Row{
 if(!row.catalog)return row;
 const remote=row.catalog.remote==='deleted'?'deleted':denied||row.catalog.remote==='denied'?'denied':'unknown';
 // Only a transient head failure may retry an independently guarded JPEG.
 const retryCover=error==='网络或引擎连接中断'&&row.kind==='video'&&!row.downloadBlocked&&
  !row.catalog.historical&&remote==='unknown'&&(['normal','replaced'].includes(row.catalog.remote)||row.retryCover===true);
 return {...row,retryCover,downloadBlocked:row.downloadBlocked??(remote==='unknown'?undefined:'远端不可用'),catalog:{...row.catalog,remote}};
}
export default function GroupFeed({rules,verificationScope,visit,account,localOnly,target,scope,args,active,busy,queueRunning=false,enqueue}:Props){
 const {grouped,modes,last,synced}=useFeedNavigation(scope);
 const blocks=useBlockedMedia(account);
 const [refreshing,setRefreshing]=useState(false);
 const [preparing,prepare]=useState(false);
 const enter=useCallback(()=>prepare(false),[]);
 const [water,setWater]=useState<Water>();
 const [cooling,cool]=useState(false);
 const [awake,wake]=useState(0);
 const [checked,check]=useState(false);
 const fill=useRef({revision:'',screen:0,goal:0,batch:0});
 const [data,setData]=useState<IndexedPage>();
 const [loading,setLoading]=useState(false);
 const [query,setQuery]=useState('');
 const [sorted,setSorted]=useState(false);
 const reportQuery=useCallback((key:string,ordered:boolean)=>{setQuery(key);setSorted(ordered)},[]);
 const [savedSettings,setSettings]=useState<SearchSettings>();
 const [preferenceError,setPreferenceError]=useState('');
 // Show the actual chronological context, not an extra copy of the search hit.
 // Temporarily bypass saved restrictions without rewriting the user's filters.
 const [edited,setEdited]=useState<typeof target>();
 const located=target?.peer===args.group&&target!==edited?target:undefined;
 const settings:SearchSettings|undefined=located&&savedSettings?
  {category:'all',sort:'newest',status:'all',filenameOnly:false}:savedSettings;
 const saves=useRef(Promise.resolve());
 useEffect(()=>{
  let live=true;
  void desktop.preferences(account,args.root,args.group,null).then(value=>{if(live)setSettings(value)},()=>{if(live)setPreferenceError('读取群组浏览偏好失败')});
  return ()=>{live=false};
 },[account,args.root,args.group]);
 function updateSettings(patch:Partial<SearchSettings>){
  setEdited(target);
  const next={...settings!,...patch};setSettings(next);setPreferenceError('');
  if(invalid(next))return;
  saves.current=saves.current.then(async()=>{await desktop.preferences(account,args.root,args.group,next)}).catch(()=>setPreferenceError('保存群组浏览偏好失败'));
 }
 const [ready,setReady]=useState(false);
 const [error,setError]=useState('');
 const [status,setStatus]=useState('正在读取本地缓存…');
 const marker=useRef<HTMLDivElement>(null);
 const state=useRef({live:true,pending:false,at:0,failed:undefined as number|undefined});
 const current=useRef<IndexedPage|undefined>(undefined);
 const [gap,setGap]=useState<number>();
 // A newly opened head gap may send us back to the same tail once. Repeating
 // the same redirect without a newer gap would cycle between two cursors.
 const redirects=useRef(new Set<number>());
 const [paused,setPaused]=useState<number>();
 const pendingGap=useRef<number|undefined>(undefined);
 const [localError,setLocalError]=useState('');
 const indexed=!!settings?.status;
 const collection=collectionStoreFor(useMedia().scope);
 const criteria=indexed&&!invalid(settings!)?{...settings,includeRemoved:!!visit||!!localOnly,
  favoriteKeys:settings?.status==='favorite'?collection.favoriteKeys:undefined}:undefined;
 const reading=useReadingFeed({scope:{account,peer:args.group,root:args.root},query:criteria,snapshot:data,active,target:located,
  online:active&&!busy&&!localOnly&&!cooling&&!mediaActive,visit,proxy:args.proxy});
 const latest=()=>{
  const pane=marker.current?.closest('main');
  if(pane){
   if(getComputedStyle(pane).overflowY==='visible')pane.scrollIntoView({block:'start'});
   else pane.scrollTop=0;
  }
  if(indexed&&settings?.sort==='newest')reading.latest();
 };
 const shown=indexed?reading.page:data;
 const localNext=indexed?reading.page?.after:data?.anchor;
 const waterKey=indexed?JSON.stringify(criteria):settings?.category??'media';
 function publish(page:IndexedPage){if(page.cooling)cool(true);current.current=page;setData(page)}
 // A remote page is only a transaction acknowledgement. Display SQLite's sorted
 // results, never a union with potentially stale or permission-filtered wire rows.
 async function readIndex(append?:IndexedPage,minimum=1):Promise<IndexedPage>{
  const rows=append?.rows.slice()??[];
  let anchor=append?.anchor??undefined;
  let result:IndexedPage;
  do{
   result=await desktop.feed(account,args.group,args.root,anchor);
   if(!state.current.live)throw Error('已离开群组');
   if(result.root!==args.root||result.rows.some(r=>r.peer!==args.group||!r.catalog))throw Error('目录或群组已改变');
   if(result.anchor&&(!result.rows.length||JSON.stringify(result.anchor)===JSON.stringify(anchor)))throw Error('本地游标未推进');
   for(const raw of result.rows){
    const row=videoVersions(raw);
    rows.push(localOnly||(append&&error)?offlineRow(row):row);
   }
   anchor=result.anchor??undefined;
  }while(anchor&&rows.length<minimum);
  const unique=[...new Map(rows.map(r=>[`${r.message_id}:${r.catalog?.item}`,r])).values()];
  return {...result,rows:unique,count:unique.length,bytes:unique.reduce((n,r)=>n+(r.size??0),0)};
 }
 const [syncVersion,setSyncVersion]=useState(0);
 const observedSync=useRef(0);
 useEffect(()=>{
  const committed=(event:Event)=>{
   const detail=(event as CustomEvent<{account?:string;peer:string}>).detail;
   if(detail?.peer===args.group&&(!detail.account||detail.account===account)){
    synced(Date.now());setSyncVersion(n=>n+1);
   }
  };
  window.addEventListener('cadence-committed',committed);
  return ()=>window.removeEventListener('cadence-committed',committed);
 },[account,args.group]);
 useEffect(()=>{
  if(!ready||loading||state.current.pending||observedSync.current===syncVersion)return;
  const s=state.current;
  observedSync.current=syncVersion;s.pending=true;setLoading(true);
  void readIndex(undefined,Math.max(1,current.current?.rows.length??0)).then(page=>{
   if(!s.live)return;
   if(paused!=null&&historyProgress(paused,page))setPaused(undefined);
   setStatus(syncStatus(page));
   publish(page);setLocalError('');
   pendingGap.current=!indexed&&page.gaps?.length?page.next??undefined:undefined;
   setGap(pendingGap.current);
   window.dispatchEvent(new Event('catalog-committed'));
  }).catch(e=>{if(s.live)setLocalError(String(e))}).finally(()=>{s.pending=false;if(s.live)setLoading(false)});
 },[syncVersion,ready,loading]);
 async function moreLocal(){
  const s=state.current,previous=current.current;
  if(!previous?.anchor||s.pending||!s.live||!allowed.current)return;
  s.pending=true;setLoading(true);setLocalError('');
  try{const next=await readIndex(previous);if(s.live)publish(next)}
  catch(e){if(s.live)setLocalError(String(e))}
  finally{s.pending=false;if(s.live)setLoading(false)}
 }
 const allowed=useRef(false);
 allowed.current=active&&!busy;
 useEffect(()=>{
  const s=state.current;s.live=true;
  let valid=true;
  // Wait for the persisted query and grid layout before applying any position.
  void readIndex().then(snapshot=>{
   if(!valid)return;
   cool(!!snapshot.cooling);
   prepare(!localOnly&&!snapshot.rows.length&&!snapshot.newest&&!snapshot.cooling);
   publish(snapshot);setStatus(localOnly?'仅本地 · 远端尚不可用':snapshot.rows.length?'本地索引':'等待同步');
  }).catch(e=>{if(valid)setError(String(e))}).finally(()=>{if(valid)setReady(true)});
  return ()=>{valid=false;s.live=false};
 },[scope]);
 async function load(before?:number,force=false){
  const s=state.current;
  const canRead=()=>s.live&&allowed.current&&!document.hidden&&!document.querySelector('dialog[open]');
  if(localOnly||cooling||!canRead()||s.pending)return;
  if(!force&&!indexed&&pendingGap.current!=null)before=pendingGap.current;
  else if(before!=null&&before!==(indexed?shown?.next:current.current?.next))return;
  s.pending=true;setLoading(true);setError('');setPaused(undefined);
  if(before==null)setRefreshing(true);
  try{
   let requested=false;
   const start=()=>serialized(async()=>{
    requested=true;
    if(!canRead())return;
    return (before==null&&!visit&&!force?warmingHead(scope,args.proxy):undefined)??desktop.preview({...args,text:'',before},visit,force);
   });
   // A concurrent sync may invalidate the commit ticket. Reconcile once from
   // SQLite rather than guessing the continuation from the wire or retrying it.
   const page=await (before==null?verifyHead(JSON.stringify([account,args.root,args.group,args.proxy,visit,verificationScope]),force,start):start().catch(e=>{
    if(/^(?:Error: )?(?:收录失败或页面已过期|索引已变更)$/.test(String(e)))return null;
    throw e;
   }));
   if(page===undefined){if(s.live&&allowed.current)setTimeout(()=>{if(s.live)wake(n=>n+1)},250);return}
   if(s.live)check(true);
   if(!s.live)return;
   if(page&&(page.root!==args.root||page.rows.some(r=>r.peer!==args.group)))throw Error('目录或群组已改变');
   const previous=current.current;
   const durable=await readIndex(undefined,indexed?1:Math.max(1,(previous?.rows.length??0)+(page?.rows.length??0)));
   if(!s.live)return;
   if(durable.cooling)cool(true);
   if(!durable.next&&!durable.anchor&&!durable.rows.length)enter();
   s.at=Date.now();
   if(requested&&before==null&&page&&!durable.cooling)synced(s.at);
   const redirect=before!=null&&durable.next!=null&&durable.next>before?durable.next:0;
   if(before!=null&&(!historyProgress(before,durable)||redirects.current.has(redirect))){
    // No confirmed scan: preserve the grid, permissions and exact retry cursor.
    setPaused(before);enter();return;
   }
   if(before==null||historyEnd(durable))redirects.current.clear();
   else if(redirect)redirects.current.add(redirect);
   // Persist the partial head immediately, but keep the user's current grid
   // and selection stable until its disjoint ranges become contiguous.
   if(durable.gaps?.length&&durable.next&&!indexed){
    pendingGap.current=durable.next;setGap(durable.next);setStatus('正在补齐新增媒体…');return;
   }
   pendingGap.current=undefined;setGap(undefined);
   publish(durable);setLocalError('');
   window.dispatchEvent(new Event('catalog-committed'));
   setStatus(syncStatus(durable));
  }catch(e){
   if(!s.live)return;
   if(before==null&&/^(?:Error: )?窗口处于后台$/.test(String(e))){
    // A minimized WebView can still be visible to the renderer. Keep the
    // catalog intact and retry on restore, not as a failed access check.
    s.at=0;setStatus('窗口恢复后更新');return;
   }
   s.failed=before;s.at=Date.now();enter();
   if(/平台等待|冷却/.test(String(e))){cool(true);return}
   setError(String(e));
   if(/账号已切换|账号身份不匹配|目录或群组已改变|账号或目录已改变|跟踪状态已变更/.test(String(e))){
    s.failed=undefined;current.current=undefined;setData(undefined);
   }else if(current.current){
    const denied=/禁止保存|无权限|未获访问许可/.test(String(e));
    publish({...current.current,rows:current.current.rows.map(r=>offlineRow(r,denied,String(e)))});
   }
   setStatus(current.current?'显示上次同步内容':'同步未完成');
  }finally{s.pending=false;if(s.live){setLoading(false);setRefreshing(false)}}
 }
 useEffect(()=>{
  if(!active||busy||!ready||localOnly)return;
  let live=true;
  async function refresh(){
   if(document.hidden||mediaActive||state.current.pending)return;
   if(cooling){
    try{
     const snapshot:IndexedPage=await desktop.feed(account,args.group,args.root);
     if(live&&!snapshot.cooling){state.current.at=0;check(false);cool(false)}
    }catch{/* Keep the network closed until a local read succeeds. */}
   }else if(paused==null&&(!state.current.at||Date.now()-state.current.at>=60000)){
    void load(!indexed&&current.current?.gaps?.length?current.current.next??undefined:undefined);
   }
  }
  const resume=()=>{wake(n=>n+1);void refresh()};
  const first=cooling?undefined:setTimeout(refresh,100);
  const timer=setInterval(refresh,cooling?5000:15000);
  document.addEventListener('visibilitychange',resume);
  window.addEventListener('focus',resume);
  window.addEventListener('media-activity',resume);
  document.addEventListener('close',resume,true);
  return ()=>{
   live=false;clearTimeout(first);clearInterval(timer);
   document.removeEventListener('visibilitychange',resume);
   window.removeEventListener('focus',resume);
   window.removeEventListener('media-activity',resume);
   document.removeEventListener('close',resume,true);
  };
 },[active,busy,ready,localOnly,cooling,awake,indexed,paused]);
 const category=settings?.category??'media';
 useEffect(()=>{
  if(!active||busy||loading||!ready||!water||!shown||localError||document.hidden||reading.pending||reading.failure)return;
  if(water.revision!==JSON.stringify([waterKey,query]))return;
  const ahead=water.visible-water.first-water.screen;
  if(fill.current.revision!==water.revision||fill.current.screen!==water.screen){
   const batch=fill.current.revision===water.revision?fill.current.batch:0;
   fill.current={revision:water.revision,screen:water.screen,goal:waterTarget(water),batch};
  }
  const plan=fill.current;
  if(ahead<5*water.screen||water.fast)plan.goal=Math.max(plan.goal,waterTarget(water));
  if(ahead>=plan.goal)plan.goal=0;
  const gapCursor=indexed?undefined:gap??(data?.gaps?.length?data.next:undefined);
  // Non-default order is relative to the local index. A small sorted tail is
  // not permission to walk remote history looking for an earlier/larger item.
  const network=paused==null&&!localOnly&&!error&&!cooling&&!mediaActive&&checked&&(!sorted||!!gapCursor)&&(!indexed||settings?.sort==='newest');
  if(!plan.goal&&!(network&&gapCursor))return;
  const local=localNext&&!(network&&gapCursor);
  const cursor=gapCursor??shown.next;
  if(!local&&(!network||!cursor))return;
  const pause=plan.batch>=3;
  const timer=setTimeout(()=>{
   if(document.hidden||document.querySelector('dialog[open]'))return;
   plan.batch=pause?1:plan.batch+1;
   if(local){if(indexed)reading.more();else void moreLocal()}
   else if(!mediaActive&&cursor)void load(cursor);
  },pause?1500:local?180:350);
  return ()=>clearTimeout(timer);
 },[shown,loading,error,busy,active,query,sorted,waterKey,localError,localOnly,ready,gap,water,cooling,awake,checked,reading.pending,reading.failure,paused]);
 const candidates=indexed?(shown?.rows??[]).map(raw=>{const row=videoVersions(raw);return localOnly||error?offlineRow(row,/禁止保存|无权限|未获访问许可/.test(error),localOnly?'':error):row}):data?.rows.filter(row=>{
  let kind=row.catalog?.category??(row.kind==='photo'?'image':row.kind??'other');
  // Before the intake classifier was added, file rows were stored as other.
  if(kind==='other'||kind==='file'){
   const ext=row.name?.split('.').pop()?.toLowerCase();
   if(ext&&['zip','7z','rar','tar','gz','xz'].includes(ext))kind='archive';
   else if(ext&&['pdf','doc','docx','txt','xlsx','xls','pptx','csv','epub'].includes(ext))kind='document';
   else kind='other';
  }
  const media=['video','image','gif'].includes(kind);
  return category==='all'||(category==='media'?media:category==='files'?!media:kind===category);
 })??[];
 const rows=candidates.filter(blocks.allows);
 const focus=reading.reading?.jump.highlight?reading.reading.jump.target:null;
 const missing=focus&&!rows.some(r=>r.message_id===focus.message&&r.catalog?.item===focus.item);
 return <div className="group-feed">
  <div className="feed-header"><strong>群组媒体</strong>{rules}
   <FeedSync last={last} detail={status} refresh={()=>void load(undefined,true)} disabled={!ready||busy||loading||localOnly||cooling}
    state={localOnly?'仅本地':cooling?'平台等待 · 显示本地索引':paused!=null?'历史补充已暂停':error?'同步失败':refreshing?'正在同步…':''}/>
  </div>
  {preparing&&data&&<FeedReady account={account} root={args.root} peer={args.group} removed={!!visit} rows={data.rows} water={water} enter={enter}/>}
  <div inert={preparing} style={preparing?{visibility:'hidden',pointerEvents:'none'}:{display:'contents'}}>
  {missing&&<p role="status">该媒体已被屏蔽或已不在列表中。</p>}
  {settings&&invalid(settings)&&<p role="alert">请检查大小、分辨率或日期范围</p>}
  {reading.note&&<p role="status">{reading.note}</p>}
  {reading.failure&&<p role="alert">{reading.failure} <button className="soft" onClick={reading.retry}>重试读取</button></p>}
  {preferenceError&&<p role="alert">{preferenceError}</p>}
  {localError&&<p role="alert">{localError} <button className="soft" disabled={busy} onClick={()=>void moreLocal()}>重试读取</button></p>}
  {paused!=null&&<p role="alert">历史未收全，未确认本页已保存。<button className="soft" disabled={busy||loading||cooling||reading.pending} onClick={()=>void load(indexed?shown?.next??undefined:pendingGap.current??current.current?.next??undefined)}>重试</button></p>}
  {paused==null&&(query||category!=='media'&&category!=='all')&&data?.next&&<p role="status">{sorted?'只对本地已收录资源排序，不会扫描全部历史':'本地索引尚未收全，正在按当前条件分批补充'}</p>}
  {error&&<p role="alert">{error} <button className="soft" disabled={busy} onClick={()=>void load(state.current.failed)}>重试</button></p>}
  {settings&&<CandidateGrid group blocks={blocks} reading={reading.reading} scope={scope} category={waterKey} onWater={setWater}
   feed={{settings,update:updateSettings,grouped,modes,locating:!!located,newer:reading.newer,calendar:indexed&&<FeedCalendar {...reading}/>,
    history:!visit&&!localOnly&&<SyncAll account={account} root={args.root} peer={args.group} proxy={args.proxy} disabled={!ready||!active||busy||cooling} committed={()=>setSyncVersion(n=>n+1)}/>}}
   cacheOnly={localOnly||cooling||!active} onQuery={reportQuery} proxy={args.proxy} result={{...shown,rows,count:rows.length,bytes:rows.reduce((n,r)=>n+(r.size??0),0)}} busy={busy||queueRunning} enqueue={indices=>enqueue(indices.map(i=>rows[i]))}/>}
  </div>
  <div ref={marker} hidden={preparing} className="dim" role="status">{reading.pending?'正在读取索引…':localNext||shown?.next||gap?(loading?'正在加载更早的媒体…':localNext?'向下滚动加载更多':localOnly||error||paused!=null||cooling?'本地索引尚未收全':query?'':'向下滚动加载更多'):shown&&historyEnd(shown)&&paused==null&&!error&&!reading.failure&&!localError?'已到末尾':''}</div>
  {active&&!preparing&&<FeedTimeline latest={latest} away={!!water?.away}/>}
 </div>;
}
