import {useCallback,useEffect,useRef,useState} from 'react';
import {filteredFeed,nearby,resolveReading,saveReading,type DateSpan,type FilteredPage,type GridReading,type Reading,type ReadingScope} from './readingBridge';
import type {SearchCursor,SearchQuery} from './ResourceSearch';
import {readingKey} from './candidateModel';
import type {Preview} from './desktop';

type Options={scope:ReadingScope;query?:SearchQuery;snapshot?:Preview;active:boolean;online:boolean;visit?:string;proxy:string;target?:import('./ResourceSearch').SearchRow};
export function useReadingFeed({scope,query,snapshot,active,online,visit,proxy,target}:Options){
 const key=JSON.stringify([scope,query]);
 const located=useRef<typeof target>(undefined);
 const [value,setValue]=useState<{key:string;page:FilteredPage;jump:GridReading['jump'];count:number;away:boolean}>();
 const [pending,setPending]=useState(false);
 const [failure,setFailure]=useState('');
 const [published,setPublished]=useState<number>();
 const [note,setNote]=useState('');
 const sequence=useRef(0);
 const position=useRef<Reading|undefined>(undefined);
 const start=useRef<SearchCursor|undefined>(undefined);
 const live=useRef(true);
 const current=snapshot&&value?.key===key?value:undefined;
 const transport=useRef(online);
 transport.current=online;
 const visibleKey=useRef('');
 const establish=useRef(false);
 const queryKey=useRef('');
 const seeking=useRef(false);
 const dirty=useRef(false);
 const [retry,setRetry]=useState(0);
 useEffect(()=>{live.current=true;return ()=>{live.current=false;sequence.current++}},[]);
 async function request(mode:'restore'|'refresh'|'date'|'latest'|'more'|'locate'|'newer',span?:DateSpan){
  if(!query||!snapshot)return;
  const id=++sequence.current;
  const valid=()=>live.current&&id===sequence.current;
  const append=mode==='more'&&current;
  const prepend=mode==='newer'&&current;
  const anchor=prepend?prepend.page.rows[0]:mode==='locate'?target:undefined;
  const slot=anchor?.message_id&&anchor.catalog?{message:anchor.message_id,item:anchor.catalog.item}:undefined;
  const jumping=mode==='date'||mode==='latest'||!!slot;
  seeking.current=jumping;
  setFailure('');setPending(true);
  if(!append&&mode!=='refresh')setNote('');
  try{
  let result=append?position.current!:await resolveReading(scope,query,span,slot,mode==='latest'?'latest':'restore');
   if(!valid())return;
   if(slot&&(!result.exact||result.target?.message!==slot.message||result.target.item!==slot.item)){
    throw Error('目标媒体已失效或不在当前群组中，请重新搜索。');
   }
   if(span&&result.needsFetch&&transport.current&&!document.hidden){
    const {committed}=await nearby(scope,span,proxy,visit);
    if(!valid())return;
    if(committed){
     result=await resolveReading(scope,query,span);
     if(!valid())return;
     window.dispatchEvent(new Event('catalog-committed'));
    }
   }
   const first=mode==='latest'?undefined:mode==='refresh'||append?start.current:result.after??undefined;
   let after=append?append.page.after??undefined:first;
   const rows=new Map((append?append.page.rows:[]).map(row=>[readingKey(row),row]));
   let page:FilteredPage;
   const minimum=mode==='refresh'?(current?.page.rows.length??1):1;
   const pin=mode==='refresh'&&current?.page.rows.some(row=>readingKey(row)===visibleKey.current)?visibleKey.current:'';
   do{
    page=await filteredFeed(scope,query,after);
    if(!valid())return;
    if(page.root!==scope.root||page.rows.some(row=>row.peer!==scope.peer||!row.catalog))throw Error('目录或群组已改变');
    if(page.after&&(!page.rows.length||JSON.stringify(after)===JSON.stringify(page.after)))throw Error('本地游标未推进');
    for(const row of page.rows)rows.set(readingKey(row),row);
    after=page.after??undefined;
   }while(after&&(rows.size<minimum||!!pin&&!rows.has(pin)&&rows.size<minimum+result.newCount));
   if(slot){
    const hit=rows.get(readingKey(anchor!));
    if(!hit||hit.catalog?.version!==anchor?.catalog?.version)throw Error('目标媒体已变更，请重新搜索。');
    if(prepend){
     const prior=new Map<string,typeof hit>();
     for(const [k,row] of rows){if(k===readingKey(hit))break;prior.set(k,row)}
     if(!prior.size&&first)throw Error('本地游标未推进');
     rows.clear();
     for(const [k,row] of prior)rows.set(k,row);
     for(const row of prepend.page.rows)rows.set(readingKey(row),row);
     page={...prepend.page};
    }else located.current=target;
   }
   page={...page,rows:[...rows.values()],count:rows.size};
   const head=page.newest??page.rows.reduce((n,r)=>Math.max(n,r.message_id??0),0);
   if(!result.seen||mode==='latest'){
    result={...result,seen:head,newCount:0};
    establish.current=true;
   }
   position.current=result;
   start.current=first;
   if(span&&!result.exact)setNote(result.target?'所选日期没有匹配项，已定位到最近资源':'当前筛选下没有可见资源');
   let jump=(append||prepend||mode==='refresh')&&current?current.jump:{target:mode==='latest'?null:result.target,offset:result.offset,top:mode==='latest'||!result.target,highlight:mode==='locate'};
   if(mode==='refresh'&&jump.highlight&&target&&rows.get(readingKey(target))?.catalog?.version!==target.catalog?.version){
    setNote('目标媒体已变更，请重新搜索。');
    jump={target:null,offset:0};
   }
   setValue({key,page,jump,count:result.newCount,away:!!first||!!span});
  }catch(e){if(valid())setFailure(String(e))}
  finally{
   if(valid()){
    setPending(false);seeking.current=false;
    if(dirty.current){dirty.current=false;setRetry(n=>n+1)}
   }
  }
 }
 useEffect(()=>{
  if(!query||!snapshot||!active){sequence.current++;seeking.current=false;setPending(false);return}
  const changed=queryKey.current!==key;
  if(changed){queryKey.current=key;position.current=undefined;start.current=undefined}
  if(!changed&&seeking.current){dirty.current=true;return}
  if(!target)located.current=undefined;
  void request(target&&target!==located.current?'locate':changed||!current?'latest':'refresh');
 },[key,snapshot,retry,active,target]);
 const report:GridReading['report']=useCallback((slot,offset,save)=>{
  const r=position.current;
  if(!r)return;
  visibleKey.current=JSON.stringify([scope.peer,slot.message,slot.item]);
  if(live.current)setPublished(slot.published);
  if(save||establish.current){
   establish.current=false;
   void saveReading(scope,slot,offset,r.seen,r.fence).catch(()=>{if(live.current)setFailure('阅读位置保存失败，请重新读取索引')});
  }
 },[scope.account,scope.peer,scope.root]);
 return {page:current?.page,reading:current?{jump:current.jump,report}:undefined,pending,failure,note,
  newer:current?.jump.highlight&&start.current&&!pending&&!failure?()=>{if(active&&!seeking.current)void request('newer')}:undefined,
  latest:()=>void request('latest'),jump:(span:DateSpan)=>void request('date',span),published,updates:current?.count??0,away:current?.away??false,
  more:()=>{if(active&&!pending&&current?.page.after)void request('more')},retry:()=>setRetry(n=>n+1)};
}
