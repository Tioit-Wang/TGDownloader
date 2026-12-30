import {useLayoutEffect,useRef} from 'react';
import type {Tracked} from './desktop';
import {cadenceFocus} from './cadenceBridge';
import {discoveryWatch} from './discoveryWatch';

// No renderer clock or heartbeat. Tracked rows are display hints only, never a
// substitute for the native authorization and connection-local visit checks.
export function useDiscovery(account:string,root:string,generation:number,groups:Tracked[],proxy:string,warn:(message:string)=>void,peer:string|null=null,visit?:string){
 const current=useRef({groups,warn});
 useLayoutEffect(()=>{current.current={groups,warn}});
 const ready=!!account.trim()&&!!root.trim()&&Number.isSafeInteger(generation)&&generation>0&&!!proxy.trim();
 useLayoutEffect(()=>{
  if(!ready)return;
  return discoveryWatch(account,generation,root,proxy.trim(),()=>current.current.groups,message=>current.current.warn(message));
 },[ready,account,generation,root,proxy]);
 useLayoutEffect(()=>{
  if(!ready)return;
  let live=true;
  const enter=()=>{void cadenceFocus(account,generation,peer,visit).catch(()=>{if(live)current.current.warn('当前群更新未启动，请重新打开群组。')})};
  const leave=()=>{if(peer)void cadenceFocus(account,generation,null).catch(()=>{})};
  const resume=(event:PageTransitionEvent)=>{if(event.persisted&&!visit)enter()};
  enter();
  window.addEventListener('pagehide',leave);
  window.addEventListener('pageshow',resume);
  return ()=>{
   window.removeEventListener('pagehide',leave);
   window.removeEventListener('pageshow',resume);
   leave();
   live=false;
  };
 },[ready,account,generation,root,proxy,peer,visit]);
}
