import {useLayoutEffect,useMemo,useRef,useState} from 'react';
import Cover from './Cover';
import {useComparisonCovers} from './useComparisonCovers';
import {customRangeError,dateText,defaultFilter,durationText,kindLabels,matchesFilter,timeOptions,timeRangeTitle,type CandidateItem,type TimeRange} from './candidateModel';
import {formatBytes} from './queue';
import {identityGroups,visualGroups,type CoverSample,type Matches} from './duplicateMatching';
import './OnlineDuplicates.css';

type Props={items:CandidateItem[];cacheOnly:boolean};
const pref='cover-threshold-v1';
export function readThreshold(){
 try{const n=Number(localStorage.getItem(pref));if(Number.isInteger(n)&&n>=80&&n<=100)return n}catch{/* Optional preference. */}
 return 97;
}
export function saveThreshold(value:number){
 try{localStorage.setItem(pref,String(value))}catch{/* Still usable for this scan. */}
}
function Threshold({value,change}:{value:number;change:(n:number)=>void}){
 return <>
  <label className="od-threshold">封面相似度
   <input type="range" aria-label="封面相似度阈值" min={80} max={100} step={1} value={value} aria-valuetext={`${value}%`} onChange={e=>change(e.currentTarget.valueAsNumber)}/>
   <strong>{value}%</strong>
  </label>
  <small>数值越高，封面匹配越严格。媒体 ID 相同始终列出。</small>
 </>;
}
type Selection={items:CandidateItem[];range:string;initial:number};
export default function OnlineDuplicates({items,cacheOnly}:Props){
 const [snapshot,setSnapshot]=useState<CandidateItem[]>();
 const [selection,start]=useState<Selection>();
 function close(){setSnapshot(undefined);start(undefined)}
 return <>
  <button className="cg-btn" type="button" disabled={items.length<2} title="比较当前筛选下已加载的媒体" onClick={()=>setSnapshot(items)}>在线去重</button>
  {selection?<Comparison {...selection} cacheOnly={cacheOnly} close={close}/>:snapshot&&<Configure items={snapshot} start={start} close={close}/>}
 </>;
}

function Configure({items,start,close}:{items:CandidateItem[];start:(selection:Selection)=>void;close:()=>void}){
 const dialog=useRef<HTMLDialogElement>(null);
 const [time,setTime]=useState<TimeRange>('all');
 const [from,setFrom]=useState('');
 const [to,setTo]=useState('');
 const [threshold,setThreshold]=useState(readThreshold);
 const [now]=useState(()=>Math.floor(Date.now()/1000));
 const error=time==='custom'?customRangeError(from,to):'';
 const selected=useMemo(()=>{
  if(error)return [];
  if(time==='all')return items;
  const filter={...defaultFilter,time,from,to};
  return items.filter(item=>matchesFilter(item,filter,now));
 },[items,time,from,to,error,now]);
 useLayoutEffect(()=>{
  const el=dialog.current!;el.showModal();
  return ()=>el.close();
 },[]);
 function confirm(){
  if(error||selected.length<2)return;
  saveThreshold(threshold);
  start({items:selected,range:timeRangeTitle({time,from,to}),initial:threshold});
 }
 return <dialog ref={dialog} className="desk-dialog cg-dialog od-dialog od-config" aria-label="在线去重设置" onCancel={close}>
  <h2>在线去重</h2>
  <p className="cg-dialog-sum">当前筛选下已加载 {items.length} 项。仅比对，不删除文件。</p>
  <fieldset><legend>时间范围</legend>
   {timeOptions.map(option=><button type="button" className="cg-btn" key={option.value} aria-pressed={time===option.value} onClick={()=>setTime(option.value)}>
    {option.value==='all'?'全选（全部时间）':option.label}
   </button>)}
  </fieldset>
  {time==='custom'&&<div className="od-dates">
   <label>开始日期<input type="date" value={from} onChange={e=>setFrom(e.target.value)}/></label>
   <label>结束日期<input type="date" value={to} onChange={e=>setTo(e.target.value)}/></label>
  </div>}
  <Threshold value={threshold} change={setThreshold}/>
  <div className="od-summary" role="status">{error||`将比对 ${selected.length} 项${selected.length<2?'，请扩大时间范围':''}`}</div>
  <footer><button className="cg-btn" type="button" onClick={close}>取消</button>
   <button className="cg-btn cg-primary" type="button" disabled={selected.length<2} onClick={confirm}>开始去重</button>
  </footer>
 </dialog>;
}

