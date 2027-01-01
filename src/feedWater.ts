import {useLayoutEffect, useRef, useState, type RefObject} from 'react';
import type {Preview} from './desktop';

export type Water = {
  revision:string; screen:number; first:number; visible:number; fast:boolean;
  covers:number; margin:number; away?:boolean;
};
const empty:Water={revision:'',screen:1,first:0,visible:0,fast:false,covers:0,margin:0};
export function target(w:Water){return Math.max(100,w.screen*(w.fast?18:10))}

// Measure the filtered grid, not the wire page. Binary search avoids scanning
// every card on a scroll. Remaining rows may have different heights.
export function useFeedWater(root:RefObject<HTMLDivElement|null>, columns:number, signature:string,
  revision:string, report?: (value:Water)=>void){
  const [water,set]=useState(empty);
  const motion=useRef({time:0,y:0,until:0,revision:''});
  useLayoutEffect(()=>{
    const shell=root.current;
    if(!shell||!report)return;
    const host=shell.closest('main');
    // Date headings occupy full grid rows but are not media or cursor slots.
    const slots=shell.querySelectorAll<HTMLElement>('.candidate-grid > .candidate-slot');
    let frame=0,timer=0;
    const measure=()=>{
      frame=0;
      const documentScroll=host&&getComputedStyle(host).overflowY==='visible';
      const height=documentScroll?innerHeight:host?.clientHeight||innerHeight, top=documentScroll?0:host?.getBoundingClientRect().top??0;
      const y=documentScroll?scrollY:host?.scrollTop??scrollY, now=Date.now(), prev=motion.current;
      const dt=now-prev.time;
      let until=prev.revision===revision?prev.until:0;
      if(prev.revision===revision&&dt>=0&&((dt<600&&y-prev.y>height*Math.max(.15,dt/500))||y-prev.y>=height))until=now+1500;
      motion.current={time:now,y,until,revision};
      if(until>now){clearTimeout(timer);timer=window.setTimeout(schedule,until-now+1)}
      const visible=slots.length;
      let lo=0,hi=visible;
      const slot=(index:number)=>slots[index];
      while(lo<hi){
        const mid=(lo+hi)>>>1;
        if(slot(mid).getBoundingClientRect().bottom<=top+4)lo=mid+1;
        else hi=mid;
      }
      const first=lo;
      // A short day may end before a full row. Measure the next actual row,
      // not the nth card in a later section, for the prefetch estimate.
      let across=1;
      while(across<Math.min(columns,visible)&&slot(across).offsetTop===slot(0).offsetTop)across++;
      const pitch=visible>across?slot(across).offsetTop-slot(0).offsetTop:visible?slot(0).offsetHeight+12:height/2;
      const screen=Math.max(1,Math.round(height/Math.max(1,pitch)))*(visible>across?across:columns);
      let covers=0;
      for(let i=first;i<Math.min(visible,first+screen);i++){
        const image=slot(i).querySelector('img');
        if(image?.complete&&Math.max(image.naturalWidth,image.naturalHeight)>=200)covers++;
      }
      // Narrow workspaces scroll the document rather than the pane.
      const away=documentScroll ? (host?.getBoundingClientRect().top??0)<-1 : y>1;
      const value={revision,screen,first,visible,fast:until>now,covers,margin:height*4,away};
      set(old=>JSON.stringify(old)===JSON.stringify(value)?old:value);
    };
    function schedule(){if(!frame)frame=requestAnimationFrame(measure)}
    const observer=new ResizeObserver(schedule);
    observer.observe(shell);if(host)observer.observe(host);
    window.addEventListener('scroll',schedule,true);
    shell.addEventListener('load',schedule,true);
    measure();
    return ()=>{
      observer.disconnect();cancelAnimationFrame(frame);clearTimeout(timer);
      window.removeEventListener('scroll',schedule,true);
      shell.removeEventListener('load',schedule,true);
    };
  },[root,columns,signature,revision,report]);
  useLayoutEffect(()=>{if(water.revision===revision)report?.(water)},[report,water,revision]);
  return water;
}

// In-flight checks are shared even on manual refresh. A completed check is
// only a hint to reread SQLite, never a source of display rows.
const heads=new Map<string,{request:Promise<Preview|undefined>;expires:number}>();
export function verifyHead(key:string,force:boolean,start:()=>Promise<Preview|undefined>){
  const now=Date.now();
  for(const [id,item] of heads)if(item.expires<=now)heads.delete(id);
  const prior=heads.get(key);
  if(prior&&(!force||prior.expires===Infinity))return prior.request;
  const entry={request:start(),expires:Infinity};
  heads.set(key,entry);
  entry.request.then(page=>{
    if(page)entry.expires=Date.now()+30000;
    else heads.delete(key);
  },()=>heads.delete(key));
  return entry.request;
}
