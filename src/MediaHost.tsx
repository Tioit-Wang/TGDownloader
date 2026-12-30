import {useCallback,useEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import {desktop,type Job,type Preview,type Row} from './desktop';
import {attemptId,monitor,trace} from './mediaTrace';
import {activity,streamMeter} from './streamMeter';
import {startSignal,type PlaybackSignal} from './playbackSignal';
import {MediaContext} from './mediaContext';
import {extendPlayback,type GroupPlayback} from './candidateModel';
import {serialized} from './browseCache';
import {choose,preferences} from './quality';
import {localSource,openLocal,releasePlayback,remoteBlocked} from './catalogPlayback';
import Collection,{useCollection} from './Collection';
import FloatingPlayer from './FloatingPlayer';
import type {View} from './Navigation';

type MediaPager={group:string;root?:string;fetch:(before:number)=>Promise<Preview>};
type PlayerState={initial:Row;rows:Row[];id:number};
type PagerState={id:number;pager:MediaPager;session:GroupPlayback;cursor:number;busy:boolean;done:boolean};
type Props={jobs:Job[];scope:string;proxy:string;view:View;download:(rows:Row[],version?:string)=>Promise<import('./desktop').EnqueueResult>;pager?:MediaPager;children:ReactNode};

const PAGE_YIELD_INTERVAL=16;

type HoverPhase='prepare'|'connecting'|'loading'|'buffering'|'local'|'playing';
const CARD_PHASE:Record<HoverPhase,string>={prepare:'准备中',connecting:'连接中',loading:'加载中',buffering:'缓冲中',local:'本地',playing:''};
const BADGE_PHASE:Record<HoverPhase,string>={prepare:'准备预览',connecting:'正在连接',loading:'加载视频',buffering:'缓冲中',local:'本地预览',playing:''};

export default function MediaHost({jobs,scope,proxy,view,download,pager:groupPager,children}:Props){
 const store=useCollection(scope);
 const locals=useMemo(()=>new Map(jobs.filter(j=>j.state==='completed'&&j.media_id).map(j=>[`${j.peer}/${j.message}/${j.media_id}/${j.bytes}`,j.id])),[jobs]);
 const lookup=useCallback((r:Row):Row=>{
  if(r.catalog)return {...r,localId:undefined,variants:r.variants?.map(v=>({...v,localId:undefined}))};
  const find=(v:{media_id?:string;size?:number})=>locals.get(`${r.peer}/${r.message_id}/${v.media_id}/${v.size}`);
  // An explicit library or comparison handle identifies the chosen physical
  // copy. Queue lookup is only a fallback for rows without a handle.
  const variants=r.variants?.map(v=>({...v,localId:v.localId??find(v)}));
  return {...r,variants,localId:r.localId??find(r)};
 },[locals]);
 const lookupRef=useRef(lookup);
 lookupRef.current=lookup;
 const [player,setPlayer]=useState<PlayerState>();
 const playerRef=useRef<PlayerState|undefined>(undefined);
 const pagerRef=useRef<PagerState|null>(null);
 const serial=useRef(0);
 const stop=useRef<()=>void>(()=>{});
 const opening=useRef<PlaybackSignal|undefined>(undefined);
 const [notice,setNotice]=useState('');
 const hover=useCallback((row?:Row,element?:HTMLElement,boundary?:HTMLElement)=>{
  stop.current();const p=preferences();
  if(!row||!element||!p.enabled||player||document.hidden)return;
  const host=element;
  let active=true,id:number|undefined,video:HTMLVideoElement|undefined;
  let signal:PlaybackSignal|undefined,unwatch:(()=>void)|undefined;
  const attempt=attemptId();trace('hover-arm',attempt,p.delay);activity(true);
  const card=host.classList.contains('cg-face');
  const surface=boundary??host;
  const badge=card?undefined:document.createElement('span');
  if(badge)badge.className='media-preview-state';
  let phase:HoverPhase='prepare',speed='';
  let nodes:{root:HTMLSpanElement;phase:HTMLSpanElement;speed:HTMLSpanElement}|undefined;
  const label=(value:HoverPhase)=>card?CARD_PHASE[value]:BADGE_PHASE[value];
  const paint=()=>{
   if(badge){
    const text=[label(phase),speed].filter(Boolean).join(' · ');
    badge.textContent=text;badge.hidden=!text;
    return;
   }
   if(!nodes)return;
   nodes.root.dataset.phase=phase;
   nodes.root.dataset.state=phase==='playing'?'playing':'loading';
   nodes.root.dataset.hasSpeed=speed?'true':'false';
   nodes.phase.textContent=label(phase);
   nodes.speed.textContent=speed?`↓ ${speed}`:'暂无速度';
  };
  const mount=()=>{
   if(badge){host.appendChild(badge);paint();return}
   const root=document.createElement('span');root.className='cg-hover-loading';
   const ring=document.createElement('span');ring.className='cg-hover-ring';ring.setAttribute('aria-hidden','true');
   const caption=document.createElement('span');caption.className='cg-hover-caption';
   const phaseNode=document.createElement('span');phaseNode.className='cg-hover-phase';phaseNode.setAttribute('role','status');phaseNode.setAttribute('aria-live','polite');
   const sep=document.createElement('span');sep.className='cg-hover-sep';sep.setAttribute('aria-hidden','true');sep.textContent='·';
   const speedNode=document.createElement('span');speedNode.className='cg-hover-speed';
   caption.append(phaseNode,sep,speedNode);root.append(ring,caption);host.appendChild(root);
   nodes={root,phase:phaseNode,speed:speedNode};paint();
  };
  const meter=streamMeter(attempt,value=>{speed=value;paint()});
  const release=releasePlayback;
  const visibility=new IntersectionObserver(([entry])=>{if(!entry.isIntersecting)cancel()});
  const inside=()=>host.isConnected&&!document.hidden&&(host.matches(':hover')||!!boundary?.matches(':hover'));
  const timer=window.setTimeout(async()=>{
   if(!active||!inside()){cancel();return}
   trace('hover-start',attempt);mount();
   try{
    signal=startSignal();
    const item=lookup(row);
    const v=choose(item.variants||[],p.hover);
    const source=localSource(item,v?.media_id)??localSource(item);
    let local=item.localId||v?.localId;
    if(source){
     const lease=await openLocal(scope,item,source);
     if(!active){release(lease);return}
     id=local=lease;
    }else if(remoteBlocked(item)){cancel();return}
    if(!local){
     phase='prepare';paint();
     const n=await serialized(async()=>{if(!active)return;phase='connecting';paint();trace('resolve',attempt);return desktop.stream(proxy,v?{...item,...v}:item,undefined,meter.part)});
     if(!n){cancel();return}if(!active){release(n);return}id=n;trace('resolved',attempt);
    }
    if(!active||!inside()){cancel();return}

    video=document.createElement('video');video.crossOrigin='anonymous';video.muted=true;video.playsInline=true;
    video.style.cssText='position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#101010;pointer-events:none;z-index:1';
    phase=local?'local':'loading';paint();unwatch=monitor(video,attempt);
    video.onwaiting=video.onseeking=()=>{signal?.waiting();phase='buffering';paint()};
    video.onplaying=()=>{if(active&&!video?.paused){signal?.playing(video);phase='playing';paint()}};
    video.onpause=()=>{if(video?.paused)cancel()};
    video.onended=cancel;video.onerror=fail;video.src=desktop.videoUrl(local||id!);host.appendChild(video);await video.play();
   }catch{fail()}
  },p.delay);
  function fail(){
   if(!active)return;trace('failed',attempt);cancel();
   const note=document.createElement('span');note.className='media-preview-state';note.textContent='预览失败 · 点击重试';
   host.appendChild(note);window.setTimeout(()=>note.remove(),2000);
  }
  const cancel=()=>{
   if(!active)return;active=false;clearTimeout(timer);surface.removeEventListener('mouseleave',cancel);
   visibility.disconnect();
   signal?.end();
   unwatch?.();meter.close();badge?.remove();nodes?.root.remove();nodes=undefined;trace('hover-stop',attempt);activity(false);
   if(video){video.pause();video.removeAttribute('src');video.load();video.remove()}if(id)release(id);
  };
  visibility.observe(host);
  surface.addEventListener('mouseleave',cancel);stop.current=cancel;
 },[lookup,player,proxy,scope]);
 useEffect(()=>()=>stop.current(),[view,proxy,scope]);
 useEffect(()=>{if(!player)return;activity(true);return()=>activity(false)},[player?.id]);
 useEffect(()=>{
  const handoff=()=>stop.current();
  window.addEventListener('media-handoff',handoff);
  window.addEventListener('media-pause',handoff);
  window.addEventListener('pagehide',handoff);
  window.addEventListener('player-exit',handoff);
  return ()=>{
   opening.current?.end();
   window.removeEventListener('pagehide',handoff);window.removeEventListener('player-exit',handoff);
   window.removeEventListener('media-handoff',handoff);window.removeEventListener('media-pause',handoff);
  };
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
  const signal=startSignal();
  opening.current?.end();opening.current=signal;
  stop.current();
  const initial=lookup(row),list=rows.map(lookup),id=++serial.current;
  const cursor=session?.next;
  if(!remoteBlocked(row)&&groupPager&&session&&cursor&&Number.isSafeInteger(cursor)&&cursor>1&&row.peer===groupPager.group&&
     (groupPager.root===undefined||groupPager.root===session.root)&&list.every(r=>r.peer===row.peer)){
   pagerRef.current={id,pager:groupPager,session,cursor,busy:false,done:false};
  }else pagerRef.current=null;
  const next:PlayerState={initial,rows:list,id};
  playerRef.current=next;setPlayer(next);
 };
 const close=()=>{opening.current?.end();opening.current=undefined;pagerRef.current=null;playerRef.current=undefined;setPlayer(undefined)};
 const context={scope,proxy,open,
  toggle:(row:Row)=>store.toggle(row),favorite:(row:Row)=>store.favorite(row),progress:(row:Row)=>store.progress(row),position:(row:Row)=>store.position(row),record:(row:Row,s:number,d:number)=>store.record(row,s,d),
  download,
  local:(row:Row)=>{if(row.catalog)return !!localSource(row);const r=lookup(row);return !!r.localId||!!r.variants?.some(v=>v.localId)},
  folder:(row:Row)=>{
   if(row.catalog){
    const source=localSource(row,row.media_id)??localSource(row);
    if(!source){setNotice('当前版本没有可定位的本地文件');return}
    const [account,root]=JSON.parse(scope);
    void desktop.catalogFolder(account,root,row,source).catch(e=>setNotice(String(e)));return;
   }
   const r=lookup(row),id=r.localId||r.variants?.find(v=>v.localId)?.localId;
   if(id)void desktop.mediaAction(id,'folder').catch(e=>setNotice(String(e)));
  },hover};
 return <MediaContext.Provider value={context}>
  {children}
  {(view==='favorites'||view==='watched')&&<Collection store={store} history={view==='watched'}/>}
  {notice&&<p role="alert">{notice}<button onClick={()=>setNotice('')}>关闭</button></p>}
  {player&&<FloatingPlayer key={player.id} opening={opening.current} initial={player.initial} rows={player.rows} proxy={proxy} close={close}/>}
 </MediaContext.Provider>;
}
