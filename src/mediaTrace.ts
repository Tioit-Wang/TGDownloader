// Diagnostic sessions opt in explicitly. Keep only numeric measurements and fixed stage names.
type Stage='hover-arm'|'hover-start'|'hover-stop'|'player-open'|'player-close'|'resolve'|'resolved'|'failed'|'release'|'loadstart'|'loadedmetadata'|'loadeddata'|'waiting'|'stalled'|'playing'|'pause'|'error'|'frame'|'progress'|'receipt'|'queue-ui'|'queue-run'|'part'|'idle-page'|'idle-cover';
const samples:Array<[number,Stage,number,number,number]>=[];
let enabled=false;
try {enabled=sessionStorage.getItem('tgd.media.trace')==='1'} catch { /* disabled */ }
if(enabled)Object.defineProperty(window,'__mediaSamples',{value:samples,configurable:true});
let sequence=0;
export function attemptId(){return ++sequence}
export function trace(stage:Stage,attempt=0,value=0,count=0){
 if(!enabled)return;
 if(samples.length>=1024)samples.splice(0,128);
 samples.push([Math.round(performance.now()),stage,attempt,Math.round(value),Math.round(count)]);
}
export function monitor(video:HTMLVideoElement,id:number){
 if(!enabled)return ()=>{};
 const abort=new AbortController();
 for(const stage of ['loadstart','loadedmetadata','loadeddata','waiting','stalled','playing','pause','error'] as const){
  video.addEventListener(stage,()=>trace(stage,id,video.readyState,video.error?.code),{signal:abort.signal});
 }
 const frame=video.requestVideoFrameCallback?.(()=>trace('frame',id,video.videoWidth,video.videoHeight));
 return ()=>{abort.abort();if(frame!==undefined)video.cancelVideoFrameCallback(frame)};
}
