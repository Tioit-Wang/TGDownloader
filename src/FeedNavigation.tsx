import {useEffect,useState} from 'react';
import './FeedNavigation.css';

function read(key:string){
 try{return localStorage.getItem(key)}catch{return null}
}
function remember(key:string,value:string){
 try{localStorage.setItem(key,value)}catch{/* Preferences are optional. */}
}

export function useFeedNavigation(scope:string){
 const modeKey='group-layout:'+scope;
 const timeKey='group-head-sync:'+scope;
 const [grouped,setGrouped]=useState(()=>read(modeKey)!=='sequence');
 const [last,setLast]=useState(()=>{
  const at=Number(read(timeKey));
  return at>0&&at<=Date.now()?at:0;
 });
 function synced(at:number){
  setLast(at);
  remember(timeKey,String(at));
 }
 const modes=<div className="feed-modes" role="group" aria-label="内容排列">
  {['按时间分类','顺序列表'].map((label,i)=><button type="button" key={label} aria-pressed={grouped===(i===0)} onClick={()=>{
   setGrouped(i===0);remember(modeKey,i===0?'days':'sequence');
  }}>{label}</button>)}
 </div>;
 return {grouped,modes,last,synced};
}

function relative(at:number){
 const minutes=Math.floor((Date.now()-at)/60000);
 if(minutes<1)return '刚刚同步';
 if(minutes<60)return `${minutes} 分钟前同步`;
 if(minutes<1440)return `${Math.floor(minutes/60)} 小时前同步`;
 return `${new Date(at).toLocaleDateString()} 同步`;
}

export function FeedSync({last,state,detail,refresh,disabled}:{last:number;state:string;detail:string;refresh:()=>void;disabled:boolean}){
 const [,tick]=useState(0);
 useEffect(()=>{
  if(!last)return;
  const timer=setInterval(()=>tick(n=>n+1),30000);
  return ()=>clearInterval(timer);
 },[last]);
 const title=[last?`上次同步：${new Date(last).toLocaleString()}`:'',detail].filter(Boolean).join(' · ');
 return <div className="feed-sync">
  <button type="button" className="plain" title="刷新当前群组" aria-label="刷新当前群组" disabled={disabled} onClick={refresh}>
   <svg width="17" height="17" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2 6M20 5v6h-6"/></svg>
  </button>
  <small role="status" title={title}>{state||(last?<time dateTime={new Date(last).toISOString()}>{relative(last)}</time>:detail)}</small>
 </div>;
}
