import {useLayoutEffect,useRef,useState} from 'react';
import {desktop,type Row} from './desktop';
import {mediaActive,coverRead} from './browseCache';
import {trace} from './mediaTrace';
import {useMedia} from './mediaContext';
import {startLocalVideoCover,type CoverJob} from './localVideoCover';
import {scopeKeyOf} from './CollectionStore';
import {previewSession,usePreviewWorkspace,type PreviewKey,type PreviewWorkspace} from './previewStore';
import {photoPolicy,usePhotoPolicy,type PhotoRequest} from './photoPolicy';
export {cache} from './previewStore';

type Job={row:Row;photo:PhotoRequest|null;proxy:string;scope:string;visit?:string;live:()=>boolean;retry:()=>void;done:(url:string,save?:boolean)=>void;warn:(message:string)=>void};
const waiting=new Set<Job>();let running=false;
export function coverKey(scope:string,row:Row){
 return JSON.stringify([scopeKeyOf(scope),row.peer,row.message_id,row.catalog?.item??0,
  row.catalog?.version??row.media_id,row.media_id,row.size,row.localId,row.kind]);
}
function ordinary(row:Row){return !row.localId&&row.media_id?.startsWith('photo:')===true}
function previewKey(scope:string,row:Row,photo?:PhotoRequest|null):PreviewKey{
 const base=coverKey(scope,row);
 const resource=photo?JSON.stringify([base,'photo-v1',photo.mode,photo.width,photo.height,photo.dpr,photo.fullKiB]):base;
 return {peer:row.peer||'local',resource,category:row.kind==='photo'?'photo':'cover',variant:'jpeg'};
}
function remoteAllowed(row:Row){
 return !row.localId&&!!row.peer&&!!row.media_id&&!!row.message_id&&!!row.size&&row.kind!=='file'&&row.kind!=='audio'&&
  !row.catalog?.historical&&(!row.catalog||row.catalog.remote==='normal'||row.catalog.remote==='replaced');
}
export function coversIdle(){return !running&&!waiting.size}
const warming=new Map<string,{scope:string;proxy:string;live:()=>boolean;request:Promise<string|undefined>}>();
export async function warmCover(scope:string,proxy:string,row:Row,canStart:()=>boolean,stillCurrent:()=>boolean){
 const session=previewSession(scope);
 if(!session||session.localOnly||!remoteAllowed(row))return;
 // No mounted card during idle warming: use the engine's nominal box, never a wildcard.
 const policy=photoPolicy(),photo=ordinary(row)?{...policy,width:400,height:300,dpr:window.devicePixelRatio}:null;
 const key=previewKey(scope,row,photo),live=()=>session.current()&&stillCurrent()&&(!photo||policy===photoPolicy());
 if(await session.cache(key,undefined,live)||!live()||!coversIdle()||!canStart())return;
 const request=desktop.covers(proxy,row.peer!,[row],true,undefined,[photo]).then(async ([image])=>{
  if(!image||!live())return;
  if(typeof image!=='string'){
   if(image.warning)session.onWarning?.(`预览缓存未写入：${image.warning}`);
   return `data:image/jpeg;base64,${image.temporary}`;
  }
  const url=`data:image/jpeg;base64,${image}`;
  if(await session.cache(key,url,live))trace('idle-cover',0,1);
  return live()?url:undefined;
 });
 warming.set(key.resource,{scope,proxy,live,request});
 try{await request}finally{if(warming.get(key.resource)?.request===request)warming.delete(key.resource)}
}
async function pump(){
 if(running||!waiting.size||mediaActive)return;running=true;
 try{
  await coverRead(async()=>{
   for(const job of waiting)if(!job.live())waiting.delete(job);
   const first=[...waiting][0];if(!first||document.hidden||mediaActive)return;
   // Limit head-of-line blocking when the pointer lands on a cold grid.
   const jobs=[...waiting].filter(j=>j.row.peer===first.row.peer&&j.proxy===first.proxy&&j.scope===first.scope&&j.visit===first.visit).slice(0,4);
   jobs.forEach(j=>waiting.delete(j));
   // Keep the IPC batch bounded to two. Rust admits each fork against
   // the same physical budget as page reads and playback.
   await Promise.allSettled([jobs.slice(0,2),jobs.slice(2)].filter(batch=>batch.length).map(async batch=>{
    const images=await desktop.covers(first.proxy,first.row.peer!,batch.map(j=>j.row),false,first.visit,batch.map(j=>j.photo)).catch(error=>{
     // Native policy/permission failures are strings. Only retry transient reads.
     if(error instanceof Error||error==='读取失败，请稍后重试')batch.forEach(j=>j.retry());
     return undefined;
    });
    if(!images)return;
    batch.forEach((j,i)=>{
     if(!j.live())return;
     const image=images[i];if(!image){j.retry();return}
     if(typeof image==='string')j.done(`data:image/jpeg;base64,${image}`,true);
     else {
      j.done(`data:image/jpeg;base64,${image.temporary}`);
      if(image.warning)j.warn(`预览缓存未写入：${image.warning}`);
     }
    });
   }));
  });
 }catch{/* A failed cover must never block playback. */}
 finally{running=false;if(waiting.size&&!document.hidden&&!mediaActive)setTimeout(pump,60)}
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden)void pump()});
window.addEventListener('media-activity',()=>{if(!mediaActive)setTimeout(pump,250)});

