import {desktop,coverBatchSize,type Row} from './desktop';
import type {SearchCursor,SearchRow} from './ResourceSearch';
import type {ScanState} from './crossCheckTypes';
import {comparisonBatch} from './Cover';
import {compatibleDuration,coverScore,fingerprint,identityGroups} from './duplicateMatching';
import {previewSession} from './previewStore';

export const idleScan:ScanState={phase:'idle',checked:0,total:0,complete:false,processed:0,candidates:0,missing:0,hits:[]};
type Input={account:string;root:string;proxy:string;source:Row;target:string;threshold:number;
 allows:(row:Row)=>boolean;online:(row:Row)=>boolean;signal:AbortSignal;report:(state:ScanState)=>void};

export async function scanGroup({account,root,proxy,source,target,threshold,allows,online,signal,report}:Input){
 const scope=JSON.stringify([account,root]),session=previewSession(scope);
 if(!session)throw Error('工作区不可用');
 signal=AbortSignal.any([signal,session.signal]);
 const state:ScanState={...idleScan,phase:'index',hits:[]};
 function publish(){signal.throwIfAborted();report({...state,hits:state.hits.slice()})}
 const rows:SearchRow[]=[],seen=new Set<string>();
 let after:SearchCursor|undefined,blocked=0;
 const ids=new Set([source.media_id,...(source.variants??[]).map(v=>v.media_id)].filter(id=>id?.trim()));
 publish();
 do{
  signal.throwIfAborted();
  const page=await desktop.search(account,root,{peer:target,category:'video',sort:'newest',limit:200,after});
  signal.throwIfAborted();
  if(after&&page.matched!==state.total)throw Error('群组索引已变化');
  state.total=page.matched;state.complete=page.complete;
  for(const row of page.rows){
   const key=JSON.stringify([row.message_id,row.catalog?.item]);
   if(row.peer!==target||row.removed||row.kind!=='video'||!row.catalog||!row.message_id||seen.has(key))throw Error('索引范围已变化');
   seen.add(key);state.checked++;
   if(row.peer===source.peer&&row.message_id===source.message_id&&row.catalog.item===(source.catalog?.item??0))continue;
   if(!allows(row)){blocked++;continue}
   rows.push(row);
   if(ids.has(row.media_id)||row.variants?.some(v=>ids.has(v.media_id)))state.hits.push({row});
  }
  if(page.after&&!page.rows.length)throw Error('分页无进展');
  after=page.after??undefined;publish();
 }while(after);
 if(state.checked!==state.total)throw Error('索引范围已变化');
 // Reconcile transitive quality aliases across page boundaries before visual matching.
 const [family]=identityGroups([{row:source},...rows.map(row=>({row}))]);
 const exact=new Set(family.map(item=>item.row));
 state.hits=rows.filter(row=>exact.has(row)).map(row=>({row}));
 const candidates=rows.filter(row=>!exact.has(row)&&compatibleDuration(source,row));
 state.candidates=candidates.length;state.phase='covers';state.blocked=blocked;publish();
 let offline=false;
 async function prints(batch:Row[]){
  signal.throwIfAborted();
  // Never reuse a removed-group visit or a download grant for another group.
  const inputs=batch.map(row=>online(row)?{...row,downloadBlocked:undefined}:{...row,downloadBlocked:'仅限本地缓存'});
  const replies=await comparisonBatch(scope,proxy,inputs,offline,signal,()=>{},undefined,true);
  signal.throwIfAborted();
  return Promise.all(replies.map(async reply=>{
   if(typeof reply==='string')return fingerprint(reply).catch(()=>undefined);
   if(reply&&['cooldown','scope','verify'].includes(reply.reason))offline=true;
   return undefined;
  }));
 }
 if(candidates.length){
  const [reference]=await prints([source]);
  if(!reference){state.missing=state.candidates;state.processed=state.candidates;state.sourceMissing=true}
  else for(let i=0;i<candidates.length;i+=coverBatchSize){
   const batch=candidates.slice(i,i+coverBatchSize),samples=await prints(batch);
   for(const [index,row] of batch.entries()){
    const sample=samples[index];state.processed++;
    if(!sample){state.missing++;continue}
    const score=coverScore({kind:'video',duration:source.duration},row,reference,sample,threshold);
    if(score!==undefined)state.hits.push({row,score});
   }
   publish();
  }
 }
 state.phase='done';publish();
}
