import {useLayoutEffect,useRef,type RefObject} from 'react';
import type {GridReading, Slot} from './readingBridge';

// Track the first fully visible row. A clipped row above it must not replace
// a positive saved offset. Prefer the same logical slot on a reflow.
type Point=Slot & {offset:number};
export function useReadingPosition(root:RefObject<HTMLDivElement|null>,reading:GridReading|undefined,layout:string){
 const point=useRef<Point|undefined>(undefined);
 const applied=useRef<GridReading['jump']|undefined>(undefined);
 const report=useRef(reading?.report);
 report.current=reading?.report;
 const jump=reading?.jump;
 useLayoutEffect(()=>{
  const slot=jump?.target;
  if(!jump?.highlight||!slot)return;
  const el=root.current?.querySelector<HTMLElement>(`.candidate-slot[data-message="${slot.message}"][data-item="${slot.item}"]`);
  if(!el)return;
  el.dataset.located='true';
  el.querySelector<HTMLElement>('.candidate-open')?.focus({preventScroll:true});
  const clear=()=>{delete el.dataset.located};
  const timer=window.setTimeout(clear,3000);
  return ()=>{window.clearTimeout(timer);clear()};
 },[root,jump]);
 useLayoutEffect(()=>{
  const shell=root.current;
  const host=shell?.closest('main');
  if(!jump||!host||!shell)return;
  const slots=Array.from(shell.querySelectorAll<HTMLElement>('.candidate-slot[data-message]'));
  if(!slots.length)return;
  let timer=0,frame=0;
  const doc=getComputedStyle(host).overflowY==='visible';
  const scroller=doc?window:host;
  const offset=(el:HTMLElement)=>el.getBoundingClientRect().top-(doc?0:host.getBoundingClientRect().top);
  const index=new Map(slots.map(el=>[`${el.dataset.message}:${el.dataset.item}`,el]));
  const find=(slot:Slot)=>index.get(`${slot.message}:${slot.item}`);
  const read=(el:HTMLElement):Point=>({message:Number(el.dataset.message),item:Number(el.dataset.item),published:Number(el.dataset.published),offset:offset(el)});
  function sample(save=false){
   if(!host!.clientHeight||!shell!.getClientRects().length)return;
   let a=0,b=slots.length;
   while(a<b){const mid=(a+b)>>>1;if(offset(slots[mid])<-.5)a=mid+1;else b=mid}
   let el=slots[a];
   if(!el||offset(el)>=(doc?window.innerHeight:host!.clientHeight))el=slots[Math.max(0,a-1)];
   const prior=point.current&&find(point.current);
   if(prior&&(Math.abs(offset(prior)-offset(el))<.5||Math.abs(offset(prior)-point.current!.offset)<.5))el=prior;
   const p=read(el);
   if(!Number.isSafeInteger(p.published)||!p.message)return;
   point.current=p;
   report.current?.(p,p.offset,save);
  }
  function schedule(){
   if(!frame)frame=requestAnimationFrame(()=>{frame=0;sample()});
   clearTimeout(timer);timer=window.setTimeout(()=>sample(true),220);
  }
  const fresh=applied.current!==jump;
  const target=fresh?jump.target:point.current;
  if(fresh&&jump.top){point.current=undefined;host.scrollTop=0}
  else if(target){
   // Secondary, local-only view filters can hide the SQL-selected slot.
   const el=find(target)??(fresh&&jump.highlight?undefined:slots.reduce((nearest,next)=>
    Math.abs(Number(next.dataset.published)-target.published)<Math.abs(Number(nearest.dataset.published)-target.published)?next:nearest));
   if(el){
    if(fresh&&jump.highlight){
     el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
    }else{
     const wanted=fresh?jump.offset:point.current!.offset;
     scroller.scrollBy({top:offset(el)-wanted,behavior:'instant'});
    }
    point.current=read(el);
   }
  }
  applied.current=jump;
  sample();
  schedule();
  const leave=()=>sample(true);
  const visibility=()=>{if(document.hidden)leave()};
  scroller.addEventListener('scroll',schedule,{passive:true});
  window.addEventListener('pagehide',leave);
  document.addEventListener('visibilitychange',visibility);
  return ()=>{
   clearTimeout(timer);cancelAnimationFrame(frame);
   scroller.removeEventListener('scroll',schedule);
   window.removeEventListener('pagehide',leave);
   document.removeEventListener('visibilitychange',visibility);
  };
 },[root,jump,layout]);
 useLayoutEffect(()=>()=>{
  const p=point.current;
  if(p)report.current?.(p,p.offset,true);
 },[]);
}
