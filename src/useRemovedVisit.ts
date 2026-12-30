import {useLayoutEffect, useRef, useState} from 'react';
import {desktop, type Tracked, type VisitRequest} from './desktop';
import {accessReason} from './trackingAccess';

// Only a direct user action creates intent. Re-rendering a cached selection,
// clearing search, switching tabs back or changing a directory cannot do so.
export function useRemovedVisit(account:string,root:string,generation:number,row:Tracked|undefined,
 active:boolean,proxy:string,warn:(message:string)=>void){
 const [intent,setIntent]=useState<VisitRequest>();
 const [accepted,setAccepted]=useState<VisitRequest>();
 const serial=useRef(Promise.resolve());
 const current=active&&intent&&row?.removed&&!accessReason(row)&&intent.account===account&&intent.root===root&&intent.generation===generation&&
  intent.peer===row.peer&&intent.revision===row.revision&&intent.rootEpoch===row.rootEpoch?intent:undefined;
 function open(group:Tracked){
  setIntent({account,root,generation,peer:group.peer,revision:group.revision,rootEpoch:group.rootEpoch,visit:crypto.randomUUID(),open:true});
 }
 useLayoutEffect(()=>{
  if(!current){setIntent(undefined);setAccepted(undefined);return}
  let live=true;
  // Serialize only the local open/close IPC, not transport. A close while the
  // first IPC is pending must not leave a live grant or revoke the next visit.
  serial.current=serial.current.then(async()=>{
   if(!live)return;
   try{await desktop.visit(current,proxy);if(live)setAccepted(current)}
   catch(e){if(live){setIntent(undefined);warn(`暂时只能查看本地缓存：${String(e)}`)}}
  });
  return ()=>{
   live=false;
   serial.current=serial.current.then(()=>desktop.visit({...current,open:false},proxy)).catch(()=>warn('关闭群组访问失败，请重新检查账号状态'));
  };
 },[current,proxy,warn]);
 return {open,close:()=>setIntent(undefined),visit:accepted===current?current?.visit:undefined,pending:!!current&&accepted!==current};
}
