import {useLayoutEffect,useRef,type RefObject} from 'react';
import type {SearchPage} from './ResourceSearch';

// Local pages should arrive before the four-screen cover window reaches the
// tail. Measure distance in screens, not items: an album can span several rows.
export function useSearchPaging(page:SearchPage|undefined,more:RefObject<()=>void>){
 const tail=useRef<HTMLDivElement>(null);
 useLayoutEffect(()=>{
  const marker=tail.current;
  if(!marker||!page?.after)return;
  const pane=marker.closest('main');
  let timer:number|undefined,observer:IntersectionObserver|undefined,sent=false,live=true;
  function watch(){
   clearTimeout(timer);observer?.disconnect();
   if(!live||sent||document.hidden||!marker)return;
   const root=pane&&getComputedStyle(pane).overflowY!=='visible'?pane:null;
   const margin=(root?.clientHeight||innerHeight)*5;
   observer=new IntersectionObserver(entries=>{
    clearTimeout(timer);
    if(!live||sent||!entries[entries.length-1]?.isIntersecting)return;
    timer=window.setTimeout(()=>{
     if(!live||sent||document.hidden||document.querySelector('dialog[open]'))return;
     if(marker.getBoundingClientRect().top>(root?.getBoundingClientRect().bottom??innerHeight)+margin)return;
     sent=true;more.current();
    },180);
   },{root,rootMargin:`0px 0px ${margin}px 0px`});
   observer.observe(marker);
  }
  const resize=new ResizeObserver(watch);
  if(pane)resize.observe(pane);
  window.addEventListener('resize',watch);
  document.addEventListener('visibilitychange',watch);
  document.addEventListener('close',watch,true);
  watch();
  return ()=>{
   live=false;clearTimeout(timer);observer?.disconnect();resize.disconnect();
   window.removeEventListener('resize',watch);
   document.removeEventListener('visibilitychange',watch);
   document.removeEventListener('close',watch,true);
  };
 },[page,more]);
 return tail;
}
