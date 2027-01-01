import SyncCenter, {type ActivityDestination} from './SyncCenter';
import {controlBackgroundActivity, loadBackgroundActivity} from './activityBridge';
import {cached,remember,serialized,mediaActive} from './browseCache';
import {useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {configurePreviewStore} from './previewStore';
import {useRemovedVisit} from './useRemovedVisit';
import RestoreDialog,{type Restore} from './RestoreDialog';
import {accessReason,checkTracking,checkMessage} from './trackingAccess';
import DiscoverySettings from './DiscoverySettings';
import {useDiscovery} from './useDiscovery';
import PhotoSettings from './PhotoSettings';
import SharingSettings from './SharingSettings';
import IdleLimit from './IdleLimit';
import CadenceSettings from './CadenceSettings';
import PreviewSettings from './PreviewSettings';
import type {SearchRow} from './ResourceSearch';
import {startIdleDispatch} from './idleDispatch';
import {warmGroups,warmPlan} from './browseWarm';
import {desktop,type Folder,type Group} from './desktop';
import type {VolumeInfo,Tracked,TrackingSnapshot,TrackAction} from './desktop';
import TrackingRail,{Avatar} from './TrackingRail';
import TrackDialog from './TrackDialog';
import GrantDialog from './GrantDialog';
import {VolumeSettings} from './VolumeSettings';
import type {View} from './Navigation';
import ThemeSwitch from './ThemeSwitch';
import ProxyField from './ProxyField';
import LinkPreview from './LinkPreview';
import MediaLibrary from './MediaLibrary';
import BotPanel from './BotPanel';
import WebPanel from './WebPanel';
import './Groups.css';

const kinds={channel:'频道',group:'普通群',supergroup:'超级群'};
const categories=['账号与连接','媒体目录','下载规则','传输与额度','扩展'] as const;
export type Category=typeof categories[number];
type Props={user:string;proxy:string;view:View;navigate:(view:View)=>void;version:string};
export default function Groups({user,proxy,view,navigate,version}:Props){
 const [folder,setFolder]=useState<Folder>();
 const [volume,setVolume]=useState<VolumeInfo>();
 const [endpoint,setEndpoint]=useState(proxy);
 const [draft,setDraft]=useState(proxy);
 const [tested,setTested]=useState<string>();
 const [items,setItems]=useState<Group[]>();
 const [me,setMe]=useState<Awaited<ReturnType<typeof desktop.groups>>['me']>();
 const [network,setNetwork]=useState('尚未联网核验');
 const [peers,setPeers]=useState<string[]>([]);
 const [busy,setBusy]=useState(false);
 const [downloading,setDownloading]=useState(false);
 const browseLocked=busy;
 const workspaceLocked=busy||downloading;
 const [error,setError]=useState('');

 const [target,setTarget]=useState<SearchRow>();
 const jump=useRef(0);
 useLayoutEffect(()=>{jump.current++;return ()=>{jump.current++}},[user,folder?.path,view]);
 const searching=view==='search';
 const [adding,setAdding]=useState(false);
 const [grant,setGrant]=useState<Tracked>();
 const [restoreRow,setRestoreRow]=useState<Tracked>();
 const [checking,setChecking]=useState<{row:Tracked;generation:number}>();
 const [approved,setApproved]=useState<Tracked>();
 const [managing,setManaging]=useState(false);
 const mutation=useRef(false);
 const sequence=useRef(0);
 const [category,setCategory]=useState<Category>('账号与连接');
 const [snapshot,setSnapshot]=useState<TrackingSnapshot>({generation:0,groups:[]});
 const tracked=useMemo(()=>snapshot.groups.filter(row=>!row.removed),[snapshot]);
 const removed=useMemo(()=>snapshot.groups.filter(row=>row.removed),[snapshot]);
 const [trackError,setTrackError]=useState('');
 const pane=useRef<HTMLElement>(null);
 const [restoring,setRestoring]=useState(true);
 const [syncing,setSyncing]=useState(false);
 const cacheKey=JSON.stringify(['groups',user,folder?.path]);
 const sync=useRef({active:false,at:0});
 const plan=useMemo(()=>warmPlan(),[cacheKey,endpoint]);
 const [verified,setVerified]=useState<typeof plan>();
 const [idlePlan,setIdlePlan]=useState<typeof plan>();
 useEffect(()=>{
  if(idlePlan!==plan||plan!==verified||!folder||!items||!endpoint.trim()||busy||downloading||restoring||syncing||view!=='groups')return;
  const permitted=new Set(tracked.filter(t=>!accessReason(t)).map(t=>t.peer));
  return warmGroups(plan,items.filter(g=>permitted.has(g.id)),peers,user,folder.path,endpoint.trim());
 },[plan,idlePlan,verified,folder,items,tracked,peers,user,endpoint,busy,downloading,restoring,syncing,view]);
 useEffect(()=>{
  setIdlePlan(undefined);
  if(!folder||!snapshot.generation||searching||!endpoint.trim())return;
  let live=true;
  const reset=()=>setIdlePlan(undefined);
  const stop=startIdleDispatch(user,snapshot.generation,async event=>{
   // Playback pressure is sampled independently in Rust. Treating every
   // tick as input would starve even the permitted stable-playback metadata.
   const signal=event.signal;
   if(signal!=='tick'&&live)reset();
   const status=await desktop.dispatch({...event,signal},endpoint.trim());
   if(live&&status.warning)setTrackError(status.warning);
   if(live)setIdlePlan(signal==='tick'&&!mediaActive&&status.idle&&!status.cooling&&!status.running&&!status.queued?plan:undefined);
  },()=>{if(live){reset();setTrackError('调度状态更新失败，将在下次操作时重试')}});
  window.addEventListener('media-activity',reset);
  return ()=>{live=false;stop();window.removeEventListener('media-activity',reset)};
 },[user,folder,snapshot.generation,endpoint,searching,plan]);
 useEffect(()=>{
  let live=true;
  const timer=setTimeout(()=>void desktop.folder(true).then(f=>{if(live&&f)setFolder(f)},e=>{if(live)setError(String(e))}).finally(()=>{if(live)setRestoring(false)}),0);
  return ()=>{live=false;clearTimeout(timer)};
 },[user]);
 useEffect(()=>{
  if(!folder)return;
  let live=true;
  sync.current={active:false,at:0};
  const session=sync.current;
  void cached<Group[]>(cacheKey).then(rows=>{if(live&&rows&&!session.at){setItems(rows);setNetwork('本地缓存 · 正在核验')}});
  return ()=>{live=false};
 },[cacheKey]);
 useEffect(()=>{
  if(!endpoint||!folder||browseLocked||!['groups','library'].includes(view))return;
  function refresh(){if(!mediaActive&&!document.hidden&&!document.querySelector('dialog[open]')&&Date.now()-sync.current.at>300000)void run(false)}
  const first=setTimeout(refresh,250);
  const timer=setInterval(refresh,30000);
  document.addEventListener('visibilitychange',refresh);
  return ()=>{clearTimeout(first);clearInterval(timer);document.removeEventListener('visibilitychange',refresh)};
 },[folder,view,browseLocked,endpoint]);
 useEffect(()=>{pane.current?.scrollTo(0,0)},[view,category]);
 useEffect(()=>{if(view!=='groups')setTarget(undefined)},[view]);
 async function reloadTracking(prepare=false){
  const token=++sequence.current;
  const live=()=>sequence.current===token;
  let fresh:TrackingSnapshot;
  try{fresh=await desktop.tracking(user)}
  catch(error){if(live())throw error;return}
  if(!live())return;
  setSnapshot(fresh);setTrackError('');
  if(!prepare||!endpoint.trim())return;
  const pending=fresh.groups.filter(g=>!g.removed&&!accessReason(g)&&g.pending);
  if(!pending.length)return;
  void (async()=>{
   for(let i=0;i<pending.length&&live();i++){
    if(!await serialized(()=>live()?desktop.prepareTracking(user,fresh.generation,endpoint.trim()):Promise.resolve(false)))break;
   }
   if(live())await reloadTracking();
  })().catch(e=>{if(live()){setTrackError(String(e));void reloadTracking().catch(()=>{})}});
 }
 useEffect(()=>{
  setSnapshot({generation:0,groups:[]});setAdding(false);
  setGrant(undefined);setRestoreRow(undefined);setChecking(undefined);setApproved(undefined);
  if(!folder)return;
  let live=true;
  void reloadTracking(true).catch(e=>{if(live)setTrackError(String(e))});
  const refresh=()=>{if(!mutation.current)void reloadTracking().catch(e=>{if(live)setTrackError(String(e))})};
  window.addEventListener('catalog-committed',refresh);
  // Background workers persist permission/backoff transitions without a page commit.
  // A transient cooldown changes the feed mount key. Keep the modal snapshot
  // alive during periodic refresh; native checks still fence every request.
  const timer=window.setInterval(()=>{if(!document.hidden&&!document.querySelector('.od-dialog[open]'))refresh()},30_000);
  return ()=>{live=false;sequence.current++;window.clearInterval(timer);window.removeEventListener('catalog-committed',refresh)};
 },[folder,user,endpoint]);
 async function change(row:Tracked|undefined,action:TrackAction){
  if(mutation.current)throw Error('正在更新跟踪列表，请稍后重试');
  mutation.current=true;setManaging(true);setTrackError('');
  const token=++sequence.current;
  try{
   const updated=await desktop.manage(user,snapshot.generation,row,action,endpoint.trim());
   if(token!==sequence.current)return;
   setSnapshot(updated);
   if(action.kind==='remove')setPeers(old=>old.filter(peer=>peer!==row?.peer));
   if(action.kind==='restore'||action.kind==='restoreSubscription'||updated.groups.some(g=>g.pending))await reloadTracking(true);
  }finally{mutation.current=false;setManaging(false)}
 }
 const restore:Restore=async(row,subscription=false,catchUp=false)=>{
  if(!row.removed||subscription&&!row.everSubscribed)throw Error('跟踪状态已改变');
  try{await change(row,subscription?{kind:'restoreSubscription',catchUp}:{kind:'restore'})}
  catch(e){if(!mutation.current)window.dispatchEvent(new Event('catalog-committed'));throw e}
 };
 function act(row:Tracked|undefined,action:TrackAction){
  if(row&&action.kind==='restore'){
   if(row.everSubscribed)setRestoreRow(row);
   else void restore(row).catch(e=>setTrackError(String(e)));
   return;
  }
  void change(row,action).catch(e=>setTrackError(String(e)));
 }
 async function submitGrant(choice:import('./desktop').GrantChoice){
  if(!grant||!folder||mutation.current)throw Error('跟踪状态正在改变，请重试');
  const token=++sequence.current;
  mutation.current=true;setManaging(true);
  try{
   const updated=await desktop.grant(user,folder.path,snapshot.generation,grant,choice,endpoint.trim());
   if(token===sequence.current){setSnapshot(updated);setTrackError('')}
  }finally{mutation.current=false;setManaging(false)}
 }
 function settings(next:Category){setCategory(next);navigate('settings')}
 // 统一后台活动的真实跳转：只切到承载该任务的正式页面，不代替它执行动作。
 const [queueJump,setQueueJump]=useState<{review:boolean}>();
 function openActivity(destination:ActivityDestination){
  if(destination==='review'||destination==='download')setQueueJump({review:destination==='review'});
  if(destination==='subscription')settings('下载规则');
  else if(destination==='migration')settings('媒体目录');
  else if(destination==='dedup')navigate('library');
  else navigate('queue');
 }
 async function saveProxy(){
  if(workspaceLocked||sync.current.active||!tested||tested!==draft.trim())return;
  setBusy(true);setError('');
  try{
   const saved=await desktop.saveProxy(user,tested);
   setEndpoint(saved);setDraft(saved);setTested(undefined);sync.current.at=0;
   setNetwork('代理已保存 · 请重新核验');
  }catch(e){setError(String(e))}finally{setBusy(false)}
 }
 async function run(pick:boolean){
  const session=sync.current;
  if((pick?workspaceLocked:browseLocked)||session.active||restoring)return;
  setError('');
  if(pick){
   setBusy(true);
   try{
    const result=await desktop.folder();
    if(!result)return;
    if(result.path!==folder?.path){setItems(undefined);setPeers([]);setTarget(undefined);setVolume(undefined)}
    // Even confirming the same directory advances the native catalog epoch.
    // Re-read the fenced snapshot without losing the selected group.
    setFolder(result);
   }
   catch(e){setError(String(e))}finally{setBusy(false)}
   return;
  }
  session.active=true;setSyncing(true);setNetwork('正在同步群组…');
  try{
   const result=await serialized(()=>desktop.groups(endpoint.trim()));
   if(session!==sync.current)return;
   setMe(result.me);setItems(result.groups);
   void remember(cacheKey,result.groups);
   setNetwork(`已同步 · ${new Date().toLocaleTimeString()}`);
   session.at=Date.now();
   setVerified(plan);
  }catch(e){
   setVerified(undefined);
   session.at=Date.now()-240000;
   if(/授权已失效|账号身份不匹配/.test(String(e))){setItems(undefined);setPeers([]);void remember(cacheKey)}
   setNetwork('同步未完成 · 将自动重试');setError(String(e));
  }finally{session.active=false;setSyncing(false)}
 }
 async function favorite(group:Group){
  if(busy||syncing)return;
  setBusy(true);setError('');
  try{
   await desktop.favorite(user,group.id,!group.favorite);
   const updated=items?.map(g=>g.id===group.id?{...g,favorite:!group.favorite}:g);
   setItems(updated);void remember(cacheKey,updated);
  }catch(e){setError(String(e))}finally{setBusy(false)}
 }
 const listed=useMemo(()=>{
  const current=new Map(items?.map(g=>[g.id,g]));
  return tracked.map(t=>{
   const live=current.get(t.peer);
   const direct=approved?.peer===t.peer&&approved.revision===t.revision&&approved.rootEpoch===t.rootEpoch;
   return {...(live??t.dialog),id:t.peer,relation:t,localOnly:!!accessReason(t)||(!direct&&(typeof live?.protected!=='boolean'||verified!==plan))};
  });
 },[items,tracked,verified,plan,approved]);
 const archived=removed.find(row=>row.peer===peers[0]);
 const front=useRemovedVisit(user,folder?.path??'',snapshot.generation,archived,view==='groups',endpoint.trim(),setTrackError);
 const active=listed.find(g=>g.id===peers[0]);
 const relation=active?.relation??archived;
 const reason=relation?accessReason(relation):'';
 function openGroup(row:Tracked){
  setTarget(undefined);setPeers([row.peer]);setTrackError('');
  if(accessReason(row)){setChecking({row,generation:snapshot.generation});return}
  if(row.removed)front.open(row);
  else act(row,{kind:'visit'});
 }
 // The selected, blocked row renders local-only before a user-initiated probe.
 // Never apply an IPC result as a grant. Re-read the canonical snapshot first.
 useEffect(()=>{
  if(!checking)return;
  const {row:requested,generation}=checking;
  if(view!=='groups'||!folder||generation!==snapshot.generation||relation?.peer!==requested.peer||relation.rootEpoch!==requested.rootEpoch||relation.removed!==requested.removed){setChecking(undefined);return}
  let live=true;
  const timer=window.setTimeout(()=>{
   void (async()=>{
    const answer=await checkTracking(user,generation,requested,endpoint.trim());
    if(!live||mutation.current)return;
    const token=++sequence.current;
    const fresh=await desktop.tracking(user);
    if(!live||token!==sequence.current||fresh.generation!==snapshot.generation)return;
    setSnapshot(fresh);
    const row=fresh.groups.find(g=>g.peer===requested.peer);
    if(!row||row.revision!==answer.revision||row.permission!==answer.permission||row.rootEpoch!==requested.rootEpoch||row.removed!==requested.removed)return;
    setTrackError(checkMessage(answer.status));
    if(answer.status!=='verified'||accessReason(row))return;
    if(row.removed)front.open(row);
    else {setApproved(row);act(row,{kind:'visit'})}
   })().catch(()=>{if(live)setTrackError('权限核验未完成，仍可查看本地内容')}).finally(()=>{if(live)setChecking(undefined)});
  },0);
  return ()=>{live=false;window.clearTimeout(timer)};
 },[checking,user,folder,endpoint,snapshot.generation,view,relation?.peer,relation?.removed,relation?.rootEpoch]);
 const selected=active??(archived?{...archived.dialog,id:archived.peer,localOnly:!front.visit}:undefined);
 const cacheOnly=searching||!!selected?.localOnly;
 useDiscovery(user,folder?.path??'',snapshot.generation,tracked,endpoint,setTrackError,view==='groups'&&!cacheOnly&&selected?selected.id:null,front.visit);
 // The last group visited in the workbench must neither grant nor deny access
 // to another group's covers. Keep this identity stable across metadata syncs.
 const searchPeers=searching?JSON.stringify(tracked.filter(t=>!accessReason(t)&&t.dialog.protected===false&&t.dialog.id===t.peer).map(t=>t.peer).sort()):undefined;
 useLayoutEffect(()=>configurePreviewStore({account:user,root:folder?.path??'',localOnly:!searching&&cacheOnly,
  searchPeers:searchPeers?new Set<string>(JSON.parse(searchPeers)):undefined,visit:front.visit,onWarning:setError}),
  [user,folder?.path,cacheOnly,searching,searchPeers,front.visit]);
 function locate(row:SearchRow){
  const relation=snapshot.groups.find(g=>g.peer===row.peer);
  if(!relation||!row.message_id||!row.catalog){setError('该媒体已不在当前账号的群组索引中');return}
  setError('');
  setPeers([relation.peer]);setTarget(row);navigate('groups');
  if(!relation.removed)act(relation,{kind:'visit'});
 }
 async function showLatest(row:import('./desktop').MediaRow){
  if(!folder||view!=='library'||!row.media_id)return;
  const request=++jump.current;
  try{
   const latest=await desktop.latest(user,folder.path,row);
   if(jump.current!==request)return;
   if(latest.peer!==row.peer||latest.message_id!==row.message||latest.catalog?.item!==0)throw Error('媒体来源已改变');
   setError('');locate(latest);
  }catch(e){if(jump.current===request)setError(String(e))}
 }
 const pick=<button disabled={workspaceLocked||syncing||restoring} onClick={()=>run(true)}>{restoring?'正在检查目录…':folder?'更换媒体目录':'选择媒体目录'}</button>;
 const read=<button type="button" className="plain track-refresh" aria-label="刷新群组" title={syncing?'正在同步…':'刷新群组列表'} disabled={!folder||browseLocked||syncing} onClick={()=>run(false)}>
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2 6M20 5v6h-6"/></svg>
 </button>;
 const identity=<div className="account-card">{me?.avatar?<img src={me.avatar} width={36} height={36} alt="本人头像"/>:<span className="group-av">{Array.from(me?.title||'我')[0]}</span>}<div><b>{me?.title||`账号 ${user}`}</b><small>{me?.username?`@${me.username} · `:''}{network}</small></div></div>;
 return <>
  <section className="group-column" hidden={view!=='groups'}>
   <TrackingRail refresh={read} groups={listed} removed={removed} current={peers[0]} locked={browseLocked||managing} ready={!!folder&&!!snapshot.generation} error={trackError}
    add={()=>{setAdding(true);if(!items&&!syncing)void run(false)}} favorite={favorite} act={act}
    open={g=>openGroup(g.relation)}
    subscription={setGrant}/>
   {grant&&folder&&view==='groups'&&<GrantDialog key={JSON.stringify([cacheKey,grant.peer,grant.revision,grant.grantRevision])} row={grant} root={folder.path} submit={submitGrant} close={()=>setGrant(undefined)}/>}
   {adding&&<TrackDialog key={snapshot.generation} user={user} generation={snapshot.generation} proxy={endpoint.trim()} items={items??[]} relations={snapshot.groups} reload={()=>reloadTracking(true)} close={()=>setAdding(false)} restore={restore}/>}
   {restoreRow&&view==='groups'&&<RestoreDialog row={restoreRow} restore={restore} close={()=>setRestoreRow(undefined)}/>}
   <SyncCenter account={user} root={folder?.path??''} generation={snapshot.generation} currentPeer={peers[0]??null} active={view==='groups'} settings={()=>settings('传输与额度')}
    loadActivity={loadBackgroundActivity} controlActivity={controlBackgroundActivity} onJump={openActivity}/>
  </section>
  <main ref={pane} className="desk-pane" data-view={view}>
   {error&&<p role="alert" className="desk-error">{error}</p>}
   <div hidden={view!=='groups'} className="work-header">
    <Avatar group={selected}/><div><h1>{selected?.title||selected?.id||'工作台'}</h1><p>{selected?`${kinds[selected.kind]} · ${selected.username?'@'+selected.username+' · ':''}${selected.id}`:'群组媒体'}</p></div>
    {relation&&(reason||checking||active?.localOnly)&&<span className="access-note" role="status">
     {checking?'正在核验权限…':reason||'仅本地'}
     <button className="plain" disabled={!!checking||managing||browseLocked} onClick={()=>setChecking({row:relation,generation:snapshot.generation})}>重新核验</button>
    </span>}
    {archived&&<span className="removed-visit">已移除跟踪 · {front.visit?'仅本次浏览':front.pending?'正在打开':'本地缓存'}
     {!reason&&!checking&&!front.visit&&!front.pending&&<button className="plain" disabled={browseLocked} onClick={()=>front.open(archived)}>联网查看</button>}
     <button className="soft" disabled={managing||browseLocked} onClick={()=>act(archived,{kind:'restore'})}>重新跟踪</button></span>}
    <button className="path-chip" title={folder?.path} onClick={()=>settings('媒体目录')}>{folder?.path||'目录设置'}</button>
   </div>
   {searching&&!folder&&<h1>搜索</h1>}
   {!folder&&view!=='settings'&&<section className="welcome"><div className="folder-art"><svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"><path d="M2 7V5a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z"/><path d="M2 10h20"/></svg></div><h2>选择媒体目录</h2><p>选择已有的可写目录，查看本地媒体或继续下载。<br/>写入前会检查所在磁盘的安全预留，默认 5 GiB。</p>{pick}<button className="plain" onClick={()=>settings('账号与连接')}>检查账号与代理 →</button></section>}
   {folder&&volume&&(volume.error||!volume.status?.allowed||volume.status.warning)&&<p role="alert">{volume.error||(!volume.status?.allowed?'媒体卷可用空间不足，已暂停新增写入。':'媒体卷空间已接近安全预留。')}<button className="plain" onClick={()=>settings('媒体目录')}>查看空间</button></p>}
   <div hidden={view!=='settings'} className="settings-top"><h1>设置</h1><div className="desk-seg">{categories.map(c=><button key={c} aria-pressed={category===c} onClick={()=>setCategory(c)}>{c}</button>)}</div></div>
   {view==='settings'&&category==='下载规则'&&folder&&<div className="settings-stack"><DiscoverySettings account={user} proxy={endpoint.trim()} groups={tracked}/><SharingSettings account={user} groups={tracked}/></div>}
   {view==='settings'&&category==='传输与额度'&&<div className="settings-stack"><IdleLimit/><CadenceSettings/></div>}
   <div hidden={view!=='settings'||category!=='账号与连接'} className="settings-stack">
    <section><h2>Telegram 账号</h2>{identity}<p>本机账号 · {user}</p><button className="danger-link" disabled={workspaceLocked} onClick={async()=>{setBusy(true);setError('');try{if(!await desktop.logout(user))setBusy(false)}catch(e){setError(String(e));setBusy(false)}}}>注销本机账号 / 切换账号</button></section>
    <section><h2>连接与代理</h2>
     <p>当前使用 {endpoint}。修改后请测试并保存，未保存的地址不会用于同步。</p>
     <ProxyField disabled={workspaceLocked||syncing} value={draft} onChange={setDraft} onTested={setTested}/>
     <button disabled={workspaceLocked||syncing||!tested||tested!==draft.trim()||tested===endpoint} onClick={()=>void saveProxy()}>为此账号保存代理</button>
    </section>
    <section><h2>外观</h2><ThemeSwitch/><p>TG Downloader · {version}</p></section>
   </div>
   <div hidden={view!=='settings'||category!=='媒体目录'} className="settings-stack"><section><h2>媒体目录</h2><p>{folder?.path||'尚未选择目录'}</p>{pick}<VolumeSettings path={folder?.path} visible={view==='settings'&&category==='媒体目录'} onStatus={setVolume}/></section>
    {view==='settings'&&category==='媒体目录'&&<PhotoSettings/>}
    {view==='settings'&&category==='媒体目录'&&folder&&<PreviewSettings key={cacheKey} account={user} root={folder.path}/>}
   </div>
   <div hidden={view!=='settings'||category!=='扩展'} className="settings-stack"><section><BotPanel proxy={endpoint} ready={!!folder}/></section><section><WebPanel/></section></div>
   <div hidden={!folder&&view!=='settings'}>
    <LinkPreview tracked={tracked} queueJump={queueJump} user={user} directory={folder?.path??''} peers={peers} generation={snapshot.generation} trackedCount={snapshot.generation?tracked.length:undefined} locate={locate} target={target} visit={front.visit} verificationScope={JSON.stringify([snapshot.generation,active?.relation.rootEpoch,active?.relation.revision])}
     searchRevision={searching?JSON.stringify([snapshot.generation,tracked.map(r=>[r.peer,r.permission,r.revision,r.rootEpoch,r.dialog.protected]).sort()]):undefined}
     localOnly={selected?.localOnly!==false} enabled={!!folder} proxy={endpoint} busy={busy} setBusy={setBusy} onRunning={setDownloading} view={view} category={category} settings={settings}>
     <div hidden={view!=='library'||!folder}><MediaLibrary path={folder?.path??''} groups={items} autoOpen={view==='library'} onLatest={row=>void showLatest(row)}/></div>
    </LinkPreview>
   </div>
  </main>
 </>;
}
