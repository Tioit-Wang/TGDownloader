import {useEffect,useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import type {Tracked} from './desktop';
import type {ActivityEvent,ActivityFilter,ActivityPage,ActivityRow,ActivitySummary} from './DiscoveryTypes';

type Scope={account:string;generation:number};
type Props=Scope&{groups:Tracked[]};
const labels={discovered:'发现',matched:'匹配',completed:'完成',waiting:'等待',duplicate:'重复',review:'待确认',failed:'失败',filtered:'已过滤',withdrawn:'已撤出'};
const reasons:Record<string,string>={
 imported:'旧候选，发现时间未知',matched:'符合规则，等待分流',replacement:'匹配已授权的替换版本',catchUp:'恢复后补齐中断期新增',
 kind:'资源类型不符',restricted:'限制保存',excluded:'命中排除词',keyword:'未命中包含词',duration:'时长不符或未知',rendition:'无符合大小、分辨率和画质的来源',
 local:'同版本与画质已有本地文件',reuse:'已有可复用来源',reused:'已核验并复用本地文件',existing:'已有相同来源的任务',similar:'疑似重复，等待人工确认',ignored:'已忽略本次',manual:'已手动选择使用已有文件',routed:'等待转入队列',
 queued:'已入队，等待可用槽位',claimed:'已领取，起传前核验中',transferring:'正在传输',retry:'退避后重试',platform:'等待平台冷却',space:'空间不足',
 paused:'任务暂停',userPaused:'用户暂停',permission:'访问权限待复核',revoked:'订阅授权已撤销',subscriptionPaused:'订阅暂停',
 removed:'移除跟踪，订阅暂停',restoredCatchUp:'恢复订阅并补齐中断期新增',restored:'恢复订阅，不补齐中断期',trackingOnly:'仅恢复跟踪，订阅未恢复',
 rechecked:'规则重检通过',ruleChanged:'不再匹配新规则',completed:'下载已完成',failed:'传输失败',unavailable:'来源或版本不可用',deleted:'远端已确认删除',cancelled:'任务已取消或移除',
};
const time=(seconds:number)=>seconds?new Date(seconds*1000).toLocaleString():'未知';
// Local calendar arithmetic, not a fixed 86400 seconds across DST boundaries.
function midnight(value:string,next=false){
 if(!value)return undefined;
 const date=new Date(`${value}T00:00:00`);
 if(next)date.setDate(date.getDate()+1);
 return date.getTime()/1000;
}
export default function DiscoveryActivity(props:Props){
 const [open,setOpen]=useState(false);
 return <details className="ds-details ds-activity" onToggle={e=>setOpen(e.currentTarget.open)}>
  <summary>订阅活动与原因日志</summary>
  {open&&<Activity {...props}/>}
 </details>;
}
const empty={peer:'',from:'',until:''};
function Activity({account,generation,groups}:Props){
 const [fields,setFields]=useState(empty);
 const [result,setResult]=useState<ActivityFilter>('discovered');
 const [page,setPage]=useState<ActivitySummary>();
 const [cursor,setCursor]=useState<{before?:number;snapshot?:number}>({});
 const [error,setError]=useState(false);
 const [pending,setPending]=useState(false);
 const invalid=!!(fields.from&&fields.until&&fields.from>fields.until);
 const titles=new Map(groups.map(g=>[g.peer,g.dialog.title]));
 useEffect(()=>{
  if(invalid)return;
  let live=true;
  const request={account,generation,peer:fields.peer||undefined,from:midnight(fields.from),until:midnight(fields.until,true),result,...cursor};
  setError(false);setPending(true);
  invoke<ActivitySummary>('discovery_activity',{request}).then(next=>{
   if(live)setPage(old=>cursor.before&&old?{...next,entries:old.entries.concat(next.entries)}:next);
  }).catch(()=>{if(live)setError(true)}).finally(()=>{if(live)setPending(false)});
  return ()=>{live=false};
 },[account,generation,fields,result,cursor,invalid]);
 function reset(next=fields){setFields(next);setPage(undefined);setCursor({});setError(false);setPending(false)}
 function choose(key:ActivityFilter){setResult(key);setCursor({snapshot:page?.snapshot});setPage(undefined)}
 return <div aria-busy={pending}>
  <p>按本地首次发现日统计。发现、匹配是阶段数，其余按最新结果归类；重试不重复计数。</p>
  <div className="ds-rules">
   <label>群组<select value={fields.peer} onChange={e=>reset({...fields,peer:e.target.value})}>
    <option value="">全部群组</option>
    {groups.map(g=><option key={g.peer} value={g.peer}>{g.dialog.title||g.peer}{g.removed?'（已移除）':''}</option>)}
   </select></label>
   <label>发现起日<input type="date" value={fields.from} max={fields.until} onChange={e=>reset({...fields,from:e.target.value})}/></label>
   <label>发现止日（含）<input type="date" value={fields.until} min={fields.from} onChange={e=>reset({...fields,until:e.target.value})}/></label>
   <label>活动结果<select value={result} onChange={e=>choose(e.target.value as ActivityFilter)}>
    {(Object.keys(labels) as ActivityFilter[]).map(k=><option value={k} key={k}>{labels[k]}</option>)}
   </select></label>
  </div>
  <div className="ds-row"><button type="button" className="soft" onClick={()=>{setResult('discovered');reset(empty)}}>清空筛选</button>
   <button type="button" disabled={invalid||pending} onClick={()=>reset()}>刷新活动</button></div>
  {invalid?<p role="alert">起日不能晚于止日。</p>:error?<p role="alert">无法读取活动，请刷新重试。</p>:pending&&<p role="status">正在读取活动…</p>}
  {page&&<>
   <div className="ds-totals" aria-label="活动统计">
    {(Object.keys(labels) as ActivityFilter[]).slice(0,7).map(k=><button key={k} type="button" className="soft" aria-pressed={k===result} onClick={()=>choose(k)}>{labels[k]}<strong>{page.totals[k]}</strong></button>)}
   </div>
   <p>{labels[result]} · 已显示 {page.entries.length} / {page.totals[result]} 项</p>
   {!page.entries.length&&<p>当前筛选范围内没有活动。</p>}
   {page.entries.map(row=><Resource key={`${page.snapshot}:${row.id}`} {...{account,generation,row}} title={titles.get(row.peer)||row.peer} snapshot={page.snapshot}/>)}
   {page.next!==null&&<button type="button" className="soft" disabled={pending} onClick={()=>setCursor({before:page.next!,snapshot:page.snapshot})}>查看更多资源</button>}
  </>}
 </div>;
}
function Resource({account,generation,row,title,snapshot}:Scope&{row:ActivityRow;title:string;snapshot:number}){
 const [open,setOpen]=useState(false);
 return <details className="ds-resource" onToggle={e=>setOpen(e.currentTarget.open)}>
  <summary><bdi>{title}</bdi> · 消息 #{row.message} · {labels[row.result]}<small>{time(row.firstSeen)} · {reasons[row.reason]??'状态已更新'}</small></summary>
  {open&&<>
   <p>版本 <bdi>{row.version}</bdi> · 资源 {row.item+1} · 授权 {row.grantRevision} · 首次规则 {row.ruleRevision}（{row.matched?'匹配':'未匹配'}）<br/>发布于 {time(row.published)}</p>
   <Timeline {...{account,generation,snapshot}} detail={row.id}/>
  </>}
 </details>;
}
function Timeline({account,generation,snapshot,detail}:Scope&{snapshot:number;detail:number}){
 const [before,setBefore]=useState<number>();
 const [page,setPage]=useState<ActivityPage<ActivityEvent>>();
 const [failed,setFailed]=useState(false);
 useEffect(()=>{
  let live=true;
  invoke<ActivityPage<ActivityEvent>>('discovery_activity',{request:{account,generation,detail,snapshot,before,result:'discovered'}}).then(next=>{
   if(live)setPage(old=>before&&old?{...next,entries:old.entries.concat(next.entries)}:next);
  }).catch(()=>{if(live)setFailed(true)});
  return ()=>{live=false};
 },[account,generation,detail,snapshot,before]);
 return <>{failed?<p role="alert">无法读取明细，请重新展开。</p>:!page&&<p role="status">正在读取明细…</p>}
  <ol>{page?.entries.map(e=><li key={e.id}>{time(e.at)} · {reasons[e.reason]??labels[e.result]}{e.attempt?` · 尝试 ${e.attempt}`:''}{e.revision?` · 规则 ${e.revision}`:''}</li>)}</ol>
  {page?.next&&<button type="button" className="soft" disabled={before===page.next} onClick={()=>setBefore(page.next!)}>更早事件</button>}
 </>;
}
