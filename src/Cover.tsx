import {useLayoutEffect,useRef,useState} from 'react';
import {desktop,coverBatchSize,type CoverReply,type Row} from './desktop';
import {requestCovers,inFlight,flightKey,type RequestSlot} from './coverRequests';
import {enqueue,forget,coversIdle,viewerBusy,shareHD,type Job} from './coverScheduler';
export {coversIdle,holdGridCovers} from './coverScheduler';
import {mediaActive,coverRead} from './browseCache';
import {trace} from './mediaTrace';
import {useMedia} from './mediaContext';
import {extractFrame,startLocalVideoCover,type CoverJob} from './localVideoCover';
import {scopeKeyOf} from './CollectionStore';
import {previewSession,usePreviewWorkspace,type PreviewKey,type PreviewWorkspace} from './previewStore';
import {localSource,remoteBlocked} from './catalogPlayback';
import {photoPolicy,usePhotoPolicy,type PhotoRequest} from './photoPolicy';
export {cache} from './previewStore';

import {requestFrame,scheduleFrames,usableCover,coverIssue} from './remoteVideoCover';
import {classify,type Failure,type RecordEvent} from './comparisonDiagnostics';
export function coverKey(scope:string,row:Row){
 return JSON.stringify([scopeKeyOf(scope),row.peer,row.message_id,row.catalog?.item??0,
  row.catalog?.version??row.media_id,row.media_id,row.size,row.localId,row.kind]);
}
function ordinary(row:Row){return !row.localId&&row.media_id?.startsWith('photo:')===true}
function comparisonPhoto():PhotoRequest{return {...photoPolicy(),mode:'hd',width:1280,height:960,dpr:1}}
function previewKey(scope:string,row:Row,photo?:PhotoRequest|null,small=false):PreviewKey{
 const visit=!row.localId&&previewSession(scope)?.visit;
 const base=coverKey(visit?JSON.stringify([scope,visit]):scope,row);
 const resource=photo?JSON.stringify([base,'photo-v1',photo.mode,photo.width,photo.height,photo.dpr,photo.fullKiB]):
  small?JSON.stringify([base,'document-small-v1']):base;
 return {peer:row.peer||'local',resource,category:row.kind==='photo'?'photo':'cover',variant:'jpeg'};
}
function remoteAllowed(row:Row){
 return !row.localId&&!!row.peer&&!!row.media_id&&!!row.message_id&&!!row.size&&row.kind!=='file'&&row.kind!=='audio'&&
  !row.catalog?.historical&&(!row.catalog||row.catalog.remote==='normal'||row.catalog.remote==='replaced');
}
type CoverResult=string|{reason:Failure;wait?:number}|undefined;
type Pending=RequestSlot & {finish:(result:CoverReply)=>Promise<CoverResult>};
// Probe before each batch too: the viewport may have filled a miss while we waited.
async function probe(scope:string,proxy:string,row:Row,local:boolean,signal:AbortSignal,record:RecordEvent,thumbnailOnly:boolean):Promise<Pending|CoverResult>{
 const session=previewSession(scope);
 if(!session||signal.aborted)return {reason:'workspace'};
 if(row.imageUrl&&/^(data:image\/(jpeg|png|webp|gif);base64,|blob:)/.test(row.imageUrl)&&await usableCover(row.imageUrl)){record('inline');return row.imageUrl}
 const photo=ordinary(row)?comparisonPhoto():null;
 const key=previewKey(scope,row,photo);
 const valid=()=>!signal.aborted&&session.current();
 const cached=await session.cache(key,undefined,valid,message=>{record('cacheError');session.onWarning?.(message)});
 if(cached&&await usableCover(cached)){record('cacheHit');return cached}
 record('cacheMiss');
 if(local)return;
 if(!valid()||(thumbnailOnly?!session.permitsCheck(row.peer):session.localOnly))return {reason:'offline'};
 if(row.downloadBlocked)return {reason:'blocked'};
 if(!remoteAllowed(row))return {reason:'metadata'};
 if(mediaActive||document.hidden)return {reason:'busy'};
 const id=flightKey(scope,session.generation,proxy,key.resource);
 const pending=warming.get(id);
 if(pending?.live()){
  const url=await pending.request.catch(()=>undefined);
  if(url&&valid()&&pending.live()&&await usableCover(url))return url;
 }
 return {row,photo,id,finish:async result=>{
  if(!valid()||!result)return {reason:'empty'};
  if(typeof result==='object'&&'failure' in result)return {reason:classify(result.failure,'request')};
  let url:string|undefined;
  const frame=typeof result!=='string'&&'frame' in result;
  if(frame){
   if(thumbnailOnly||row.kind!=='video')return {reason:'empty'};
   if(mediaActive||document.hidden)return {reason:'busy'};
   record('frame');
   let id:number;
   try{id=await desktop.previewFrame(proxy,row,session.visit,undefined,()=>valid()&&!mediaActive&&!document.hidden)}catch(error){return {reason:classify(error,'frameOpen')}}
   try{if(valid())url=await extractFrame(id,signal,true)}
   catch(error){return {reason:classify(error,'frameDecode')}}
   finally{await desktop.previewFrame(proxy,undefined,undefined,id)}
  }else url=`data:image/jpeg;base64,${typeof result==='string'?result:result.temporary}`;
  if(!valid()||!url)return;
  const issue=await coverIssue(url);
  if(issue)return {reason:issue};
  if(frame||typeof result==='string'){
   let failed=false;
   await session.cache(key,url,valid,message=>{failed=true;session.onWarning?.(message)});
   if(valid())record(failed?'cacheWriteError':'saved');
  }else record('temporary');
  return valid()?url:undefined;
 }};
}
export async function comparisonBatch(scope:string,proxy:string,rows:Row[],local:boolean,signal:AbortSignal,record:RecordEvent,
 ready?:((index:number,url:string)=>Promise<void>),thumbnailOnly=false):Promise<CoverResult[]>{
 const session=previewSession(scope);
 if(session)signal=AbortSignal.any([signal,session.signal]);
 const valid=()=>!signal.aborted&&session?.current();
 const inputs=await Promise.all(rows.map(row=>probe(scope,proxy,row,local,signal,record,thumbnailOnly)));
 const results:CoverResult[]=inputs.map(v=>typeof v==='object'&&'finish' in v?undefined:v);
 const pending=inputs.flatMap((v,i)=>typeof v==='object'&&'finish' in v?[{...v,i}]:[]);
 if(!pending.length||!valid())return results;
 const peer=pending[0].row.peer!;
 if(pending.some(p=>p.row.peer!==peer)||pending.length>coverBatchSize)throw Error('封面批次范围无效');
 await coverRead(async()=>{
  if(!valid()||mediaActive||document.hidden){for(const p of pending)results[p.i]={reason:'busy'};return}
  await requestCovers(pending,proxy,session?.visit,false,true,signal,async(index,{value,error})=>{
   const p=pending[index];
   if(!valid())return;
   if(error!==undefined){
    const wait=error==='群组核验暂缓5秒'?5:error==='群组核验暂缓10秒'?10:undefined;
    results[p.i]={reason:classify(error,'request'),wait};return;
   }
   try{
    const result=results[p.i]=await p.finish(value);
    if(valid()&&typeof result==='string'){shareHD(p.id,result);await ready?.(p.i,result)}
   }catch(error){results[p.i]={reason:classify(error,'request')}}
  },count=>{record('batches');for(let i=0;i<count;i++)record('remote')});
 });
 return results;
}
const warming=new Map<string,{live:()=>boolean;request:Promise<string|undefined>}>();
export async function warmCover(scope:string,proxy:string,row:Row,canStart:()=>boolean,stillCurrent:()=>boolean,box?:{width:number;height:number}|null){
 const session=previewSession(scope);
 if(!session||session.localOnly||!remoteAllowed(row))return;
 // Viewer prefetch uses its actual box; idle grid warming uses the nominal box.
 const policy=photoPolicy(),photo=ordinary(row)?{...policy,width:box?.width||400,height:box?.height||300,dpr:window.devicePixelRatio}:null;
 const key=previewKey(scope,row,photo),live=()=>session.current()&&stillCurrent()&&(!photo||policy===photoPolicy());
 const id=flightKey(scope,session.generation,proxy,key.resource);
 const busy=()=>box?viewerBusy():!coversIdle();
 if(await session.cache(key,undefined,live)||!live()||busy()||warming.get(id)?.live()||inFlight(id)||!canStart())return;
 const request=desktop.covers(proxy,row.peer!,[row],true,undefined,[photo]).then(async ([image])=>{
  if(!image||!live())return;
  if(typeof image!=='string'){
   if('frame' in image||'failure' in image)return;
   if(image.warning)session.onWarning?.(`预览缓存未写入：${image.warning}`);
   return `data:image/jpeg;base64,${image.temporary}`;
  }
  const url=`data:image/jpeg;base64,${image}`;
  if(row.kind==='video'&&(!await usableCover(url)||!live()))return;
  if(await session.cache(key,url,live))trace('idle-cover',0,1);
  return live()?url:undefined;
 });
 warming.set(id,{live,request});
 try{await request}finally{if(warming.get(id)?.request===request)warming.delete(id)}
}
export default function Cover({row,localOnly=false,ahead,viewer=false,comparison=false,search=false,searchPrefetch=false}:{row:Row;localOnly?:boolean;ahead?:number;viewer?:boolean;comparison?:boolean;search?:boolean;searchPrefetch?:boolean}){
 const {proxy,scope}=useMedia();const ref=useRef<HTMLImageElement>(null);
 const registration=usePreviewWorkspace();
 const localVideo=!!row.localId&&row.kind==='video';
 const policy=usePhotoPolicy(ordinary(row));
 const key=coverKey(scope,row)+(comparison?':comparison':viewer?':viewer':ahead!==undefined?':grid':'');
 const retryCover=row.retryCover&&row.catalog?.remote==='unknown'&&!row.catalog.historical&&row.kind==='video'&&
  !row.localId&&!row.downloadBlocked&&!!row.peer&&!!row.message_id&&!!row.size&&row.media_id?.startsWith('document:');
 const searchViewer=viewer&&!!registration?.searchPeers;
 const allowed=search||searchViewer?!!row.peer&&registration?.searchPeers?.has(row.peer)&&!registration.visit&&!!row.catalog:
  !registration?.searchPeers;
 const localImage=viewer?localSource(row):undefined;
 const remote=!!allowed&&!localOnly&&!registration?.localOnly&&!localImage&&(!searchViewer||!remoteBlocked(row))&&(remoteAllowed(row)||(!search&&retryCover));
 // Only accept in-memory images here: a URL assigned to <img> could otherwise
 // bypass the local-only policy without ever calling media_covers.
 const inline=!localVideo&&row.imageUrl&&/^(data:image\/(jpeg|png|webp|gif);base64,|blob:)/.test(row.imageUrl)?row.imageUrl:undefined;
 // A stripped poster is a temporary local preview, not an exact cache hit.
 // It must never suppress a clearer cover or be persisted under its key.
 const poster=search&&!localVideo&&row.catalog&&!row.catalog.historical&&['normal','replaced'].includes(row.catalog.remote)&&
  typeof row.poster==='string'&&row.poster.length<=12288&&/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(row.poster)?`data:image/jpeg;base64,${row.poster}`:undefined;
 const prefetch=useRef(searchPrefetch),wake=useRef<()=>void>(()=>{});
 useLayoutEffect(()=>{prefetch.current=searchPrefetch;if(searchPrefetch)wake.current()},[searchPrefetch]);
 type State='loading'|'backoff'|'unavailable';
 type Result={key:string;registration?:PreviewWorkspace;url?:string;warning?:string;state?:State};
 const [src,set]=useState<Result>();
 useLayoutEffect(()=>{
  const el=ref.current,session=previewSession(scope,registration);
  if(!el||inline||!session)return;
  let current:Job|undefined,frame:CoverJob|undefined,disposed=false;
  let retryTimer:number|undefined,slowTimer:number|undefined;
  let visible=false;
  let onScreen=false,cancelFrame:(()=>void)|undefined;
  // Start only real viewport misses after a short dwell. Scrolling unlocks
  // neighbour prefetch without restarting active reads or decoding twice.
  let dwell:number|undefined,missing:Job|undefined;
  const scheduleMissing=()=>{
   window.clearTimeout(dwell);
   if(!missing||!missing.live())return;
   if(!search||prefetch.current){enqueue(missing);missing=undefined;return}
   if(onScreen)dwell=window.setTimeout(()=>{
    if(missing?.live()&&onScreen&&missing.distance()===0){enqueue(missing);missing=undefined}
   },450);
  };
  wake.current=scheduleMissing;
  const viewport=new IntersectionObserver(entries=>{
   onScreen=entries[entries.length-1].isIntersecting;
   scheduleMissing();
   scheduleFrames();
  });
  viewport.observe(el);
  const load=()=>{
   if(disposed||!session.current())return;
   const photo:PhotoRequest|null=policy?comparison?comparisonPhoto():
    {...policy,width:el.clientWidth||(viewer?window.innerWidth:0),height:el.clientHeight||(viewer?window.innerHeight:0),dpr:window.devicePixelRatio}:null;
   if(visible&&photo&&current?.photo&&current.photo.width===photo.width&&current.photo.height===photo.height&&current.photo.dpr===photo.dpr)return;
   window.clearTimeout(retryTimer);
   window.clearTimeout(slowTimer);
   window.clearTimeout(dwell);missing=undefined;
   cancelFrame?.();cancelFrame=undefined;
   if(current)forget(current);current=undefined;
   frame?.cancel();frame=undefined;
   if(localVideo)set(undefined);
   if(!visible||(photo&&(!photo.width||!photo.height)))return;
   const grid=ahead!==undefined&&!viewer&&!comparison;
   const small=grid&&!row.localId&&row.media_id?.startsWith('document:')===true;
   const identity=previewKey(scope,row,photo,small);
   const hd=small?previewKey(scope,row):grid&&photo&&photo.mode==='hd'&&photo.width*photo.dpr<=1280&&photo.height*photo.dpr<=960?
    previewKey(scope,row,comparisonPhoto()):undefined;
   const id=flightKey(scope,session.generation,proxy,identity.resource);
   const hdId=hd&&hd.resource!==identity.resource?flightKey(scope,session.generation,proxy,hd.resource):undefined;
   const live=()=>current===job&&session.current()&&(!policy||policy===photoPolicy());
   const update=(patch:Partial<Result>)=>set(old=>({...(old?.key===key&&old.registration===registration?old:{}),key,registration,...patch}));
   const warn=(warning:string)=>{update({warning});registration?.onWarning?.(warning)};
   const status=(state?:State)=>{
    if(!search||!live())return;
    window.clearTimeout(slowTimer);
    update({state});
   };
   const loading=()=>{
    if(!search||!live())return;
    window.clearTimeout(slowTimer);
    slowTimer=window.setTimeout(()=>status('loading'),850);
   };
   let retries=0;
   const retry=()=>{
    if(!live())return;
    if(retries>=2){status('unavailable');return}
    retryTimer=window.setTimeout(()=>{
     if(!live())return;
     enqueue(job);
    },retries++===0?800:3200);
   };
   // Searching may fill posters, but must not open an online video to extract a frame.
   const canFrame=!search&&!comparison&&remote&&!retryCover&&row.kind==='video'&&row.media_id?.startsWith('document:')&&!row.downloadBlocked;
   const ready=(url:string,save?:boolean)=>{
    if(!live())return;
    window.clearTimeout(slowTimer);
    update({url,state:undefined});if(!localVideo&&!photo){obs.disconnect();viewport.disconnect()}
    if(save)void session.cache(identity,url,live,warn);
   };
   const fallback=()=>{
    if(search){status('unavailable');return}
    if(!live()||!canFrame||cancelFrame)return;
    cancelFrame=requestFrame({row,proxy,visit:registration?.visit,live,visible:()=>onScreen,ready:url=>ready(url,true)});
   };
   const distance=()=>{
    if(ahead===undefined)return 0;
    const rect=el.getBoundingClientRect(),pane=el.closest('main')?.getBoundingClientRect();
    const above=Math.max(0,pane?.top??0)-rect.bottom,below=rect.top-Math.min(innerHeight,pane?.bottom??innerHeight);
    return above>=0?-1-above:below>=0?1+below:0;
   };
   const inWindow=()=>{
    if(ahead===undefined)return true;
    // Match the observer's root (not the clipped viewport used for ranking).
    const box=el.getBoundingClientRect(),bounds=root?.getBoundingClientRect(),margin=Math.ceil(ahead)+1;
    return box.bottom>=(bounds?.top??0)-(search?Math.ceil(ahead/2)+1:margin)&&box.top<=(bounds?.bottom??innerHeight)+margin;
   };
   const job:Job={viewer,grid,small,search,inWindow,id,hdId,distance,scope,proxy,row,photo,visit:registration?.visit,live,warn,retry,fallback,
    status:state=>{if(state==='loading')loading();else status(state)},done:(url,save)=>{
    if(!live())return;
    if(localVideo||row.kind!=='video')return ready(url,save);
    void usableCover(url).then(ok=>{
     if(!live())return;
     if(ok)ready(url,save);
     else fallback();
    });
   }};current=job;
   if(localImage&&registration){
    void desktop.catalogImage(registration.account,registration.root,row,localImage)
     .then(image=>{if(live())ready(image)})
     .catch(()=>{if(live())warn('本地图片不可用，请检查文件或媒体目录。')});
    return;
   }
   if(localVideo){
    frame=startLocalVideoCover(scope,row,(resource,value)=>session.cache({peer:'local',resource,category:'cover',variant:'jpeg'},value,live,warn));
    void frame.promise.then(entry=>{if(entry?.status==='ready')job.done(entry.src)});
    return;
   }
   void (async()=>{
    if(hd&&hdId){
     const high=await session.cache(hd,undefined,live,warn);
     if(high&&await usableCover(high))return ready(high);
     if(!live())return;
    }
    const url=await session.cache(identity,undefined,live,warn);
    if(!live())return;
    if(url){
     if(row.kind!=='video'||await usableCover(url))return ready(url);
     if(!live())return;
    }
    if(photo){
     // A pre-policy JPEG remains readable offline but never satisfies an exact request.
     const legacy=await session.cache({...identity,resource:coverKey(scope,row)},undefined,live,warn);
     if(!live())return;
     if(legacy)update({url:legacy});
    }
    if(row.localId&&row.kind==='photo'){
     void desktop.mediaAction(row.localId,'thumb').then(image=>job.done(image,true)).catch(()=>{});return;
    }
    if(!remote)return;
    const pending=warming.get(hdId??id)??warming.get(id);
    if(pending?.live()){
     const warmed=await pending.request.catch(()=>undefined);
     if(!live())return;
     if(warmed&&pending.live())return job.done(warmed);
    }
    loading();missing=job;scheduleMissing();
   })();
  };
  const pane=el.closest('main');
  const root=pane&&getComputedStyle(pane).overflowY!=='visible'?pane:null;
  const obs=new IntersectionObserver(entries=>{visible=entries[entries.length-1].isIntersecting;load()},
   ahead===undefined?{rootMargin:'180px'}:{root,rootMargin:`${Math.ceil(search?ahead/2:ahead)}px 0px ${Math.ceil(ahead)}px 0px`});
  // A detached viewer still needs the current image from the hidden main view.
  if(viewer){visible=true;load()}else obs.observe(el);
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
   viewport.disconnect();cancelFrame?.();
   window.clearTimeout(dwell);missing=undefined;wake.current=()=>{};
   window.clearTimeout(retryTimer);window.clearTimeout(slowTimer);
   frame?.cancel();if(current)forget(current);current=undefined};
 },[key,scope,proxy,inline,localVideo,localImage,remote,retryCover,registration,ahead,policy,row.downloadBlocked,viewer,comparison,search]);
 const shown=src?.key===key&&src.registration===registration?src:undefined;
 const embedded=!inline&&!shown?.url&&!!poster;
 const url=inline||shown?.url||poster;
 const style=policy?{objectFit:'contain' as const,transform:'none',width:'100%',height:'100%'}:undefined;
 return <><img ref={ref} className={viewer?'fp-image':undefined} alt="" src={url} data-embedded={embedded||undefined}
  onError={embedded?e=>{e.currentTarget.removeAttribute('src')}:undefined}
  title={shown?.warning} style={url?style:{...style,visibility:'hidden',width:'100%',height:'100%'}} decoding="async" draggable={false}/>
  {search&&remote&&shown?.state&&!shown.url&&<span className="search-cover-state" data-state={shown.state}>
   {shown.state==='loading'?'封面加载中':shown.state==='backoff'?'等待重试':'暂无清晰封面'}
  </span>}</>;
}
