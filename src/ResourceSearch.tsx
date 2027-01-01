import {useEffect, useRef, useState} from 'react';
import {useSearchPaging} from './useSearchPaging';
import {useSearchPlayback} from './searchPlayback';
import type {Row} from './desktop';
import {BlockedMedia,useBlockedMedia,type MediaBlocks} from './BlockedMedia';
import CandidateGrid from './CandidateGrid';
import {MediaContext, useMedia} from './mediaContext';
import {catalogStatuses, type CatalogStatusFilter} from './candidateModel';
import {collectionStoreFor} from './CollectionStore';
import './ResourceSearch.css';

export type SearchCursor = {rank:number;id:number;epoch:number;generation:number};
export type SearchSettings = {
  category:string;sort:string;filenameOnly:boolean;alwaysMedia?:boolean;
  status?:CatalogStatusFilter;
  minBytes?:number;maxBytes?:number;from?:number;to?:number;minEdge?:number;
};
export type SearchQuery = Partial<SearchSettings> & {
  peer?:string;includeRemoved?:boolean;text?:string;after?:SearchCursor;limit?:number;
  favoriteKeys?:[string,number,string][];
  messages?:boolean;blockedMedia?:string[];captionOnly?:boolean;
};
export type SearchRow = Row & {sourceTitle:string;removed:boolean;previewAllowed?:boolean};
export type MessageAttachment = SearchRow & {
  nameHit:boolean;captionHit:boolean;referenceHit:boolean;matchedName?:string;description?:string;text?:string;
};
export type SearchPost = {key:string;published:number;rows:MessageAttachment[]};
export type SearchPage = {
  posts?:SearchPost[];
  rows:SearchRow[];after:SearchCursor|null;counts:Record<string,number>;
  matched:number;complete:boolean;total:number|null;
};
export type ResourceSearchProps = {
  account:string;root:string;currentPeer?:string;text:string;revision?:string;
  query:(query:SearchQuery)=>Promise<SearchPage>;
  preferences:(peer:string|null,settings:SearchSettings|null)=>Promise<SearchSettings>;
  onLocate:(row:SearchRow)=>void;
};
type Props = ResourceSearchProps;
export const categories = {all:'全部',media:'全部媒体',video:'视频',image:'图片',gif:'GIF',files:'全部文件',audio:'音频',archive:'压缩包',document:'文档',other:'其他'};
const dateValue = (seconds?:number) => {
  if(seconds==null) return '';
  const d = new Date(seconds*1000);
  return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
};
const day = (value:string,end:boolean) => value ? new Date(`${value}T${end?'23:59:59':'00:00:00'}`).getTime()/1000 : undefined;

export function StatusSelect({value,change}:{value?:CatalogStatusFilter;change:(value:CatalogStatusFilter)=>void}) {
  return <select aria-label="资源状态" value={value??'all'} onChange={e=>change(e.target.value as CatalogStatusFilter)}>
    {Object.entries(catalogStatuses).map(([value,label])=><option key={value} value={value}>{label}</option>)}
  </select>;
}

export function RangeControls({settings,update}:{settings:SearchSettings;update:(patch:Partial<SearchSettings>)=>void}) {
  return <details><summary>更多筛选</summary><div className="rs-tools">
    {(['minBytes','maxBytes','minEdge'] as const).map((k,i)=><label key={k}>{['最小字节','最大字节','最短边 px'][i]}<input type="number" min="0" value={settings[k]??''} onChange={e=>update({[k]:e.target.value?Number(e.target.value):undefined})}/></label>)}
    {(['from','to'] as const).map(k=><label key={k}>{k==='from'?'开始日期':'结束日期'}<input type="date" value={dateValue(settings[k])} onChange={e=>update({[k]:day(e.target.value,k==='to')})}/></label>)}
    <button className="plain" onClick={()=>update({minBytes:undefined,maxBytes:undefined,minEdge:undefined,from:undefined,to:undefined})}>清空范围</button>
  </div></details>;
}

