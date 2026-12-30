import {useState} from 'react';
import {dateText} from './candidateModel';
import type {DateSpan} from './readingBridge';

export function FeedTimeline({published,jump,updates,latest,pending,away}:{published?:number;jump:(span:DateSpan)=>void;updates:number;latest:()=>void;pending:boolean;away:boolean}){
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
 return <aside className="feed-time" aria-label="时间轴">
  {(updates>0||away)&&<button type="button" className="feed-latest" onClick={latest}>↑ 返回最新{updates>0?` · ${updates} 条新资源`:''}</button>}
  <div className="feed-calendar">
   <button type="button" className="soft" aria-label="展开时间轴" aria-expanded={open} onClick={()=>{if(!open)setValue(day);setOpen(!open)}}>{day.slice(0,7).replace('-',' 年 ')} 月 {open?'▴':'▾'}</button>
   {open&&<div className="feed-date-panel">
    <label>定位日期<input type="date" aria-label="时间轴日期" min="1971-01-01" max="2037-12-31" value={value} onChange={e=>setValue(e.target.value)}/></label>
    <div>{(['year','month','day'] as const).map((precision,index)=><button type="button" key={precision} className="soft" disabled={!value||value<'1971-01-01'||value>'2037-12-31'} onClick={()=>locate(precision)}>{['按年','按月','按日'][index]}</button>)}</div>
    <small role="status">{pending?'正在定位…':'优先查本地索引，缺少时读取附近页'}</small>
   </div>}
  </div>
 </aside>;
}
