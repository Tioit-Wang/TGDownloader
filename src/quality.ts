import type {Row,Variant} from './desktop';
export type Target='primary'|'best'|'smallest'|number;
export type Preferences={play:Target|'auto';download:Target;hover:Target;enabled:boolean;delay:number};
export const defaults:Preferences={play:'auto',download:'primary',hover:'smallest',enabled:true,delay:800};
const prefKey='tg-media-quality-v1';
export const qualityCaps=[2160,1440,1080,720,480,360];
const valid=(t:unknown):t is Target=>t==='primary'||t==='best'||t==='smallest'||(typeof t==='number'&&Number.isSafeInteger(t)&&t>0&&t<=16384);
export function preferences():Preferences {
 try{const p=JSON.parse(localStorage.getItem(prefKey)||'{}');return {play:p.play==='auto'||valid(p.play)?p.play:'auto',download:valid(p.download)&&(typeof p.download!=='number'||qualityCaps.includes(p.download))?p.download:'primary',hover:valid(p.hover)?p.hover:'smallest',enabled:p.enabled!==false,delay:Number.isInteger(p.delay)&&p.delay>=100&&p.delay<=10000?p.delay:800}}
 catch{return {...defaults}}
}
export function savePreferences(p:Preferences){localStorage.setItem(prefKey,JSON.stringify(p))}
export function downloadQuality(){
 const value=preferences().download;
 return value==='primary'?'original':String(value);
}
export const resolution=(v:Variant)=>Math.min(Number(v.width)||0,Number(v.height)||0);
// Older IndexedDB snapshots may contain HLS manifests and auxiliary documents.
export function videoVersions(row:Row):Row {
 if(!row.variants||!(row.kind==='video'||/\.(mp4|webm|mkv)$/i.test(row.path??'')))return row;
 const variants=row.variants.filter(v=>v.mime==null||['video/mp4','video/webm','video/x-matroska'].includes(v.mime));
 return variants.length===row.variants.length?row:{...row,variants};
}
export function choose(list:Variant[],target:Target):Variant|undefined {
 if(!list.length)return undefined;
 if(list.length===1||target==='primary')return list[0];
 // Mirror links/filter.rs: larger files win equal resolutions; for smallest,
 // higher resolution wins equal sizes. Full ties keep the first (main) file.
 const rank=(v:Variant):[number,number,number]=>{
  const edge=resolution(v);
  if(target==='smallest')return [1,-v.size,edge];
  if(typeof target==='number'){
   if(!edge)return [0,0,v.size];
   if(edge>target)return [1,-edge,v.size];
  }
  return [2,edge,v.size];
 };
 return list.reduce((a,b)=>{
  const x=rank(a),y=rank(b);
  return (y[0]-x[0]||y[1]-x[1]||y[2]-x[2])>0?b:a;
 });
}
let target:Target|'auto'='auto';let sourceId:string|undefined;
export function selectPlayback(_row:Row,variant?:Variant){target=variant?resolution(variant)||'primary':'auto';sourceId=variant?.media_id}
export const currentTarget=()=>target;
export const manualPlayback=()=>!!sourceId;
// Keep the estimate in memory only. Choose once on open, never restart a playing
// stream just because another block arrived. Leave headroom for variable bitrates.
let throughput=0,measuredAt=0;
export function samplePlaybackRate(bps:number){
 if(!Number.isFinite(bps)||bps<=0)return;
 const now=performance.now();
 throughput=throughput&&now-measuredAt<60000?throughput*.65+bps*.35:bps;
 measuredAt=now;
}
function automatic(row:Row,list:Variant[]){
 if(list.length<2||!row.duration||row.duration<=0||!Number.isFinite(row.duration))return list[0];
 const budget=(throughput&&performance.now()-measuredAt<60000?throughput:180*1024)*.75*row.duration;
 const viable=list.filter(v=>v.size>0&&v.size<=budget);
 return viable.length?choose(viable,'best'):choose(list,'smallest');
}
export function playVariant(row:Row):Variant|undefined {
 const list=row.variants||[];
 if(sourceId){const found=list.find(v=>v.media_id===sourceId);if(found)return found}
 if(target!=='auto')return choose(list,target);
 const {play}=preferences();
 const local=row.catalog?.local==='available'?(row.catalog.sources??[row.media_id]):[];
 return list.find(v=>v.localId||local.includes(v.media_id))||(play==='auto'?automatic(row,list):choose(list,play));
}
export function downloadRow(row:Row,target:Target,requested?:string):Row {
 const list=row.variants||[];
 if(requested){
  const v=list.find(item=>item.media_id===requested);
  if(v)return {...row,media_id:v.media_id,size:v.size,width:v.width,height:v.height};
  if(row.media_id===requested)return row;
  throw new Error('所选版本已失效，请刷新');
 }
 const v=choose(list,target);
 return v?{...row,media_id:v.media_id,size:v.size,width:v.width,height:v.height}:row;
}
export function downloadSize(row:Row,target:Target,requested?:string):number {
 const chosen=downloadRow(row,target,requested);
 const size=Number(chosen.size);
 if(Number.isFinite(size)&&size>0)return size;
 const fallback=Number(row.size??row.variants?.[0]?.size);
 return Number.isFinite(fallback)&&fallback>0?fallback:0;
}
export function forDownload(row:Row,requested?:string):Row {
 return downloadRow(row,preferences().download,requested);
}
export function forDownloadSize(row:Row,requested?:string):number {
 return downloadSize(row,preferences().download,requested);
}
