import {dateText,type CandidateItem} from './candidateModel';

// Keep the original row indices for downloads. The order within each day is
// the selected sort order; the first occurrence determines the day's rank.
export function byDay(items:CandidateItem[],grouped:boolean,now:number){
 const headings=new Map<string,{date:string;label:string;count:number}>();
 if(!grouped||!items.length)return {visible:items,headings};
 const days=new Map<string,CandidateItem[]>();
 for(const item of items){
  const key=dateText(item.date);
  const group=days.get(key);
  if(group)group.push(item);else days.set(key,[item]);
 }
 const today=dateText(now),prior=new Date(now*1000);
 prior.setDate(prior.getDate()-1);
 const yesterday=dateText(prior.getTime()/1000);
 const visible:CandidateItem[]=[];
 for(const [date,group] of days){
  const [year,month,day]=date.split('-');
  const label=!date?'日期未知':date===today?'今天':date===yesterday?'昨天':
   `${year===today.slice(0,4)?'':year+' 年 '}${Number(month)} 月 ${Number(day)} 日`;
  headings.set(group[0].key,{date,label,count:group.length});
  for(const item of group)visible.push(item);
 }
 return {visible,headings};
}
