// Diagnostic sessions opt in explicitly. Keep only numeric measurements and fixed stage names.
type Stage='seeking'|'seeked'|'canplay'|'seek-state'|'seek-buffer'|'seek-intent'|'play-result'|'hover-arm'|'hover-start'|'hover-stop'|'player-open'|'player-close'|'resolve'|'resolved'|'failed'|'release'|'loadstart'|'loadedmetadata'|'loadeddata'|'waiting'|'stalled'|'playing'|'pause'|'error'|'frame'|'progress'|'receipt'|'queue-ui'|'queue-run'|'part'|'idle-page'|'idle-cover';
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
 let seek=0;
 for(const stage of ['loadstart','loadedmetadata','loadeddata','waiting','stalled','playing','pause','error','seeking','seeked','canplay','progress'] as const){
  video.addEventListener(stage,()=>{
   if(stage==='seeking')seek++;
   trace(stage,id,video.readyState,video.error?.code);
   const position=video.duration>0 ? video.currentTime/video.duration*10000 : 0;
   trace('seek-state',seek,position,video.networkState*4+Number(video.paused)*2+Number(video.seeking));
   const ranges=video.buffered;
   let ahead=0;
   for(let i=0;i<ranges.length;i++)if(ranges.start(i)<=video.currentTime&&video.currentTime<ranges.end(i))ahead=ranges.end(i)-video.currentTime;
   trace('seek-buffer',seek,ranges.length,ahead*1000);
  },{signal:abort.signal});
 }
 const frame=video.requestVideoFrameCallback?.(()=>trace('frame',id,video.videoWidth,video.videoHeight));
 return ()=>{abort.abort();if(frame!==undefined)video.cancelVideoFrameCallback(frame)};
}
