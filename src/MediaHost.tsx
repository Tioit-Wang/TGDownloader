import {useCallback,useEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import {desktop,type Job,type Preview,type Row} from './desktop';
import {MediaContext} from './mediaContext';
import {extendPlayback,type GroupPlayback} from './candidateModel';
import {serialized} from './browseCache';
import {choose,preferences} from './quality';
import Collection,{useCollection} from './Collection';
import FloatingPlayer from './FloatingPlayer';
import type {View} from './Navigation';

type MediaPager={group:string;root?:string;fetch:(before:number)=>Promise<Preview>};
type PlayerState={initial:Row;rows:Row[];id:number};
type PagerState={id:number;pager:MediaPager;session:GroupPlayback;cursor:number;busy:boolean;done:boolean};
type Props={jobs:Job[];scope:string;proxy:string;view:View;download:(rows:Row[],version?:string)=>Promise<import('./desktop').EnqueueResult>;pager?:MediaPager;children:ReactNode};

const PAGE_YIELD_INTERVAL=16;

export default function MediaHost({jobs,scope,proxy,view,download,pager:groupPager,children}:Props){
 const store=useCollection(scope);
 const locals=useMemo(()=>new Map(jobs.filter(j=>j.state==='completed'&&j.media_id).map(j=>[`${j.peer}/${j.message}/${j.media_id}/${j.bytes}`,j.id])),[jobs]);
 const lookup=useCallback((r:Row):Row=>{
  const find=(v:{media_id?:string;size?:number})=>locals.get(`${r.peer}/${r.message_id}/${v.media_id}/${v.size}`);
  const variants=r.variants?.map(v=>({...v,localId:find(v)}));
  return {...r,variants,localId:find(r)??r.localId};
 },[locals]);
 const lookupRef=useRef(lookup);
 lookupRef.current=lookup;
 const [player,setPlayer]=useState<PlayerState>();
 const playerRef=useRef<PlayerState|undefined>(undefined);
 const pagerRef=useRef<PagerState|null>(null);
 const serial=useRef(0);
 const stop=useRef<()=>void>(()=>{});
 const [notice,setNotice]=useState('');
 const hover=useCallback((row?:Row,element?:HTMLElement)=>{
  stop.current();const p=preferences();
  if(!row||!element||!p.enabled||player||document.hidden)return;
  let active=true,id:number|undefined,video:HTMLVideoElement|undefined;
  const release=(n:number)=>void serialized(()=>desktop.stream('',undefined,n)).catch(()=>{});
  const timer=window.setTimeout(async()=>{
   if(!active||!element.isConnected||!element.matches(':hover')||document.hidden){cancel();return}
   try{
    const item=lookup(row);
    const v=choose(item.variants||[],p.hover);
    const local=item.localId||v?.localId;
    if(!local){const n=await serialized(async()=>active?desktop.stream(proxy,v?{...item,...v}:item):undefined);if(!n)return;if(!active){release(n);return}id=n}
    if(!active||!element.isConnected||!element.matches(':hover')){cancel();return}

    video=document.createElement('video');video.crossOrigin='anonymous';video.muted=true;video.playsInline=true;
    video.style.cssText='position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#101010;pointer-events:none;z-index:1';
    video.onended=cancel;video.onerror=cancel;video.src=desktop.videoUrl(local||id!);element.appendChild(video);await video.play();
   }catch{cancel()}
  },p.delay);
  const cancel=()=>{if(!active)return;active=false;clearTimeout(timer);element.removeEventListener('mouseleave',cancel);if(video){video.pause();video.removeAttribute('src');video.load();video.remove()}if(id)release(id)};
  element.addEventListener('mouseleave',cancel);stop.current=cancel;
 },[lookup,player,proxy]);
 useEffect(()=>()=>stop.current(),[view,proxy]);
 useEffect(()=>{
  const handoff=()=>stop.current();
  window.addEventListener('media-handoff',handoff);
  return ()=>window.removeEventListener('media-handoff',handoff);
 },[]);
 useEffect(()=>{const hide=()=>{if(document.hidden){stop.current();window.dispatchEvent(new Event('media-pause'))}};document.addEventListener('visibilitychange',hide);return()=>document.removeEventListener('visibilitychange',hide)},[]);
 useEffect(()=>{
  const onMore=(event:Event)=>{
   const detail=(event as CustomEvent<{row?:Row;count?:number}>).detail;
   const state=playerRef.current,paging=pagerRef.current;
   if(!state||!paging||paging.id!==state.id||paging.busy||paging.done)return;
   if(!detail||!detail.row||!detail.row.peer||detail.row.peer!==paging.pager.group)return;
   if(detail.count!==state.rows.length||!state.rows.some(r=>r.message_id===detail.row!.message_id))return;
   const id=state.id;
   const live=()=>playerRef.current?.id===id&&pagerRef.current===paging;
   paging.busy=true;
   void (async()=>{
    const seen=new Set(state.rows.map(row=>row.message_id));
    try{
     for(let pages=0;live()&&!paging.done;pages++){
      // A long run of filtered pages is not the end of history. Pace catch-up,
      // and stop immediately if the player was replaced while yielding.
      if(pages>0){
       await new Promise(resolve=>setTimeout(resolve,pages%PAGE_YIELD_INTERVAL===0?1250:150));
       if(!live())return;
      }
      const before=paging.cursor;
      const page=await paging.pager.fetch(before);
      if(!live())return;
      const root=paging.session.root??paging.pager.root;
      if(!page||!Array.isArray(page.rows)||(root!==undefined&&page.root!==root)){
       paging.done=true;return;
      }
      const fresh=page.rows.filter(row=>{
       const n=row?.message_id;
       if(!n||!Number.isSafeInteger(n)||n<1||n>=before||row.peer!==paging.pager.group||seen.has(n))return false;
       seen.add(n);return true;
      });
      // A repeated snapshot is terminal. A real page with zero matches is not.
      if(page.rows.length&&!fresh.length){paging.done=true;return;}
      const rows=extendPlayback(state.rows,fresh.map(lookupRef.current),paging.session,row=>store.progress(row));
      const after=page.next;
      if(!after||!Number.isSafeInteger(after)||after<=1||after>=before)paging.done=true;
      else paging.cursor=after;
      if(rows!==state.rows){
       const nextPlayer={...state,rows};
       playerRef.current=nextPlayer;setPlayer(nextPlayer);return;
      }
      if(paging.done)return;
     }
    }catch{
     // Leave the last successful cursor in place for a later request.
    }finally{paging.busy=false}
   })();
  };
  window.addEventListener('media-need-more',onMore);
  return()=>{window.removeEventListener('media-need-more',onMore);pagerRef.current=null;playerRef.current=undefined};
 },[store]);
 const open=(row:Row,rows:Row[],session?:GroupPlayback)=>{
  stop.current();
  const initial=lookup(row),list=rows.map(lookup),id=++serial.current;
  const cursor=session?.next;
  if(groupPager&&session&&cursor&&Number.isSafeInteger(cursor)&&cursor>1&&row.peer===groupPager.group&&
     (groupPager.root===undefined||groupPager.root===session.root)&&list.every(r=>r.peer===row.peer)){
   pagerRef.current={id,pager:groupPager,session,cursor,busy:false,done:false};
  }else pagerRef.current=null;
  const next:PlayerState={initial,rows:list,id};
  playerRef.current=next;setPlayer(next);
 };
 const close=()=>{pagerRef.current=null;playerRef.current=undefined;setPlayer(undefined)};
 const context={scope,proxy,open,
  toggle:(row:Row)=>store.toggle(row),favorite:(row:Row)=>store.favorite(row),progress:(row:Row)=>store.progress(row),position:(row:Row)=>store.position(row),record:(row:Row,s:number,d:number)=>store.record(row,s,d),
  download,
  local:(row:Row)=>{const r=lookup(row);return !!r.localId||!!r.variants?.some(v=>v.localId)},
  folder:(row:Row)=>{const r=lookup(row),id=r.localId||r.variants?.find(v=>v.localId)?.localId;if(id)void desktop.mediaAction(id,'folder').catch(e=>setNotice(String(e)))},hover};
 return <MediaContext.Provider value={context}>
  {children}
  {(view==='favorites'||view==='watched')&&<Collection store={store} history={view==='watched'}/>}
  {notice&&<p role="alert">{notice}<button onClick={()=>setNotice('')}>关闭</button></p>}
  {player&&<FloatingPlayer key={player.id} initial={player.initial} rows={player.rows} proxy={proxy} close={close}/>}
 </MediaContext.Provider>;
}
