import NetworkSpeed from './NetworkSpeed';
import {useRef, type KeyboardEvent} from 'react';

const items = [
  ['groups','工作台','M5 4h14q2 0 2 2v11q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM3 9h18M8 19v2m8-2v2'],
  ['search','搜索','M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0ZM15.2 15.2 21 21'],
  ['queue','下载中心','M12 3v12m-5-5 5 5 5-5M4 16v3q0 2 2 2h12q2 0 2-2v-3'],
  ['library','媒体库','M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM3 17l5-5 5 5 4-4 4 4M16 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0'],
  ['favorites','我的收藏','M12 21 3 12C-2 5 7 1 12 7 17 1 26 5 21 12Z'],
  ['watched','观看历史','M3 12a9 9 0 1 0 3-6L3 9m0-5v5h5m4-2v6l4 2'],
  ['settings','设置','M10 2h4l.7 2.5 2 .9 2.4-1.2 2.7 3-1.4 2.2.6 2 2 1v3l-2.7.5-1 2 1 2-3 2-2.2-1.6-2.2.6L12 23H9l-.6-2.5-2-1L4 20.6l-2-3 1.5-2.2-.6-2.2L1 12V9l2.5-.6 1-2L4 4l3-1.5 1.7 1.4ZM16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0'],
] as const;
export type View = typeof items[number][0];
export default function Navigation({active,onChange}:{active:View;onChange:(view:View)=>void}) {
  const ref=useRef<HTMLElement>(null);
  function move(e:KeyboardEvent,index:number){
    const keys:Record<string,number>={ArrowDown:index+1,ArrowRight:index+1,ArrowUp:index-1,ArrowLeft:index-1,Home:0,End:items.length-1};
    if(!(e.key in keys))return;
    e.preventDefault();
    const next=(keys[e.key]+items.length)%items.length;
    onChange(items[next][0]);
    ref.current?.querySelectorAll('button')[next]?.focus();
  }
  return <nav className="desk-rail" aria-label="主导航" ref={ref}>
    <span className="tg-logo" title="TG Downloader">TG</span>
    <NetworkSpeed/>
    {items.map(([id,label,path],index)=><button type="button" className="nav-item" key={id} title={label} aria-label={label} aria-current={active===id?'page':undefined} onKeyDown={e=>move(e,index)} onClick={()=>onChange(id)}>
      <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path}/></svg>
      <span>{label}</span>
    </button>)}
  </nav>;
}
