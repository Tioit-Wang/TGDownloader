import {useLayoutEffect,useState,type RefObject} from 'react';

// Albums, expanded captions and resource grids have different row heights. Use
// actual row edges for the feed's two screens above / four below window.
type WindowState={key:string;first:number;end:number;ahead:number;started:boolean};
export function useSearchCovers(root:RefObject<HTMLElement|null>,key:string|undefined,signature:string|number,selector:string){
 const [windowState,set]=useState<WindowState>();
 useLayoutEffect(()=>{
  const shell=root.current;
  if(!shell||key===undefined){set(undefined);return}
  const identity=key;
  const pane=shell.closest('main');
  const slots=shell.querySelectorAll<HTMLElement>(selector);
  const scroller=()=>pane&&getComputedStyle(pane).overflowY!=='visible'?pane:document.scrollingElement;
  let frame=0,last=scroller()?.scrollTop??0;
  function measure(){
   frame=0;
   const host=scroller();
   const height=host?.clientHeight||innerHeight;
   const top=host===pane&&pane?pane.getBoundingClientRect().top:0;
   function lowerBound(before:(rect:DOMRect)=>boolean){
    let lo=0,hi=slots.length;
    while(lo<hi){const mid=(lo+hi)>>>1;if(before(slots[mid].getBoundingClientRect()))lo=mid+1;else hi=mid}
    return lo;
   }
   const first=lowerBound(r=>r.bottom<top-height*2),end=lowerBound(r=>r.top<=top+height*5);
   const ahead=height*4;
   set(old=>old?.key===identity&&old.first===first&&old.end===end&&old.ahead===ahead?old:
    {key:identity,first,end,ahead,started:old?.key===identity&&old.started});
  }
  const schedule=()=>{if(!frame)frame=requestAnimationFrame(measure)};
  const start=()=>set(old=>old?.key===identity&&!old.started?{...old,started:true}:old);
  function scroll(event:Event){
   const host=scroller();
   if(!host||(event.target===document?document.scrollingElement:event.target)!==host)return;
   if(host.scrollTop>last)start();
   last=host.scrollTop;schedule();
  }
  // A single short result may have no scrollbar. A downward wheel gesture
  // over that list still expresses intent to browse, unlike simply typing.
  function wheel(event:WheelEvent){
   const host=scroller();
   if(event.deltaY>0&&!event.ctrlKey&&host&&host.scrollHeight<=host.clientHeight+1)start();
  }
  const resize=new ResizeObserver(schedule);
  resize.observe(shell);if(pane)resize.observe(pane);
  window.addEventListener('scroll',scroll,true);
  shell.addEventListener('wheel',wheel,{passive:true});
  window.addEventListener('resize',schedule);
  measure();
  return ()=>{
   resize.disconnect();cancelAnimationFrame(frame);
   window.removeEventListener('scroll',scroll,true);
   shell.removeEventListener('wheel',wheel);
   window.removeEventListener('resize',schedule);
  };
 },[root,key,signature,selector]);
 return windowState?.key===key?windowState:undefined;
}
