import {useEffect,useRef,useState} from 'react';
import type {Group,Tracked,TrackAction} from './desktop';
import {accessReason} from './trackingAccess';
import './TrackingRail.css';

const orderNames={manual:'手动排序',latest:'最近更新',visited:'最近访问',name:'名称',resources:'资源数'};
type Order=keyof typeof orderNames;
type Entry=Group & {relation:Tracked;localOnly:boolean};
type Props={refresh?:React.ReactNode;groups:Entry[];removed:Tracked[];current?:string;locked:boolean;ready:boolean;add:()=>void;open:(row:Entry)=>void;act:(row:Tracked|undefined,action:TrackAction)=>void;subscription:(row:Tracked)=>void;favorite:(row:Group)=>void;error:string};
export function Avatar({group}:{group?:Group}){
 const hue=group?Math.abs(Number(group.id)%359):173;
 return <span className="group-av" style={{background:`linear-gradient(140deg,hsl(${hue} 55% 55%),hsl(${hue+26} 57% 42%))`}}>{Array.from(group?.title||'TG')[0]}</span>;
}
export default function TrackingRail({refresh,groups,removed,current,locked,ready,add,open,act,subscription,favorite,error}:Props){
 const [filters,showFilters]=useState(false);
 const [term,setTerm]=useState('');
 const trigger=useRef<HTMLButtonElement>(null);
 const [order,setOrder]=useState<Order>('manual');
 const [menu,setMenu]=useState<{x:number;y:number;group:Entry}>();
 const [removing,setRemoving]=useState<Entry>();
 const confirm=useRef<HTMLDialogElement>(null);
 const drag=useRef<Tracked|undefined>(undefined);
 const popup=useRef<HTMLDivElement>(null);
 useEffect(()=>{
  if(!menu)return;
  const dismiss=(e:Event)=>{if(!popup.current?.contains(e.target as Node))setMenu(undefined)};
  const key=(e:KeyboardEvent)=>{if(e.key==='Escape')setMenu(undefined)};
  document.addEventListener('pointerdown',dismiss,true);document.addEventListener('keydown',key);
  window.addEventListener('resize',dismiss);document.addEventListener('scroll',dismiss,true);
  popup.current?.querySelector('button')?.focus({preventScroll:true});
  return ()=>{document.removeEventListener('pointerdown',dismiss,true);document.removeEventListener('keydown',key);window.removeEventListener('resize',dismiss);document.removeEventListener('scroll',dismiss,true)};
 },[menu]);
 useEffect(()=>{if(removing)confirm.current?.showModal()},[removing]);
 const needle=term.trim().toLocaleLowerCase();
 const sorted=groups.filter(g=>!needle||`${g.title} @${g.username??''} ${g.id}`.toLocaleLowerCase().includes(needle)).sort((a,b)=>{
  const pin=Number(b.relation.pinned)-Number(a.relation.pinned);
  if(pin||order==='manual')return pin;
  if(order==='name')return (a.title||a.id).localeCompare(b.title||b.id,'zh-CN');
  return (b.relation[order]??0)-(a.relation[order]??0);
 });
 const target=menu?.group.relation;
 return <>
  <div className="column-top">
   <div className="track-heading"><h2>已跟踪群组</h2>
    <div className="track-actions">{refresh}
     <button type="button" className="plain" ref={trigger} aria-label="筛选群组" title="筛选群组" aria-expanded={filters} data-active={!!needle||order!=='manual'} onClick={()=>showFilters(!filters)}>
      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true"><path d="M3 5h18l-7 8v5l-4 2v-7z"/></svg>
     </button>
     <button type="button" aria-label="添加群组" title="添加群组" disabled={!ready||locked} onClick={add}>＋</button>
    </div>
   </div>
   {filters&&<div className="track-filters" onKeyDown={e=>{if(e.key==='Escape'){showFilters(false);trigger.current?.focus()}}}>
    <input type="search" autoFocus aria-label="筛选已跟踪群组" placeholder="群名、用户名或 ID" value={term} onChange={e=>setTerm(e.currentTarget.value)}/>
    <select aria-label="跟踪排序" value={order} onChange={e=>setOrder(e.target.value as Order)}>{Object.entries(orderNames).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select>
   </div>}
   <div className="track-heading"><small>{needle?`${sorted.length} / `:''}{groups.length} 个群组</small><button className="plain" disabled={!groups.length||locked} onClick={()=>act(undefined,{kind:'readAll'})}>全部已读</button></div>
   {error&&<p role="alert">{error}</p>}
  </div>
  <div className="group-list">{sorted.map(g=>{
    const row=g.relation,title=g.title||g.id,reason=accessReason(row);
    return <div key={g.id} className="group-entry tracked-entry" data-active={current===g.id} draggable={order==='manual'&&!locked}
      onDragStart={e=>{drag.current=row;e.dataTransfer.setData('text/plain',g.id);e.dataTransfer.effectAllowed='move'}} onDragEnd={()=>{drag.current=undefined}}
      onDragOver={e=>{if(drag.current?.pinned===row.pinned&&order==='manual')e.preventDefault()}}
      onDrop={e=>{e.preventDefault();const from=drag.current;drag.current=undefined;if(from&&from.peer!==g.id&&from.pinned===row.pinned&&order==='manual'&&!locked)act(from,{kind:'move',target:g.id})}}
      onContextMenu={e=>{e.preventDefault();if(!locked)setMenu({x:Math.max(6,Math.min(e.clientX,innerWidth-204)),y:Math.max(6,Math.min(e.clientY,innerHeight-200)),group:g})}}>
     <button className="group-open" disabled={locked} title={reason?`${title} · ${reason}，仅显示本地内容，打开可重新核验`:title} onClick={()=>open(g)}><Avatar group={g}/><span><b>{row.pinned?'置顶 · ':''}{title}</b><small>{reason||(g.localOnly?'仅本地':'已跟踪')} · {row.resources??0} 项{g.archived?' · 已归档':''}</small></span></button>
     <button className="plain track-read" aria-label={`标为已读 ${title}`} title="标为已读" disabled={locked||!row.unread} onClick={()=>act(row,{kind:'read'})}>{row.unread||'✓'}</button>
     <button className="star" aria-label={`收藏 ${title}`} aria-pressed={g.favorite} disabled={locked} onClick={()=>favorite(g)}>{g.favorite?'★':'☆'}</button>
    </div>})}
   {!groups.length&&<p className="dim">{!ready?'请先选择媒体目录':'尚未跟踪群组，点击 ＋ 添加'}</p>}
   {!!groups.length&&!sorted.length&&<button type="button" className="plain" onClick={()=>setTerm('')}>没有匹配群组，清除筛选</button>}
  </div>
  <details className="removed-tracking"><summary>已移除跟踪群组（{removed.length}）</summary>{removed.map(row=><div key={row.peer}>
   <button className="plain removed-open" aria-pressed={current===row.peer} title={row.dialog.title||row.peer} disabled={locked||!ready} onClick={()=>open({...row.dialog,id:row.peer,relation:row,localOnly:true})}>{row.dialog.title||row.peer}</button>
   <button className="plain" disabled={locked} onClick={()=>act(row,{kind:'restore'})}>重新跟踪</button>
  </div>)}</details>
  {menu&&target&&<div className="track-menu" role="menu" aria-label="跟踪操作" ref={popup} style={{left:menu.x,top:menu.y}} onClick={()=>setMenu(undefined)}>
   <button role="menuitem" onClick={()=>act(target,{kind:'pin',enabled:!target.pinned})}>{target.pinned?'取消置顶':'置顶'}</button>
   <button role="menuitem" disabled={!target.subscribed&&!!accessReason(target)} onClick={()=>subscription(target)}>{target.subscribed?'关闭订阅下载':'开启订阅下载'}</button>
   <button role="menuitem" onClick={()=>act(target,{kind:'telegram'})}>在 Telegram 中打开</button>
   <button role="menuitem" onClick={()=>setRemoving(menu.group)}>取消跟踪</button>
  </div>}
  <dialog className="track-dialog" ref={confirm} onClose={()=>setRemoving(undefined)} aria-label="确认取消跟踪"><h2>取消跟踪 {removing?.title}？</h2><p>停止后台同步，暂停尚未开始的订阅下载。在传文件可完成，手动任务不变。保留文件、收藏、索引和浏览位置。</p><footer><button className="plain" onClick={()=>confirm.current?.close()}>返回</button><button onClick={()=>{confirm.current?.close();if(removing)act(removing.relation,{kind:'remove'})}}>确认取消跟踪</button></footer></dialog>
 </>;
}
