import {useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import type {Job,MutateAction} from './desktop';
import {ACTIONS,ACTION_STATES,RUNNING_ACTIONS} from './queue';

type Props={jobs:Job[];selected:Set<number>;select:(ids:Set<number>)=>void;locked:boolean;running:boolean;act:(action:MutateAction)=>void;children:ReactNode};
type Anchor={x:number;y:number;trigger:HTMLInputElement};
export default function QueueList({jobs,selected,select,locked,running,act,children}:Props){
  const [anchor,show]=useState<Anchor|null>(null);
  const menu=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const box=menu.current;
    if(!anchor||!box)return;
    box.showModal();
    const place=()=>{
      box.style.left=`${Math.max(4,Math.min(anchor.x,innerWidth-box.offsetWidth-6))}px`;
      box.style.top=`${Math.max(4,Math.min(anchor.y,innerHeight-box.offsetHeight-6))}px`;
    };
    place();window.addEventListener('resize',place);
    box.querySelector<HTMLButtonElement>('button:enabled')?.focus();
    return ()=>{window.removeEventListener('resize',place);box.close();anchor.trigger.focus({preventScroll:true})};
  },[anchor]);
  function open(row:HTMLElement,x?:number,y?:number){
    const trigger=row.querySelector<HTMLInputElement>('input[type=checkbox]');
    const job=jobs[Array.prototype.indexOf.call(row.parentElement?.children,row)];
    if(!trigger||!job)return;
    if(!selected.has(job.id))select(new Set([job.id]));
    const rect=trigger.getBoundingClientRect();
    show({trigger,x:x??rect.left,y:y??rect.bottom});
  }
  return <>
    <ul className="queue-list" aria-label="本机下载任务" onContextMenu={e=>{
      const row=(e.target as HTMLElement).closest<HTMLElement>('li.queue-row');
      if(!row)return;
      e.preventDefault();open(row,e.clientX,e.clientY);
    }} onKeyDown={e=>{
      if(!(e.target instanceof HTMLInputElement)||e.altKey)return;
      const row=e.target.closest<HTMLElement>('li.queue-row');if(!row)return;
      if(e.key==='ContextMenu'||(e.shiftKey&&e.key==='F10')){e.preventDefault();open(row);return;}
      if(e.ctrlKey&&e.key.toLowerCase()==='a'){e.preventDefault();select(new Set(jobs.map(j=>j.id)));return;}
      if(e.key==='Escape'){select(new Set());return;}
      if(e.key==='ArrowUp'||e.key==='ArrowDown'){
        e.preventDefault();(e.key==='ArrowUp'?row.previousElementSibling:row.nextElementSibling)?.querySelector<HTMLInputElement>('input[type=checkbox]')?.focus();
      }
    }}>{children}</ul>
    {anchor&&createPortal(<dialog ref={menu} className="task-popup" aria-label="任务操作" onCancel={()=>show(null)} onClick={e=>{if(e.target===menu.current)show(null)}} onKeyDown={e=>{
      if(!['ArrowUp','ArrowDown','Home','End'].includes(e.key))return;
      e.preventDefault();const items=Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'));
      const at=items.indexOf(document.activeElement as HTMLButtonElement);
      const next=e.key==='Home'?0:e.key==='End'?items.length-1:(at+items.length+(e.key==='ArrowUp'?-1:1))%items.length;
      items[next]?.focus();
    }}>
      <div><strong>已选 {selected.size} 项</strong>
        {ACTIONS.map(a=>{
          const count=jobs.filter(j=>selected.has(j.id)&&ACTION_STATES[a.key].has(j.state)).length;
          return <button type="button" key={a.key} title={a.title} disabled={locked||!count||(running&&!RUNNING_ACTIONS.has(a.key))} onClick={()=>{show(null);act(a.key)}}>{a.label}<span>{count}</span></button>;
        })}
        <button type="button" onClick={()=>show(null)}>关闭菜单<span>Esc</span></button>
      </div>
    </dialog>,document.body)}
  </>;
}
