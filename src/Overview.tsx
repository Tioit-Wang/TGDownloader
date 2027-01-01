import {useState} from 'react';
import {desktop} from './desktop';
import {STATE_LABEL, formatBytes} from './queue';

const dimensions = {day:'按日',month:'按月',source:'按来源',format:'按格式'};
type Dimension = keyof typeof dimensions;
type Counts = {ok:number;failed:number;percent:number|null;bytes:number;saved:number};
export type Report = Record<Dimension,{label:string;counts:Counts}[]> & {
  queue:Record<string,number>;total:Counts;free:number|null;missing:number;exported?:boolean;
  recent:{name:string;finished:number;bytes:number}[];
};
function cells(c:Counts){
  return <><td>{c.ok}</td><td>{c.failed}</td><td>{c.percent===null?'—':`${c.percent}%`}</td><td title={`${c.bytes} 字节`}>{formatBytes(c.bytes)}</td><td title={`${c.saved} 字节`}>{formatBytes(c.saved)}</td></>;
}
export default function Overview({speed,hidden=false}:{speed:number;hidden?:boolean}){
  const [snapshot,setSnapshot]=useState<{data:Report;services:string;time:string}>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [dimension,setDimension]=useState<Dimension>('day');
  const [offset,setOffset]=useState(0);
  const [repairNote,setRepairNote]=useState('');
  async function load(save=false,repair=false){
    if(busy)return;
    setBusy(true);setError('');
    try{
      setRepairNote('');
      if(repair){
        const count=await desktop.repair();
        setRepairNote(`已恢复 ${count} 项。请刷新媒体库。无备份、文件缺失或校验不通过的记录不会恢复。`);
      }
      const time=new Date().toLocaleTimeString();
      const [data,bot,web]=await Promise.all([desktop.stats(save),desktop.bot('status','').then(b=>b.status).catch(()=>'未知'),desktop.web('status').then(w=>w.running?'开启':'关闭').catch(()=>'未知')]);
      setSnapshot({data,services:`Bot ${bot} · Web ${web}`,time});setOffset(0);
    }catch(e){setError(String(e))}finally{setBusy(false)}
  }
  const data=snapshot?.data;
  const rows=data?.[dimension]??[];
  return <details className="links" hidden={hidden} onToggle={e=>{if(e.currentTarget.open)void load()}}>
    <summary>下载概览与统计 · 实时 {formatBytes(speed)}/秒</summary>
    <div style={{display:'flex',flexWrap:'wrap',gap:8,alignItems:'center'}}>
      <button disabled={busy} onClick={()=>void load()}>{busy?'处理中…':'刷新统计'}</button>
      <button disabled={busy||!data} onClick={()=>void load(true)}>刷新并导出脱敏 JSON</button>
      {snapshot&&<small>快照 {snapshot.time}</small>}
    </div>
    {error?<p role="alert">{error}</p>:!busy&&data?.exported!==undefined&&<p role="status">{data.exported?'已导出，来源已编号，不含文件名和路径。':'已取消导出'}</p>}
    {data&&<>
      <p>{snapshot?.services} · 磁盘可用 {data.free===null?'未知':formatBytes(data.free)}</p>
      <p>下载状态 · {Object.entries(data.queue).map(([s,n])=>`${STATE_LABEL[s]??s} ${n}`).join(' · ')||'暂无任务'}</p>
      {repairNote&&<p role="status">{repairNote}</p>}
      {!!data.missing&&<div><p role="alert">{data.missing} 项完成记录缺少匹配回执，未计入成功数。修复会读取原文件并核对 SHA-256，不会修改文件。</p><button disabled={busy} onClick={()=>void load(false,true)}>校验并修复缺失索引</button></div>}
      <select aria-label="统计分组" value={dimension} onChange={e=>{setDimension(e.target.value as Dimension);setOffset(0)}}>{Object.entries(dimensions).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select>
      <div style={{overflowX:'auto'}}><table style={{width:'100%',whiteSpace:'nowrap',textAlign:'right',borderSpacing:8,fontVariantNumeric:'tabular-nums'}}>
        <thead><tr>{['分组','成功','失败','成功率','逻辑容量','去重节省'].map(h=><th key={h}>{h}</th>)}</tr></thead>
        <tbody><tr><th>合计</th>{cells(data.total)}</tr>{rows.slice(offset,offset+15).map(r=><tr key={r.label}><th>{r.label}</th>{cells(r.counts)}</tr>)}</tbody>
      </table></div>
      {rows.length>15&&<div><button disabled={!offset} onClick={()=>setOffset(offset-15)}>上一页</button> {offset/15+1} / {Math.ceil(rows.length/15)} <button disabled={offset+15>=rows.length} onClick={()=>setOffset(offset+15)}>下一页</button></div>}
      <p>本地日期 · 成功率按当前成功与失败任务计算。相同路径和摘要的额外引用计入节省容量，不含断点续传。</p>
      <strong>最近下载</strong>
      {data.recent.map((r,i)=><p key={i} style={{overflowWrap:'anywhere'}}>{new Date(r.finished*1000).toLocaleString()} · {r.name} · {formatBytes(r.bytes)}</p>)}
      {!data.recent.length&&<p>暂无下载回执</p>}
    </>}
  </details>;
}