export default function Cover({row,localOnly=false,ahead}:{row:Row;localOnly?:boolean;ahead?:number}){
 const {proxy,scope}=useMedia();const ref=useRef<HTMLImageElement>(null);
 const registration=usePreviewWorkspace();
 const localVideo=!!row.localId&&row.kind==='video';
 const policy=usePhotoPolicy(ordinary(row));
 const key=coverKey(scope,row);
 const remote=!localOnly&&!registration?.localOnly&&remoteAllowed(row);
 // Only accept in-memory images here: a URL assigned to <img> could otherwise
 // bypass the local-only policy without ever calling media_covers.
 const inline=!localVideo&&row.imageUrl&&/^(data:image\/(jpeg|png|webp|gif);base64,|blob:)/.test(row.imageUrl)?row.imageUrl:undefined;
 type Result={key:string;registration?:PreviewWorkspace;url?:string;warning?:string};
 const [src,set]=useState<Result>();
 useLayoutEffect(()=>{
  const el=ref.current,session=previewSession(scope,registration);
  if(!el||inline||!session)return;
  let current:Job|undefined,frame:CoverJob|undefined,disposed=false;
  let retryTimer:number|undefined;
  let visible=false;
  const load=()=>{
   if(disposed||!session.current())return;
   const photo=policy?{...policy,width:el.clientWidth,height:el.clientHeight,dpr:window.devicePixelRatio}:null;
   if(visible&&photo&&current?.photo&&current.photo.width===photo.width&&current.photo.height===photo.height&&current.photo.dpr===photo.dpr)return;
   window.clearTimeout(retryTimer);
   if(current)waiting.delete(current);current=undefined;
   frame?.cancel();frame=undefined;
   if(localVideo)set(undefined);
   if(!visible||(photo&&(!photo.width||!photo.height)))return;
   const identity=previewKey(scope,row,photo);
   const live=()=>current===job&&session.current()&&(!policy||policy===photoPolicy());
   const update=(patch:Partial<Result>)=>set(old=>({...(old?.key===key&&old.registration===registration?old:{}),key,registration,...patch}));
   const warn=(warning:string)=>{update({warning});registration?.onWarning?.(warning)};
   let retries=0;
   const retry=()=>{
    if(!live()||retries>=2)return;
    retryTimer=window.setTimeout(()=>{
     if(!live())return;
     waiting.add(job);void pump();
    },retries++===0?800:3200);
   };
   const job:Job={scope,proxy,row,photo,visit:registration?.visit,live,warn,retry,done:(url,save)=>{
    if(!live())return;
    update({url});if(!localVideo&&!photo)obs.disconnect();
    if(save)void session.cache(identity,url,live,warn);
   }};current=job;
   if(localVideo){
    frame=startLocalVideoCover(scope,row,(resource,value)=>session.cache({peer:'local',resource,category:'cover',variant:'jpeg'},value,live,warn));
    void frame.promise.then(entry=>{if(entry?.status==='ready')job.done(entry.src)});
    return;
   }
   void session.cache(identity,undefined,live,warn).then(async url=>{
    if(!live())return;
    if(url)return job.done(url);
    if(photo){
     // A pre-policy JPEG remains readable offline but never satisfies an exact request.
     const legacy=await session.cache(previewKey(scope,row),undefined,live,warn);
     if(!live())return;
     if(legacy)update({url:legacy});
    }
    if(row.localId&&row.kind==='photo'){
     void desktop.mediaAction(row.localId,'thumb').then(image=>job.done(image,true)).catch(()=>{});return;
    }
    if(!remote)return;
    const pending=warming.get(identity.resource);
    if(pending?.scope===scope&&pending.proxy===proxy&&pending.live()){
     const warmed=await pending.request.catch(()=>undefined);
     if(!live())return;
     if(warmed&&pending.live())return job.done(warmed);
    }
    waiting.add(job);setTimeout(pump,90);
   });
  };
  const obs=new IntersectionObserver(([e])=>{visible=e.isIntersecting;load()},
   ahead===undefined?{rootMargin:'180px'}:{root:el.closest('main'),rootMargin:`0px 0px ${Math.max(0,Math.ceil(ahead))}px 0px`});obs.observe(el);
  const resize=policy?new ResizeObserver(()=>{if(visible)load()}):undefined;
  resize?.observe(el);
  let resolution:MediaQueryList|undefined;
  function watchDpr(){
   resolution=matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
   resolution.addEventListener('change',watchDpr,{once:true});
   if(visible)load();
  }
  if(policy)watchDpr();
  return ()=>{disposed=true;obs.disconnect();resize?.disconnect();resolution?.removeEventListener('change',watchDpr);
   window.clearTimeout(retryTimer);
   frame?.cancel();if(current)waiting.delete(current);current=undefined};
 },[key,scope,proxy,inline,localVideo,remote,registration,ahead,policy]);
 const shown=src?.key===key&&src.registration===registration?src:undefined;
 // A stripped JPEG is only a placeholder: never cache it or skip the full request.
 const poster=!localVideo&&row.poster&&row.poster.length<=12288&&/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(row.poster)
  ?`data:image/jpeg;base64,${row.poster}`:undefined;
 const url=inline||shown?.url||poster;
 const style=policy?{objectFit:'contain' as const,transform:'none',width:'100%',height:'100%'}:undefined;
 return <img ref={ref} alt="" src={url} title={shown?.warning} style={url?style:{...style,visibility:'hidden',width:'100%',height:'100%'}} decoding="async" draggable={false}/>;
}