// A new account/directory or group gets a separate React lifetime, including in-flight writes.
export default function ResourceSearch(props:Props){
  const media = useMedia();
  const key = JSON.stringify([media.scope,props.account,props.root,props.currentPeer]);
  return <Panel key={key} {...props}/>;
}
function Panel(props:Props){
  const [current,setCurrent] = useState(false);
  const [removed,setRemoved] = useState(false);
  const peer = current ? props.currentPeer : undefined;
  return <section className="resource-search" aria-label="本地资源搜索">
    <div className="rs-tools">
      <strong>搜索资源</strong>
      <select aria-label="搜索范围" value={current?'current':'all'} onChange={e=>setCurrent(e.target.value==='current')}>
        <option value="all">全部跟踪群组</option><option disabled={!props.currentPeer} value="current">当前群组</option>
      </select>
      <label><input type="checkbox" checked={removed} onChange={e=>setRemoved(e.target.checked)}/>包含已移除跟踪群组</label>
    </div>
    <Results key={peer??'global'} {...props} peer={peer} removed={removed}/>
  </section>;
}

// Serialize saves and reopening reads. A slow earlier save cannot overwrite the last edit.
const saves = new Map<string,Promise<unknown>>();
function Results(props:Props & {peer?:string;removed:boolean}){
  const {account,root,text,peer,removed} = props;
  const blocks=useBlockedMedia(account);
  const media = useMedia();
  const scope = JSON.stringify(['resource-search',media.scope,account,root,peer]);
  const api = useRef(props);
  api.current=props;
  const [settings,setSettings]=useState<SearchSettings>();
  const [warning,setWarning]=useState('');
  const [reload,setReload]=useState(0);
  useEffect(()=>{
    let active=true;
    void Promise.resolve(saves.get(scope)).then(()=>api.current.preferences(peer??null,null)).then(value=>{
      if(active) setSettings(value);
    }).catch(()=>{if(active)setWarning('读取偏好失败');});
    return ()=>{active=false;};
  },[peer,scope,reload]);
  function update(patch:Partial<SearchSettings>){
    const next={...settings!,...patch};
    setSettings(next);
    if(invalid(next)) return;
    const save=props.preferences;
    const job=Promise.resolve(saves.get(scope)).then(()=>save(peer??null,next)).catch(()=>{
      if(saves.get(scope)===job)setWarning('保存偏好失败');
    }).finally(()=>{if(saves.get(scope)===job)saves.delete(scope);});
    saves.set(scope,job);
  }
  const [result,setResult]=useState<{key:string;page:SearchPage}>();
  const [failure,setFailure]=useState('');
  const [retry,setRetry]=useState(0);
  const collection=collectionStoreFor(media.scope);
  const favoriteVersion=settings?.status==='favorite'?`${collection.ready}:${collection.favoriteVersion}`:'';
  const key=JSON.stringify([settings,text,removed,favoriteVersion,props.revision]);
  const page=result?.key===key?result.page:undefined;
  const more=useRef<()=>void>(()=>{});
  const bad=settings&&invalid(settings);
  useEffect(()=>{
    if(!settings||bad)return;
    let active=true,loading=false;
    let previous:SearchPage|undefined;
    setFailure('');setResult(undefined);
    async function request(){
      if(!active||loading||(previous&&!previous.after))return;
      loading=true;
      try{
        const favoriteKeys=settings?.status==='favorite'?collection.favoriteKeys:undefined;
        const data=await api.current.query({...settings,peer,text,includeRemoved:removed,favoriteKeys,after:previous?.after??undefined});
        if(!active)return;
        if(previous){
          const identity=(row:SearchRow)=>JSON.stringify([row.peer,row.message_id,row.catalog?.item]);
          const seen=new Set(previous.rows.map(identity));
          const extra=data.rows.filter(row=>!seen.has(identity(row)));
          if(data.after&&(!extra.length||JSON.stringify(data.after)===JSON.stringify(previous.after)))throw Error('游标未推进');
          previous={...data,rows:previous.rows.concat(extra)};
        }else previous=data;
        setResult({key,page:previous});
      }catch{if(active)setFailure('本地查询失败，请确认账号、目录与筛选条件');}
      finally{loading=false;}
    }
    more.current=request;
    const timer=setTimeout(request,160);
    return ()=>{active=false;clearTimeout(timer);};
  },[bad,key,peer,settings,text,removed,retry]);
  const marker=useSearchPaging(failure?undefined:page,more);
  const visible=page?.rows.filter(blocks.allows)??[];
  return <>
    {warning&&<div role="alert">{warning} <button onClick={()=>{setWarning('');setReload(n=>n+1);}}>重新读取</button></div>}
    {settings&&<div className="rs-tools">
      <select aria-label="资源分类" value={settings.category} onChange={e=>update({category:e.target.value})}>
        {Object.entries(categories).map(([value,label])=><option key={value} value={value}>{label}{page?` · ${page.counts[value]??0}`:''}</option>)}
      </select>
      <StatusSelect value={settings.status} change={status=>update({status})}/>
      <select aria-label="资源排序" value={settings.sort} onChange={e=>update({sort:e.target.value})}>
        <option value="newest">最新优先</option><option value="oldest">最早优先</option><option value="largest">最大优先</option>
      </select>
      <label><input type="checkbox" checked={settings.filenameOnly} onChange={e=>update({filenameOnly:e.target.checked})}/>仅文件名</label>
      {!peer&&<label><input type="checkbox" checked={!!settings.alwaysMedia} onChange={e=>update({alwaysMedia:e.target.checked})}/>每次打开群组默认媒体</label>}
      <RangeControls settings={settings} update={update}/>
      <BlockedMedia blocks={blocks}/>
    </div>}
    {bad?<p role="alert">请检查大小、分辨率或日期范围</p>:failure?<p role="alert">{failure} <button onClick={()=>setRetry(n=>n+1)}>重试</button></p>:!page&&!warning?<p role="status">正在查询本地索引…</p>:null}
    {page&&<>
      <p role="status">本地命中 {page.matched} 项 · 范围内资源{totalLabel(page)}{!page.complete?' · 尚未收全，仅显示已收录资源':''}</p>
      {visible.length>0?<LocalGrid blocks={blocks} rows={visible} root={root} scope={scope} searchKey={key} onLocate={props.onLocate}/>:<p className="dim">{page.rows.length?'已加载的匹配资源均已屏蔽':'没有匹配的本地资源'}</p>}
      {page.after&&<div key={page.rows.length} className="search-tail" ref={marker} aria-hidden="true"/>}
    </>}
  </>;
}
export function invalid(s:SearchSettings){
  return (s.minBytes??0)>(s.maxBytes??Infinity)||(s.from??0)>(s.to??Infinity)||[s.minBytes,s.maxBytes,s.minEdge].some(x=>x!=null&&(!Number.isSafeInteger(x)||x<0));
}
export function totalLabel(page:Pick<SearchPage,'total'|'complete'>){
  return page.total==null?'总量统计中':`共${page.complete?'':'约'} ${page.total} 项`;
}

