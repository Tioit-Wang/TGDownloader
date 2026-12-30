import {useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import type {Row} from './desktop';
import type {CatalogLocal} from './CatalogStatus';
import './VersionPanel.css';

type Props = {row:Row; onPlay:(row:Row)=>void; onLocate:(row:Row)=>void};
type Edition = {version:string; created:number; row:Row; qualities:{source:string; quality:string; local:CatalogLocal; localId?:number|null}[]};
const status = {available:'已下载', none:'未下载', missing:'本地文件缺失', otherDirectory:'文件在其他目录'};

export function VersionPanel({row,onPlay,onLocate}:Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [version,setVersion] = useState('');
  const [source,setSource] = useState('');
  const mark = row.catalog;
  const history = (mark as {history?:Edition[]}|undefined)?.history;
  if (!mark || mark.versions < 2 || !history?.length) return null;
  const selected = history.find(v=>v.version===version) ?? history[0];
  const quality = selected.qualities.find(q=>q.source===source) ??
    selected.qualities.find(q=>q.local==='available') ?? selected.qualities[0];
  if (!quality) return null;
  const old = selected.version!==mark.version;
  const local = quality.local==='available';
  const variant = selected.row.variants?.find(v=>v.media_id===quality.source);
  const playable = local || (!old && !row.downloadBlocked && ['normal','replaced'].includes(mark.remote)
    && (quality.source===row.media_id || !!variant));
  function choose(action:Props['onPlay']) {
    dialog.current?.close();
    action({...selected.row,...variant,media_id:quality.source,variants:variant?[variant]:[],
      localId:quality.localId??undefined, downloadBlocked:old?'历史版本仅可本地播放':row.downloadBlocked,
      catalog:{item:mark!.item,versions:mark!.versions,version:selected.version,historical:old,
        remote:old?'replaced':mark!.remote,local:quality.local,sources:local?[quality.source]:[]}});
  }
  return <>
    <button type="button" className="version-badge" onClick={e=>{
      e.stopPropagation(); setVersion(mark.version); setSource(''); dialog.current?.showModal();
    }}>已替换 · 版本 {mark.versions}</button>
    {createPortal(<dialog className="version-dialog" ref={dialog} aria-label="版本历史"
      onClick={e=>e.stopPropagation()} onKeyDown={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()}>
      <header><strong>版本历史</strong><button type="button" aria-label="关闭版本历史" onClick={()=>dialog.current?.close()}>×</button></header>
      <div className="version-list">{history.map((v,i)=><button type="button" key={v.version}
        aria-pressed={v===selected} onClick={()=>{setVersion(v.version);setSource('')}}>
        <b>版本 {mark.versions-i}{v.version===mark.version?' · 最新':''}</b>
        <time>{new Date(v.created*1000).toLocaleString()}</time>
        <span>{v.qualities.length} 个源 · {v.qualities.some(q=>q.local==='available')?'已下载':'无可用本地文件'}</span>
      </button>)}</div>
      <p>{selected.row.name || selected.row.title || selected.row.caption || '名称未知'}</p>
      <label>画质 <select value={quality.source} onChange={e=>setSource(e.target.value)}>
        {selected.qualities.map((q,i)=><option key={q.source} value={q.source}>{q.quality==='original'?'原始':q.quality} · 源 {i+1} · {status[q.local]}</option>)}
      </select></label>
      {!playable && <p role="status">{status[quality.local]} · {old?'旧版远端已替换，仅保留已知信息':'远端暂不可用'}</p>}
      <footer>{local && quality.localId && <button type="button" onClick={()=>choose(onLocate)}>定位文件</button>}
        {playable && <button type="button" className="version-play" onClick={()=>choose(onPlay)}>{local?'本地播放':'播放'}</button>}</footer>
    </dialog>, document.body)}
  </>;
}
