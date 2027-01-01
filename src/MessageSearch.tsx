import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {BlockedMedia, useBlockedMedia} from './BlockedMedia';
import {collectionStoreFor} from './CollectionStore';
import {useMedia} from './mediaContext';
import ResourceSearch, {categories, invalid, RangeControls, StatusSelect,
  type ResourceSearchProps, type SearchPage, type SearchSettings} from './ResourceSearch';
import MessageCard from './MessageCard';
import {useSearchCovers} from './useSearchCovers';
import {useSearchPaging} from './useSearchPaging';
import './MessageSearch.css';

type Props = ResourceSearchProps & {active:boolean};
const initial:SearchSettings = {sort:'newest', category:'all', filenameOnly:false};

// Keep the keyword within this workspace. Unmount results, menus and outstanding
// requests when leaving the page; recheck the current scope on return.
export default function MessageSearch({trackedCount,...props}:Omit<Props,'text'> & {trackedCount?:number}) {
  const [value,setValue]=useState('');
  const input=useRef<HTMLInputElement>(null);
  if(!props.active)return null;
  const text=value.trim();
  return <section className="search-page links" aria-labelledby="search-title">
    <div className="work-header"><div><h1 id="search-title">搜索</h1>
      <p>关键词只在本机搜索。优先显示缓存图片，缺失的封面会按需联网加载。</p>
    </div></div>
    <div className="ms-input" role="search">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
      <input type="search" ref={input} value={value} aria-label="搜索本地消息和文件名" placeholder="输入关键词，搜索消息说明或文件名" autoComplete="off" onChange={e=>setValue(e.currentTarget.value)}/>
      {value&&<button className="plain" type="button" aria-label="清空搜索" onClick={()=>{setValue('');input.current?.focus()}}>清空</button>}
    </div>
    {text?<Results {...props} text={text}/>:<div className="work-empty ms-empty">
      <h2>{trackedCount===0?'尚未跟踪群组':'搜索已跟踪群组'}</h2>
      <p>{trackedCount===0?'在工作台添加群组，收录媒体后即可在这里搜索。':'用空格分隔多个关键词，查找同时包含这些词的消息。'}</p>
    </div>}
  </section>;
}

// Message filters are temporary. Changing them must not rewrite the feed or resource preferences.
function Results(props:Props) {
  const [resources,setResources] = useState(false);
  return <div className="ms-search">
    <div className="desk-seg ms-mode" role="group" aria-label="搜索结果展示方式">
      <button type="button" aria-pressed={!resources} onClick={()=>setResources(false)}>按消息</button>
      <button type="button" aria-pressed={resources} onClick={()=>setResources(true)}>按资源</button>
    </div>
    {resources ? <ResourceSearch {...props}/> : <Messages key={JSON.stringify([props.account,props.root,props.currentPeer])} {...props}/>}
  </div>;
}

