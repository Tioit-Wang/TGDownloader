import {useEffect,useState} from 'react';
import {desktop,type Row} from './desktop';
import type {Water} from './feedWater';
import type {SearchPage} from './ResourceSearch';

type Props={account:string;root:string;peer:string;removed:boolean;rows:Row[];water?:Water;enter:()=>void};
export default function FeedReady({account,root,peer,removed,rows,water,enter}:Props){
 const [stats,setStats]=useState<SearchPage>();
 useEffect(()=>{
  let live=true;
  void desktop.search(account,root,{peer,includeRemoved:removed,category:'all',limit:1}).then(page=>{
   if(live)setStats(page);
  }).catch(()=>{if(live)setStats(undefined)});
  return ()=>{live=false};
 },[account,root,peer,removed,rows]);
 useEffect(()=>{
  const timer=setTimeout(enter,5000);
  return ()=>clearTimeout(timer);
 },[enter]);
 useEffect(()=>{
  if(water&&water.visible>=2*water.screen&&water.covers>water.screen/2)enter();
 },[water,enter]);
 const date=rows[rows.length-1]?.date;
 const count=stats?.counts;
 return <section role="status" aria-label="首次收录" style={{padding:'20px',border:'1px solid currentColor',borderRadius:12}}>
  <strong>正在准备群组 · {date?`已同步至 ${new Date(date*1000).toLocaleDateString()}`:'同步日期待确认'}</strong>
  <p>全群已收录 {count?.all??rows.length} / {stats?.total==null?'统计中':`${stats.complete?'':'约 '}${stats.total}`} · 图片 {count?.image??'—'} · 视频 {count?.video??'—'} · GIF {count?.gif??'—'} · 文件 {count?.files??'—'}</p>
  <p>首屏封面 {water?.covers??0} / {water?.visible?Math.min(water.visible,water.screen):'待准备'} · 约 5 秒后自动进入，仅收录资源信息和预览</p>
  <button type="button" className="soft" onClick={enter}>跳过等待，继续收录</button>
 </section>;
}
