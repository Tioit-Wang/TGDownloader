import {cached,remember,serialized} from './browseCache';
import {useEffect,useRef,useState} from 'react';
import {desktop,type Folder,type Group} from './desktop';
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
function Avatar({group}:{group?:Group}){
 const hue=group?Math.abs(Number(group.id)%359):173;
 return <span className="group-av" style={{background:`linear-gradient(140deg,hsl(${hue} 55% 55%),hsl(${hue+26} 57% 42%))`}}>{Array.from(group?.title||'TG')[0]}</span>;
}
type Props={user:string;proxy:string;view:View;navigate:(view:View)=>void;version:string};
export default function Groups({user,proxy,view,navigate,version}:Props){
 const [folder,setFolder]=useState<Folder>();
 const [endpoint,setEndpoint]=useState(proxy);
 const [draft,setDraft]=useState(proxy);
 const [tested,setTested]=useState<string>();
 const [items,setItems]=useState<Group[]>();
 const [me,setMe]=useState<Awaited<ReturnType<typeof desktop.groups>>['me']>();
 const [network,setNetwork]=useState('尚未联网核验');
 const [peers,setPeers]=useState<string[]>([]);
 const [busy,setBusy]=useState(false);
 const [downloading,setDownloading]=useState(false);
 const browseLocked=busy&&!downloading;
 const [error,setError]=useState('');
 const [query,setQuery]=useState('');
 const [filter,setFilter]=useState('');
 const [category,setCategory]=useState<Category>('账号与连接');
 const [tracked,setTracked]=useState<string[]>([]);
 const [trackError,setTrackError]=useState('');
 const pane=useRef<HTMLElement>(null);
 const [restoring,setRestoring]=useState(true);
 const [syncing,setSyncing]=useState(false);
 const cacheKey=JSON.stringify(['groups',user,folder?.path]);
 const sync=useRef({active:false,at:0});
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
  function refresh(){if(!document.hidden&&!document.querySelector('dialog[open]')&&Date.now()-sync.current.at>300000)void run(false)}
  const first=setTimeout(refresh,250);
  const timer=setInterval(refresh,30000);
  document.addEventListener('visibilitychange',refresh);
  return ()=>{clearTimeout(first);clearInterval(timer);document.removeEventListener('visibilitychange',refresh)};
 },[folder,view,browseLocked,endpoint]);
 useEffect(()=>{pane.current?.scrollTo(0,0)},[view,category]);
 useEffect(()=>{
  if(!folder)return;
  let live=true;
  desktop.subscriptions({action:'list'}).then(rows=>{if(live){setTracked(rows.map(r=>r.peer));setTrackError('')}},e=>{if(live)setTrackError(String(e))});
  return ()=>{live=false};
 },[folder]);
 function settings(next:Category){setCategory(next);navigate('settings')}
 async function saveProxy(){
  if(busy||sync.current.active||!tested||tested!==draft.trim())return;
  setBusy(true);setError('');
  try{
   const saved=await desktop.saveProxy(user,tested);
   setEndpoint(saved);setDraft(saved);setTested(undefined);sync.current.at=0;
   setNetwork('代理已保存 · 请重新核验');
  }catch(e){setError(String(e))}finally{setBusy(false)}
 }
 async function run(pick:boolean){
  const session=sync.current;
  if((pick?busy:browseLocked)||session.active||restoring)return;
  setError('');
  if(pick){
   setBusy(true);
   try{const result=await desktop.folder();if(result&&result.path!==folder?.path){setItems(undefined);setPeers([]);setFolder(result)}}
   catch(e){setError(String(e))}finally{setBusy(false)}
   return;
  }
  session.active=true;setSyncing(true);setNetwork('正在同步群组…');
  try{
   const result=await serialized(()=>desktop.groups(endpoint.trim()));
   setMe(result.me);setItems(result.groups);setPeers(old=>old.filter(id=>result.groups.some(g=>g.id===id&&g.protected===false)));
   void remember(cacheKey,result.groups);
   setNetwork(`已同步 · ${new Date().toLocaleTimeString()}`);
   session.at=Date.now();
  }catch(e){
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
 const shown=items?.filter(g=>(!filter||filter===g.kind||(filter==='archive'&&g.archived)||(filter==='favorite'&&g.favorite)||(filter==='tracked'&&tracked.includes(g.id)))&&`${g.title??''} @${g.username??''} ${g.id}`.toLowerCase().includes(query.trim().toLowerCase()));
 const hidden=peers.length-(shown?.filter(g=>peers.includes(g.id)).length??0);
 const active=items?.find(g=>g.id===peers[0]);
 const pick=<button disabled={busy||syncing||restoring} onClick={()=>run(true)}>{restoring?'正在检查目录…':folder?'更换媒体目录':'选择媒体目录'}</button>;
 const read=<button disabled={!folder||browseLocked||syncing} onClick={()=>run(false)}>{syncing?'正在同步…':'刷新群组'}</button>;
 const identity=<div className="account-card">{me?.avatar?<img src={me.avatar} width={36} height={36} alt="本人头像"/>:<span className="group-av">{Array.from(me?.title||'我')[0]}</span>}<div><b>{me?.title||`账号 ${user}`}</b><small>{me?.username?`@${me.username} · `:''}{network}</small></div></div>;
 return <>
  <section className="group-column" hidden={view!=='groups'}>
   <div className="column-top"><h2>群组 <small>{shown?.length??0} / {items?.length??0}</small></h2>
    <input type="search" aria-label="搜索群组" placeholder="搜索群名、用户名或 ID" value={query} onChange={e=>setQuery(e.target.value)}/>
    <div className="desk-seg">{[['','全部'],['tracked','已跟踪'],['favorite','收藏']].map(([v,label])=><button key={v} aria-pressed={filter===v} onClick={()=>setFilter(v)}>{label}</button>)}</div>
    <select aria-label="群组筛选" value={filter} onChange={e=>setFilter(e.target.value)}><option value="">所有类型</option><option value="tracked">已跟踪</option><option value="favorite">已收藏</option>{Object.entries(kinds).map(([v,n])=><option key={v} value={v}>{n}</option>)}<option value="archive">已归档</option></select>
    {filter==='tracked'&&trackError&&<p role="alert">{trackError}</p>}
    {peers.length>0&&<button className="plain" disabled={browseLocked} onClick={()=>setPeers([])}>清除已选 {peers.length} 个群组</button>}
    {hidden>0&&<small>仍包含筛选隐藏的 {hidden} 个已选群组</small>}
   </div>
   <div className="group-list">{shown?.map(g=>{
    const chosen=peers.includes(g.id);
    return <div key={g.id} className="group-entry" data-active={chosen}>
     <input type="checkbox" aria-label={`选择 ${g.title||g.id}`} disabled={browseLocked||g.protected!==false||(!chosen&&peers.length>=100)} checked={chosen} onChange={e=>setPeers(e.target.checked?[...peers,g.id]:peers.filter(id=>id!==g.id))}/>
     <button className="group-open" disabled={browseLocked||g.protected!==false} title={`${g.title||''} ${g.username?`@${g.username}`:''} · ${g.id}`} onClick={()=>setPeers([g.id])}><Avatar group={g}/><span><b>{g.title||g.id}</b><small>{kinds[g.kind]}{g.archived?' · 已归档':''}{g.protected!==false?' · 不可保存':tracked.includes(g.id)?' · 已跟踪':''}</small></span></button>
     <button className="star" aria-label={`收藏 ${g.title||g.id}`} aria-pressed={g.favorite} disabled={busy} onClick={()=>void favorite(g)}>{g.favorite?'★':'☆'}</button>
    </div>})}
    {!shown?.length&&<p className="dim">{!items?folder?error?'群组同步未完成':'正在加载群组…':'选择媒体目录后自动加载':!items.length?'没有可显示的群组或频道':'没有匹配的群组'}</p>}
   </div>
   <div className="column-foot">{folder?read:pick}<button className="plain" onClick={()=>settings('账号与连接')}>{identity}</button></div>
  </section>
  <main ref={pane} className="desk-pane" data-view={view}>
   {error&&<p role="alert" className="desk-error">{error}</p>}
   <div hidden={view!=='groups'} className="work-header">
    <Avatar group={active}/><div><h1>{peers.length>1?`已选 ${peers.length} 个群组`:active?.title||active?.id||'工作台'}</h1><p>{active&&peers.length===1?`${kinds[active.kind]} · ${active.username?'@'+active.username+' · ':''}${active.id}`:peers.length?'可按相同规则批量扫描':'群组媒体与消息链接'}</p></div>
    <button className="path-chip" title={folder?.path} onClick={()=>settings('媒体目录')}>{folder?.path||'目录设置'}</button>
   </div>
   {!folder&&view!=='settings'&&<section className="welcome"><div className="folder-art"><svg width="38" height="38" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"><path d="M2 7V5a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z"/><path d="M2 10h20"/></svg></div><h2>选择媒体目录</h2><p>选择已有的可写目录，查看本地媒体或继续下载。<br/>下载时会为磁盘保留 50 GB 空间。</p>{pick}<button className="plain" onClick={()=>settings('账号与连接')}>检查账号与代理 →</button></section>}
   {folder&&folder.free<=50e9&&<p role="alert">可用空间未超过 50 GB 保留量，请清理或更换目录后下载。</p>}
   <div hidden={view!=='settings'} className="settings-top"><h1>设置</h1><div className="desk-seg">{categories.map(c=><button key={c} aria-pressed={category===c} onClick={()=>setCategory(c)}>{c}</button>)}</div></div>
   <div hidden={view!=='settings'||category!=='账号与连接'} className="settings-stack">
    <section><h2>Telegram 账号</h2>{identity}<p>本机账号 · {user}</p><button className="danger-link" disabled={busy} onClick={async()=>{setBusy(true);setError('');try{if(!await desktop.logout(user))setBusy(false)}catch(e){setError(String(e));setBusy(false)}}}>注销本机账号 / 切换账号</button></section>
    <section><h2>连接与代理</h2>
     <p>当前使用 {endpoint}。修改后请测试并保存，未保存的地址不会用于同步。</p>
     <ProxyField disabled={busy||syncing} value={draft} onChange={setDraft} onTested={setTested}/>
     <button disabled={busy||syncing||!tested||tested!==draft.trim()||tested===endpoint} onClick={()=>void saveProxy()}>为此账号保存代理</button>
    </section>
    <section><h2>外观</h2><ThemeSwitch/><p>TG Downloader · {version}</p></section>
   </div>
   <div hidden={view!=='settings'||category!=='媒体目录'} className="settings-stack"><section><h2>媒体目录</h2><p>{folder?.path||'尚未选择目录'}</p>{folder&&<p>可用 {(folder.free/1e9).toFixed(1)} GB · 预留 50 GB 后可用 {Math.max(0,folder.free/1e9-50).toFixed(1)} GB</p>}{pick}</section></div>
   <div hidden={view!=='settings'||category!=='扩展'} className="settings-stack"><section><BotPanel proxy={endpoint} ready={!!folder}/></section><section><WebPanel/></section></div>
   <div hidden={!folder&&view!=='settings'}>
    <LinkPreview user={user} directory={folder?.path??''} peers={peers} enabled={!!folder} proxy={endpoint} busy={busy} setBusy={setBusy} onRunning={setDownloading} view={view} category={category} settings={settings} navigate={navigate} onTracked={setTracked}>
     <div hidden={view!=='library'||!folder}><MediaLibrary path={folder?.path??''} groups={items} autoOpen={view==='library'}/></div>
    </LinkPreview>
   </div>
  </main>
 </>;
}
