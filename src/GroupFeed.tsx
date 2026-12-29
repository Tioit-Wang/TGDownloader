import {useEffect,useRef,useState} from 'react';
import {desktop,type Preview,type Row} from './desktop';
import {cached,remember,serialized} from './browseCache';
import CandidateGrid from './CandidateGrid';

type Args=Parameters<typeof desktop.enqueueGroup>[0];
type Props={scope:string;args:Args;active:boolean;busy:boolean;queueRunning?:boolean;enqueue:(rows:Row[])=>Promise<import('./desktop').EnqueueResult>};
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
export default function GroupFeed({scope,args,active,busy,queueRunning=false,enqueue}:Props){
 const [data,setData]=useState<Preview>();
 const [loading,setLoading]=useState(false);
 const [query,setQuery]=useState('');
 const [paused,setPaused]=useState('');
 const [updates,setUpdates]=useState(0);
 const [ready,setReady]=useState(false);
 const [error,setError]=useState('');
 const [status,setStatus]=useState('正在读取本地缓存…');
 const marker=useRef<HTMLDivElement>(null);
 const state=useRef({live:true,pending:false,at:0,empty:0,failed:undefined as number|undefined});
 const current=useRef<Preview|undefined>(undefined);
 const staged=useRef<FeedWindow|undefined>(undefined);
 const allowed=useRef(false);
 allowed.current=active&&!busy;
 useEffect(()=>{
  const s=state.current;s.live=true;
  let valid=true;
  marker.current?.closest('main')?.scrollTo(0,0);
  void cached<Preview>(scope).then(snapshot=>{
   if(!valid)return;
   if(snapshot?.root===args.root&&snapshot.rows.every(r=>r.peer===args.group)){
    // Older snapshots predate the explicit browse-only marker. Keep their scroll scope.
    const rows=snapshot.rows.map(row=>!row.downloadBlocked&&/\.(audio|gif|file|image|video)$/i.test(row.path??'')
      ? {...row,downloadBlocked:'仅浏览：暂不支持下载此格式'} : row);
    current.current={...snapshot,rows};setData(current.current);setStatus('本地缓存');
   }else setStatus('等待同步');
   setReady(true);
  });
  return ()=>{valid=false;s.live=false};
 },[scope]);
 async function load(before?:number){
  const s=state.current;
  const canRead=()=>s.live&&allowed.current&&!document.hidden&&!document.querySelector('dialog[open]');
  if(!canRead()||s.pending)return;
  // Neither polling nor scrolling may jump across an unfinished refresh.
  if(staged.current)before=staged.current.next??undefined;
  else if(before!=null&&before!==current.current?.next)return;
  s.pending=true;setLoading(true);setError('');
  try{
   const page=await serialized(async()=>canRead()?desktop.preview({...args,text:'',before}):undefined);
   if(!page||!s.live)return;
   if(page.root!==args.root||page.rows.some(r=>r.peer!==args.group))throw Error('目录或群组已改变');
   const continuing=!!staged.current;
   const merged=mergePage(staged.current??current.current,page,before);
   s.empty=page.rows.length?0:s.empty+1;
   if(merged.gap){
    // Publish/cache only contiguous windows. The grid and player keep the last
    // complete snapshot (including selection, anchor and cursor) during catch-up.
    staged.current=merged;setStatus('正在补齐新增媒体…');return;
   }
   staged.current=undefined;
   if(continuing||before==null){
    const previous=current.current?.newest??current.current?.rows[0]?.message_id;
    if(previous){
     const added=merged.rows.filter(r=>(r.message_id??0)>previous).length;
     if(added)setUpdates(n=>n+added);
    }
    s.at=Date.now();
   }
   current.current=merged;setData(merged);
   const saved=await remember(scope,merged);
   setStatus(`已同步 ${new Date().toLocaleTimeString()}${saved?'':' · 缓存不可用'}`);
  }catch(e){
   if(!s.live)return;
   s.failed=before;s.at=Date.now();setError(String(e));
   if(/禁止保存|无权限|授权已失效|账号身份不匹配/.test(String(e))){
    s.failed=undefined;staged.current=undefined;current.current=undefined;setData(undefined);void remember(scope);
   }
   setStatus(current.current?'显示上次同步内容':'同步未完成');
  }finally{s.pending=false;if(s.live)setLoading(false)}
 }
 useEffect(()=>{
  if(!active||busy||!ready)return;
  const refresh=()=>{if(!staged.current&&Date.now()-state.current.at>=60000)void load()};
  const first=setTimeout(refresh,150);
  const timer=setInterval(refresh,15000);
  document.addEventListener('visibilitychange',refresh);
  return ()=>{clearTimeout(first);clearInterval(timer);document.removeEventListener('visibilitychange',refresh)};
 },[active,busy,ready]);
 useEffect(()=>{
  if(!active||busy||loading||error)return;
  const gapCursor=staged.current?.next;
  if(gapCursor){
   const timer=setInterval(()=>void load(gapCursor),350);
   return ()=>clearInterval(timer);
  }
  const el=marker.current, cursor=data?.next;
  if(!el||!cursor||!state.current.at)return;
  if(query){
   if(paused===query)return;
   // Follow the history cursor independently of the visible matches. A single
   // pending request and a delay between pages keep the profile available.
   const timer=setInterval(()=>void load(cursor),state.current.empty>=3?10000:1250);
   return ()=>clearInterval(timer);
  }
  let timer:number|undefined;
  const observer=new IntersectionObserver(([entry])=>{
   clearTimeout(timer);
   if(entry.isIntersecting)timer=window.setTimeout(()=>void load(cursor),state.current.empty>=3?10000:350);
  },{rootMargin:'350px'});
  observer.observe(el);
  return ()=>{clearTimeout(timer);observer.disconnect()};
 },[data,loading,error,busy,active,query,paused,status]);
 return <>
  <div className="preview-tools"><small role="status">{status}{loading?' · 正在读取…':''}</small><button className="plain" disabled={!ready||busy||loading} onClick={()=>void load()}>刷新</button></div>
  {!!updates&&<button className="soft" onClick={()=>{marker.current?.closest('main')?.scrollTo({top:0});setUpdates(0)}}>有 {updates} 条新媒体 · 回到顶部</button>}
  {query&&data?.next&&<div className="preview-tools"><small role="status">{error?'查找中断':paused===query?'已暂停':'正在查找全部历史'} · 已读取 {data.rows.length} 条，结果尚不完整</small><button className="plain" onClick={()=>setPaused(paused===query?'':query)}>{paused===query?'继续查找':'暂停查找'}</button></div>}
  {error&&<p role="alert">{error} <button className="soft" disabled={busy} onClick={()=>void load(state.current.failed)}>重试</button></p>}
  {data&&<CandidateGrid group scope={scope} onQuery={setQuery} proxy={args.proxy} result={data} busy={busy||queueRunning} enqueue={indices=>enqueue(indices.map(i=>data.rows[i]))}/>}
  <div ref={marker} className="dim" role="status">{data?.next?(loading?'正在加载更早的媒体…':query?'':'向下滚动加载更多'):data?'已到末尾':''}</div>
 </>;
}
