import {useEffect,useRef,useState} from 'react';
import {desktop,type Row} from './desktop';
import {serialized} from './browseCache';
import {useMedia} from './mediaContext';
import {startLocalVideoCover,type CoverJob} from './localVideoCover';
import {scopeKeyOf} from './CollectionStore';

const cap=5*1024**3;
let opened:Promise<IDBDatabase>|undefined;
function database(){
 return opened??=new Promise<IDBDatabase>((resolve,reject)=>{
  const q=indexedDB.open('tg-cover-v1',1);
  q.onupgradeneeded=()=>{q.result.createObjectStore('covers').createIndex('at','at');q.result.createObjectStore('meta')};
  q.onerror=()=>reject(q.error);q.onsuccess=()=>resolve(q.result);
 });
}
export async function cache(key:string,value?:string,limit=cap){
 const db=await database();
 return new Promise<string|undefined>((resolve,reject)=>{
  const tx=db.transaction(['covers','meta'],'readwrite');
  const store=tx.objectStore('covers'),meta=tx.objectStore('meta');
  const clock=meta.get('clock');
  const get=store.get(key),size=meta.get('size');let result:string|undefined;
  tx.onabort=()=>reject(tx.error);tx.oncomplete=()=>resolve(result);
  size.onsuccess=()=>{
   const cached=get.result as {src:string;bytes:number;at:number}|undefined;
   result=value||cached?.src;
   if(!result)return;
   const bytes=result.length*2;
   const previous=cached?.bytes||0;
   // Serialize access order even across tabs, wall-clock rollback and same-ms hits.
   const at=Math.max(Date.now(),(clock.result??0)+1);
   meta.put(at,'clock');
   store.put({src:result,bytes,at},key);
   let total=(size.result||0)+bytes-previous;
   if(total<=limit){meta.put(total,'size');return}
   const q=store.index('at').openCursor();q.onsuccess=()=>{
    const c=q.result;if(c&&total>limit){total-=c.value.bytes;c.delete();c.continue()}else meta.put(total,'size');
   };
  };
 });
}
type Job={key:string;row:Row;proxy:string;scope:string;done:(url:string)=>void};
const waiting=new Set<Job>();let running=false;
async function pump(){
 if(running||!waiting.size)return;running=true;
 try{
  await serialized(async()=>{
   const first=[...waiting][0];if(!first||document.hidden)return;
   const jobs=[...waiting].filter(j=>j.row.peer===first.row.peer&&j.proxy===first.proxy&&j.scope===first.scope).slice(0,4);
   jobs.forEach(j=>waiting.delete(j));
   const images=await desktop.covers(first.proxy,first.row.peer!,jobs.map(j=>j.row));
   jobs.forEach((j,i)=>{const b64=images[i];if(!b64)return;
    const url=`data:image/jpeg;base64,${b64}`;j.done(url);void cache(j.key,url).catch(()=>{});
   });
  });
 }catch{/* A failed cover must never block playback. */}
 finally{running=false;if(waiting.size&&!document.hidden)setTimeout(pump,60)}
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden)void pump()});
export default function Cover({row}:{row:Row}){
 const {proxy,scope}=useMedia();const ref=useRef<HTMLImageElement>(null);
 const localVideo=!!row.localId&&row.kind==='video';
 const key=JSON.stringify([scopeKeyOf(scope),row.peer,row.message_id,row.media_id,row.size,row.localId,row.kind]);
 const [src,set]=useState<{key:string;url:string}>();
 useEffect(()=>{
  const el=ref.current;if(!el||(!localVideo&&row.imageUrl))return;
  let current:Job|undefined,frame:CoverJob|undefined;
  const obs=new IntersectionObserver(([e])=>{
   if(current)waiting.delete(current);current=undefined;
   frame?.cancel();frame=undefined;
   if(localVideo)set(undefined);
   if(!e.isIntersecting)return;
   const job:Job={scope,proxy,key,row,done:url=>{if(current===job){set({key,url});if(!localVideo)obs.disconnect()}}};current=job;
   if(localVideo){
    frame=startLocalVideoCover(scope,row,cache);
    void frame.promise.then(entry=>{if(entry?.status==='ready')job.done(entry.src)});
    return;
   }
   void cache(key).catch(()=>undefined).then(url=>{
    if(job!==current)return;
    if(url)return job.done(url);
    if(row.localId&&row.kind==='photo'){void desktop.mediaAction(row.localId,'thumb').then(job.done).catch(()=>{});return}
    if(!row.peer||!row.media_id||!row.message_id||!row.size||row.kind==='file'||row.kind==='audio')return;
    waiting.add(job);setTimeout(pump,90);
   });
  },{rootMargin:'180px'});obs.observe(el);
  return ()=>{obs.disconnect();frame?.cancel();if(current)waiting.delete(current);current=undefined};
 },[key,proxy,row.imageUrl,localVideo]);
 const url=(!localVideo&&row.imageUrl)||(src?.key===key?src.url:undefined);
 return <img ref={ref} alt="" src={url} style={url?undefined:{visibility:'hidden',width:'100%',height:'100%'}} decoding="async" draggable={false}/>;
}