// Resource browsing stays passive; only explicit selection reaches the player.
function LocalGrid({blocks,rows,root,scope,searchKey,onLocate}:{blocks:MediaBlocks;rows:SearchRow[];root:string;scope:string;searchKey:string;onLocate:Props['onLocate']}){
  const media=useMedia();
  const open=useSearchPlayback();
  const safe={...media,hover:()=>{},open:(row:Row)=>open(row as SearchRow,rows),
    download:async()=>{throw Error('请先定位到原群');}};
  const gridOptions={localOnly:true,onLocate:(row:Row)=>onLocate(row as SearchRow)};
  return <MediaContext.Provider value={safe}>
    <div className="rs-tools"><label>定位到原群<select aria-label="定位资源来源" value="" onChange={e=>{if(e.target.value)onLocate(rows[Number(e.target.value)]);}}>
      <option value="">选择资源…</option>
      {rows.map((row,i)=><option key={i} value={i}>{row.sourceTitle}{row.removed?'（已移除）':''} · #{row.message_id} · {row.name}</option>)}
    </select></label></div>
    <CandidateGrid group blocks={blocks} {...gridOptions} scope={scope} proxy="" busy={false} enqueue={safe.download}
      searchCovers={{key:searchKey,rows}}
      result={{rows,root,count:rows.length,bytes:rows.reduce((n,r)=>n+(r.size??0),0)}}/>
  </MediaContext.Provider>;
}