function Messages({account,text,currentPeer,query,onLocate,active,revision}:Props) {
  const blocks=useBlockedMedia(account);
  const media=useMedia();
  const collection=collectionStoreFor(media.scope);
  const [current,setCurrent]=useState(false);
  const [field,setField]=useState('all');
  const [filters,setFilters]=useState(initial);
  const [reload,retry]=useState(0);
  const [updated,setUpdated]=useState(false);
  const [result,setResult]=useState<{key:string;page:SearchPage}>();
  const [failure,setFailure]=useState(false);
  const [pending,setPending]=useState(false);
  const peer=current?currentPeer:undefined;
  const favoriteVersion=filters.status==='favorite'?`${collection.ready}:${collection.favoriteVersion}`:'';
  const key=JSON.stringify([media.scope,revision,text,peer,field,filters,[...blocks.ids],favoriteVersion,active,reload]);
  const api=useRef(query);
  api.current=query;
  const loadMore=useRef<()=>void>(()=>{});
  const region=useRef<HTMLElement>(null);
  const page=result?.key===key?result.page:undefined;
  const covers=useSearchCovers(region,page&&!failure?key:undefined,page?.posts?.length??0,':scope > .ms-post');
  const tail=useSearchPaging(failure?undefined:page,loadMore);
  const badRange=invalid(filters);
  const tooLong=text.split(/\s+/u).length>32||new TextEncoder().encode(text).length>2048;
  const bad=badRange||tooLong;
  function update(patch:Partial<SearchSettings>){setFilters(value=>({...value,...patch}))}
  useLayoutEffect(()=>{
    if(active)region.current?.closest('main.desk-pane')?.scrollTo(0,0);
  },[active,text,peer,filters,field]);
  useEffect(()=>{
    // Content arrivals must not reset a reader's page. Access changes still
    // invalidate the key synchronously via revision and the blocked set.
    const refresh=()=>setUpdated(true);
    window.addEventListener('catalog-committed',refresh);
    return ()=>window.removeEventListener('catalog-committed',refresh);
  },[]);
  useEffect(()=>{
    setFailure(false);setPending(false);setUpdated(false);
    if(!active||bad)return;
    let live=true,loading=false;
    let previous:SearchPage|undefined;
    const request={...filters,peer,text,messages:true,blockedMedia:[...blocks.ids],
      filenameOnly:field==='filename',captionOnly:field==='caption',limit:24,
      favoriteKeys:filters.status==='favorite'?collection.favoriteKeys:undefined};
    async function fetchPage(){
      if(!live||loading||(previous&&!previous.after))return;
      loading=true;setPending(true);
      try{
        const next=await api.current({...request,after:previous?.after??undefined});
        if(!live)return;
        if(!next.posts||next.posts.some(p=>!p.rows.length))throw Error('消息页无效');
        if(previous?.posts){
          const seen=new Set(previous.posts.map(p=>p.key));
          const extra=next.posts.filter(p=>!seen.has(p.key));
          if(next.after&&(!extra.length||JSON.stringify(next.after)===JSON.stringify(previous.after)))throw Error('游标未推进');
          previous={...next,posts:previous.posts.concat(extra)};
        }else previous=next;
        setResult({key,page:previous});
      }catch{if(live)setFailure(true)}
      finally{loading=false;if(live)setPending(false)}
    }
    loadMore.current=fetchPage;
    const timer=window.setTimeout(fetchPage,160);
    return ()=>{live=false;clearTimeout(timer)};
  },[key,active,bad]);
  const reset=()=>{setFilters(initial);setCurrent(false);setField('all')};
  return <section ref={region} className="resource-search ms-results" aria-label="本地消息搜索">
    <div className="rs-tools ms-tools">
      <select aria-label="搜索范围" value={current?'current':'all'} onChange={e=>setCurrent(e.target.value==='current')}>
        <option value="all">全部跟踪群组</option><option disabled={!currentPeer} value="current">当前群组</option>
      </select>
      <select aria-label="匹配位置" value={field} onChange={e=>setField(e.target.value)}>
        <option value="all">说明和文件名</option><option value="caption">仅消息说明</option><option value="filename">仅文件名</option>
      </select>
      <select aria-label="附件类型" value={filters.category} onChange={e=>update({category:e.target.value})}>
        {Object.entries(categories).map(([id,label])=><option key={id} value={id}>{id==='all'?'全部类型':label}</option>)}
      </select>
      <select aria-label="消息时间顺序" value={filters.sort} onChange={e=>update({sort:e.target.value})}>
        <option value="newest">最新优先</option><option value="oldest">最早优先</option>
      </select>
      <StatusSelect value={filters.status} change={status=>update({status})}/>
      <RangeControls settings={filters} update={update}/>
      <BlockedMedia blocks={blocks}/>
      <button className="plain" type="button" onClick={reset}>重置筛选</button>
    </div>
    {bad?<p role="alert">{tooLong?'请将搜索词缩短到 32 个词、2048 字节以内':'请检查日期、大小和分辨率范围'}</p>:
      failure?<p role="alert">本地索引或搜索范围已改变，请重新查询。 <button type="button" className="soft" onClick={()=>retry(n=>n+1)}>重新查询</button></p>:
      !page?<p role="status">正在查询本地消息…</p>:<>
        <p className="ms-total" role="status" data-count={page.matched}><span>找到 <strong>{page.matched}</strong> 条消息{!page.complete?' · 历史尚未收全，仅显示已收录内容':''}</span>
          {updated&&<button className="plain ms-refresh" type="button" onClick={()=>{region.current?.closest('main.desk-pane')?.scrollTo(0,0);retry(n=>n+1)}}>有更新 · 重新搜索</button>}
        </p>
        {!page.matched&&<div className="dim">没有匹配的本地消息。可尝试其他关键词或重置筛选。</div>}
        {page.posts?.map((post,i)=><MessageCard key={post.key} post={post} text={text} blocks={blocks} onLocate={onLocate}
          coverAhead={covers&&i>=covers.first&&i<covers.end?covers.ahead:undefined} prefetchCovers={!!covers?.started}/>)}
        {page.after&&<div key={page.posts?.length} className="search-tail" ref={tail} role="status">{pending?'正在加载消息…':''}</div>}
      </>}
  </section>;
}
