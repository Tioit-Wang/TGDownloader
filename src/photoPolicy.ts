import {useSyncExternalStore} from 'react';

export type PhotoRequest={mode:'economy'|'balanced'|'hd';width:number;height:number;dpr:number;fullKiB:number};
type Policy=Pick<PhotoRequest,'mode'|'fullKiB'>;
const key='photo-preview-v1';
export const maxFullKiB=720; // engine/cover.rs LIMIT
export function validCap(value:number){return Number.isInteger(value)&&value>=0&&value<=maxFullKiB}
function read():Policy{
 try{
  const {mode,fullKiB}=JSON.parse(localStorage.getItem(key)??'null')??{};
  if((mode==='economy'||mode==='balanced'||mode==='hd')&&validCap(fullKiB))return {mode,fullKiB};
 }catch{/* No persisted preferences available. */}
 return {mode:'hd',fullKiB:96};
}
let policy=read();
const listeners=new Set<()=>void>();
function subscribe(listener:()=>void){listeners.add(listener);return ()=>{listeners.delete(listener)}}
function publish(next:Policy){
 if(next.mode===policy.mode&&next.fullKiB===policy.fullKiB)return;
 policy=next;listeners.forEach(listener=>listener());
}
window.addEventListener('storage',event=>{if(event.key===key||event.key===null)publish(read())});
export function photoPolicy(){return policy}
export function usePhotoPolicy(enabled=true){return useSyncExternalStore(subscribe,()=>enabled?policy:undefined)}
export function savePhotoPolicy(next:Policy){
 if(!validCap(next.fullKiB))return false;
 try{localStorage.setItem(key,JSON.stringify(next))}catch{return false}
 publish(next);return true;
}