function Comparison({items,cacheOnly,close,range,initial}:Selection&{cacheOnly:boolean;close:()=>void}){
 const dialog=useRef<HTMLDialogElement>(null);
 const {progress,prints,retry,proceed}=useComparisonCovers(items,cacheOnly);
 const {phase,done,total,failed,downloaded,missing}=progress;
 const finished=phase==='done';
 const {exact,samples}=useMemo(()=>{
  const exact:Matches[]=[],samples:CoverSample[]=[];
  if(finished)for(const group of identityGroups(items)){
   if(group.length>1)exact.push({items:group,reason:'媒体 ID 相同'});
   for(const item of group){
    const print=prints.get(item.key);
    if(print){samples.push({item,print});break}
   }
  }
  return {exact,samples};
 },[items,prints,finished]);
 const [threshold,setThreshold]=useState(initial);
 const matches=useMemo(()=>visualGroups(samples,threshold),[samples,threshold]);
 const [expanded,expand]=useState('');
 useLayoutEffect(()=>{
  const el=dialog.current!;el.showModal();
  return ()=>el.close();
 },[]);
 const results=[...exact,...matches];
 const percent=total?Math.floor(done*100/total):0;
 const label=phase==='checking'?'正在检查封面':phase==='downloading'?'正在下载缺失封面':phase==='comparing'?'正在比对媒体':phase==='incomplete'?'封面未补齐':'已完成';
 return <dialog ref={dialog} className="desk-dialog cg-dialog od-dialog" aria-label="在线去重" onCancel={close} onClose={e=>{if(!e.currentTarget.open)close()}}>
  <header><h2>在线去重</h2><button type="button" className="cg-btn" onClick={close}>关闭</button></header>
  <p className="cg-dialog-sum">{range} · {items.length} 项 · 只对比，不删除文件</p>
  <Threshold value={threshold} change={n=>{setThreshold(n);saveThreshold(n)}}/>
  <div className="od-summary" role="status" data-phase={phase}>
   {label}
   {(phase==='checking'||phase==='downloading')&&` ${done} / ${total} 张 · ${percent}%`}
   {phase==='checking'&&` · 缺少 ${missing} 张`}
   {phase==='downloading'&&` · 成功 ${downloaded} · 失败 ${failed}`}
   {!!progress.wait&&` · ${progress.platform?'平台限流':'群组核验暂缓'}，${progress.wait} 秒后自动重试`}
   {finished&&` · ID 相同 ${exact.length} 组 · 封面相似 ${matches.length} 组`}
  </div>
  {(phase==='checking'||phase==='downloading')&&<progress aria-label={label} max={total||1} value={done}/>}
  {phase==='incomplete'&&<div className="od-recovery">
   <p>已补齐 {downloaded} 张，仍缺少 {failed} 张封面。未补齐的媒体只能按 ID 比对。</p>
   <p className="od-reasons">{progress.reasons}</p>
   <button type="button" className="cg-btn" onClick={proceed}>使用现有封面继续</button>
   <button type="button" className="cg-btn cg-primary" onClick={retry}>重试缺失封面</button>
  </div>}
  {finished&&!!failed&&<p className="cg-dialog-sum">{failed} 项缺少可用封面，仅核对了媒体 ID。</p>}
  {finished&&!!downloaded&&<small>已补齐 {downloaded} 张封面</small>}
  <div className="od-results">
   {finished&&!results.length&&<p className="dim">当前范围内未发现重复媒体。</p>}
   {results.map(({items:rows,reason})=><section key={reason+rows[0].key}>
    <h3>{reason} · {rows.length} 项{reason==='封面相似'&&<small>疑似重复，请核对</small>}</h3>
    {rows.map(item=>{
     const key=reason+item.key,large=expanded===key;
     return <article key={key} className={large?'od-large':''}>
      <div><strong>{item.title}</strong><span>#{item.row.message_id} · {kindLabels[item.kind]} · {formatBytes(item.size)}</span>
       <span>{[dateText(item.date,'full'),durationText(item.duration),item.dim&&`${item.dim.w} × ${item.dim.h}`].filter(Boolean).join(' · ')}</span>
       <code>{item.row.media_id}</code></div>
      {item.previewable&&<button className="od-cover" type="button" aria-label={`${large?'收起':'放大'}封面 #${item.row.message_id}`} aria-expanded={large} onClick={()=>expand(large?'':key)}>
       <span>暂无封面</span><Cover row={item.row} localOnly={cacheOnly} comparison/>
      </button>}
     </article>;
    })}
   </section>)}
  </div>
 </dialog>;
}
