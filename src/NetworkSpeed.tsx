import {useEffect,useState} from 'react';
import {desktop} from './desktop';
import './NetworkSpeed.css';

type Counts=[number,number];
function rate(bytes:number){
  let unit=0;
  while(bytes>=1023.5 && unit<3){bytes/=1024;unit++}
  return [bytes.toFixed(unit && bytes<10?1:0),['B/s','KB/s','MB/s','GB/s'][unit]];
}
export default function NetworkSpeed(){
  const [rates,setRates]=useState<Counts>();
  useEffect(()=>{
    let previous:{at:number;bytes:Counts}|undefined,disposed=false,timer:number;
    async function sample(){
      try{
        const bytes=await desktop.networkTotals();
        if(disposed)return;
        const at=performance.now(),elapsed=previous?at-previous.at:0;
        if(!Array.isArray(bytes)||bytes.length!==2||!bytes.every(Number.isSafeInteger))throw Error();
        if(previous && elapsed>0 && elapsed<3000){
          const [rx,tx]=previous.bytes;
          setRates([Math.max(0,bytes[0]-rx)*1000/elapsed,Math.max(0,bytes[1]-tx)*1000/elapsed]);
        }else setRates(undefined);
        previous={at,bytes};
      }catch{previous=undefined;if(!disposed)setRates(undefined)}
      if(!disposed)timer=window.setTimeout(sample,1000);
    }
    void sample();
    return ()=>{disposed=true;window.clearTimeout(timer)};
  },[]);
  return <div className="rail-network" role="group" aria-label="软件实时网速" title="软件实时网速 · 包含下载、预览、在线播放、同步及局域网服务，不含本地缓存读取">
    {(['下载','上传'] as const).map((label,i)=>{
      const [value,unit]=rates?rate(rates[i]):['—',''];
      return <div key={label} aria-label={`${label}速度 ${value} ${unit}`}>
        <span><svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={i?'M8 14V2m-5 5 5-5 5 5':'M8 2v12m-5-5 5 5 5-5'}/></svg>{label}</span>
        <strong>{value}</strong><small>{unit}</small>
      </div>;
    })}
  </div>;
}
