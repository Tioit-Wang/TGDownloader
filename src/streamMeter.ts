import {trace} from './mediaTrace';
import {formatBytes} from './queue';
import {samplePlaybackRate} from './quality';

// Count only completed network reads, never seeks or replays of a cached block.
export function streamMeter(id:number, render:(speed:string)=>void, measured?:(bytesPerSecond:number)=>void){
 const samples:{from:number;at:number;bytes:number}[]=[];
 let timer:number|undefined,closed=false;
 return {
  part([bytes,ms]:[number,number]){
   if(closed||!Number.isFinite(bytes)||bytes<=0||!Number.isFinite(ms)||ms<0)return;
   trace('part',id,bytes,ms);
   const at=performance.now();
   while(samples.length&&at-samples[0].at>2500)samples.shift();
   samples.push({from:at-ms,at,bytes});
   const rate=samples.reduce((total,s)=>total+s.bytes,0)*1000/Math.max(at-samples[0].from,1);
   if(samples.length>=2)samplePlaybackRate(rate);
   if (at-samples[0].from >= 300) measured?.(rate);
   render(`${formatBytes(Math.round(rate))}/s`);
   window.clearTimeout(timer);
   timer=window.setTimeout(()=>{samples.length=0;render('')},2500);
  },
  close(){closed=true;window.clearTimeout(timer)}
 };
}
export function activity(active:boolean){window.dispatchEvent(new CustomEvent('media-activity',{detail:active}))}
