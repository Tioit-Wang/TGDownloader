import {useState} from 'react';
import {dateText} from './candidateModel';
import type {DateSpan} from './readingBridge';

export function FeedTimeline({away,latest}:{away:boolean;latest:()=>void}){
 if(!away)return null;
 return <div className="feed-top-slot">
  <button type="button" className="feed-top" aria-label="返回顶部" title="返回顶部" onClick={latest}>
   <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 4h14M6 13l6-6 6 6M12 7v13"/></svg>
  </button>
 </div>;
}

export function FeedCalendar({published,jump,pending}:{published?:number;jump:(span:DateSpan)=>void;pending:boolean}){
 const day=dateText(published||Math.floor(Date.now()/1000));
 const [open,setOpen]=useState(false);
 const [value,setValue]=useState(day);
 const locate=(precision:'year'|'month'|'day')=>{
  const [year,month,date]=value.split('-').map(Number);
  const m=precision==='year'?0:month-1;
  const d=precision==='day'?date:1;
  const from=new Date(year,m,d).getTime()/1000;
  const end=precision==='year'?new Date(year+1,0,1):precision==='month'?new Date(year,m+1,1):new Date(year,m,d+1);
  jump({from,to:end.getTime()/1000-1});
 };
 return <div className="feed-calendar">
   <button type="button" className="soft" aria-label="展开时间轴" aria-expanded={open} onClick={()=>{if(!open)setValue(day);setOpen(!open)}}>日期定位 {open?'▴':'▾'}</button>
   {open&&<div className="feed-date-panel">
    <label>定位日期<input type="date" aria-label="时间轴日期" min="1971-01-01" max="2037-12-31" value={value} onChange={e=>setValue(e.target.value)}/></label>
    <div>{(['year','month','day'] as const).map((precision,index)=><button type="button" key={precision} className="soft" disabled={!value||value<'1971-01-01'||value>'2037-12-31'} onClick={()=>locate(precision)}>{['按年','按月','按日'][index]}</button>)}</div>
    <small role="status">{pending?'正在定位…':'优先查本地索引，缺少时读取附近页'}</small>
   </div>}
 </div>;
}
