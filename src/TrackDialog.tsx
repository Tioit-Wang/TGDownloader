import {useEffect,useRef,useState} from 'react';
import {desktop,type Group,type Tracked} from './desktop';
import RestoreDialog,{type Restore} from './RestoreDialog';
import './TrackDialog.css';

type Props={user:string;proxy:string;generation:number;items:Group[];relations:Tracked[];close:()=>void;reload:()=>Promise<void>;restore:Restore};
const types={channel:'频道',group:'普通群',supergroup:'超级群'};
export default function TrackDialog({user,proxy,generation,items,relations,close,reload,restore}:Props){
 const dialog=useRef<HTMLDialogElement>(null);
 const [query,setQuery]=useState('');
 const [kind,setKind]=useState('');
 const [archive,setArchive]=useState('');
 const [selection,setSelection]=useState(new Set<string>());
 const [pending,setPending]=useState(false);
 const [message,setMessage]=useState('');
 const [previous,setPrevious]=useState<Tracked>();
 const lock=useRef(false);
 const existing=new Map(relations.map(g=>[g.peer,g]));
 const candidates=items.filter(g=>Object.prototype.hasOwnProperty.call(types,g.kind)&&(!existing.has(g.id)||existing.get(g.id)?.removed));
 const visible=candidates.filter(g=>(!kind||kind===g.kind)&&(!archive||g.archived===(archive==='yes'))&&`${g.title??''} @${g.username??''}`.toLowerCase().includes(query.trim().toLowerCase()));
 const enabled=visible.filter(g=>g.protected===false&&!existing.has(g.id));
 const selected=enabled.filter(g=>selection.has(g.id)).map(g=>g.id);
 const all=enabled.length>0&&selected.length===enabled.length;
 useEffect(()=>{const el=dialog.current!;el.showModal();return()=>el.close()},[]);
 async function submit(ids:string[],previous?:Tracked){
  if(lock.current||(!ids.length&&!previous))return;
  if(previous?.everSubscribed){setPrevious(previous);setMessage('');return}
  lock.current=true;setPending(true);setMessage('');
  try{
   if(previous){await restore(previous);setMessage('已重新跟踪，未开启订阅下载。');return}
   const results=await desktop.track(user,generation,ids,proxy);
   const count=results.filter(r=>r.status==='added').length;
   const blocked=results.filter(r=>r.status==='restricted'||r.status==='unavailable').length;
   const removed=results.filter(r=>r.status==='restore').length;
   await reload();setSelection(new Set());
   setMessage(`新增 ${count} 个，已跟踪 ${results.length-count-blocked-removed} 个。${blocked?`${blocked} 个受限或无法访问，未添加。`:''}${removed?`${removed} 个需重新跟踪。`:''}`);
  }catch(e){setMessage(String(e))}finally{lock.current=false;setPending(false)}
 }
 return <dialog className="track-dialog" ref={dialog} aria-labelledby="track-heading" onCancel={e=>{e.preventDefault();if(!pending)close()}}>
  <header><h2 id="track-heading">添加群组</h2><button className="plain" aria-label="关闭添加群组" disabled={pending} onClick={close}>×</button></header>
  <p>跟踪只收录资源信息，不会自动下载。</p>
  <div className="track-filters">
   <input autoFocus type="search" aria-label="候选搜索" placeholder="搜索群名或 @用户名" value={query} onChange={e=>setQuery(e.target.value)}/>
   <select aria-label="候选类型" value={kind} onChange={e=>setKind(e.target.value)}><option value="">全部类型</option>{Object.entries(types).map(([k,v])=><option value={k} key={k}>{v}</option>)}</select>
   <select aria-label="归档状态" value={archive} onChange={e=>setArchive(e.target.value)}><option value="">全部会话</option><option value="yes">已归档</option><option value="no">未归档</option></select>
  </div>
  <label className="track-select"><input type="checkbox" checked={all} disabled={!enabled.length||pending} onChange={()=>setSelection(new Set(all?[]:enabled.map(g=>g.id)))}/>全选当前可添加项（{enabled.length}）</label>
  <div className="track-candidates">{visible.map(g=>{
   const prior=existing.get(g.id),blocked=g.protected!==false;
   return <div className="track-option" key={g.id}>
    <label><input type="checkbox" disabled={pending||blocked||!!prior} checked={selection.has(g.id)&&!prior&&!blocked} onChange={e=>{const next=new Set(selection);if(e.target.checked)next.add(g.id);else next.delete(g.id);setSelection(next)}}/>
    <span><b>{g.title||g.id}</b><small>{types[g.kind]}{g.username?` · @${g.username}`:''}{g.archived?' · 已归档':''}</small></span></label>
    {blocked?<small>限制保存，无法添加</small>:<button className="soft" disabled={pending} onClick={()=>void submit([g.id],prior)}>{prior?'重新跟踪':'添加'}</button>}
   </div>
  })}{!visible.length&&<p className="dim">没有匹配的待添加群组</p>}</div>
  <footer><span role="status">{pending?'正在核验…':message}</span><button disabled={!selected.length||pending} onClick={()=>void submit(selected)}>添加已选（{selected.length}）</button></footer>
  {previous&&<RestoreDialog row={previous} restore={restore} close={message=>{setPrevious(undefined);if(message)setMessage(message)}}/>}
 </dialog>;
}
