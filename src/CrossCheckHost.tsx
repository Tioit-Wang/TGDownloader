import {useLayoutEffect,useState,type PropsWithChildren} from 'react';
import type {Row,Tracked} from './desktop';
import type {SearchRow} from './ResourceSearch';
import {useBlockedMedia} from './BlockedMedia';
import {remoteBlocked} from './catalogPlayback';
import {useMedia} from './mediaContext';
import {usePreviewWorkspace} from './previewStore';
import {readThreshold,saveThreshold} from './OnlineDuplicates';
import {accessReason} from './trackingAccess';
import {videoVersions,selectPlayback} from './quality';
import {CrossCheckContext} from './crossCheckContext';
import CrossCheckPanel from './CrossCheckPanel';
import {idleScan,scanGroup} from './crossCheck';

type Props={account:string;root:string;active:boolean;tracked?:Tracked[];locate?:(row:SearchRow)=>void};
export default function CrossCheckHost({children,active,tracked,locate,account,root}:PropsWithChildren<Props>){
 const [request,open]=useState<{row:Row}>();
 const workspace=usePreviewWorkspace();
 const enabled=active&&tracked&&locate;
 useLayoutEffect(()=>{open(undefined)},[active,account,root,workspace]);
 return <CrossCheckContext.Provider value={enabled?row=>open({row}):undefined}>
  {children}
  {enabled&&request&&<Check key={JSON.stringify([request.row.peer,request.row.message_id,request.row.catalog?.item,request.row.media_id])}
   account={account} root={root} source={request.row} tracked={tracked} locate={locate} close={()=>open(undefined)}/>}
 </CrossCheckContext.Provider>;
}
function recentPeers(key:string):string[]{
 try{const value=JSON.parse(localStorage.getItem(key)??'[]');if(Array.isArray(value))return value.filter(v=>typeof v==='string').slice(0,5)}catch{/* optional */}
 return [];
}
function Check({account,root,source,tracked,locate,close}:Required<Omit<Props,'active'>>&{source:Row;close:()=>void}){
 const media=useMedia(),workspace=usePreviewWorkspace();
 const blocks=useBlockedMedia(account);
 const key='cross-check-recent-v1:'+account;
 const [recent,remember]=useState(()=>recentPeers(key));
 const [threshold,setThreshold]=useState(readThreshold);
 const [target,setTarget]=useState<string>();
 const [state,report]=useState(idleScan);
 const available=tracked.filter(t=>!t.removed);
 const groups=available.map(t=>({peer:t.peer,title:t.dialog.title||t.peer,recent:recent.includes(t.peer)}))
  .sort((a,b)=>(a.recent?recent.indexOf(a.peer):5)-(b.recent?recent.indexOf(b.peer):5));
 const visible=new Set(available.filter(t=>!accessReason(t)&&t.dialog.protected===false&&t.dialog.id===t.peer).map(t=>t.peer));
 function online(row:Row){
  const r=row as Partial<SearchRow>;
  return !!workspace&&!workspace.localOnly&&!workspace.visit&&!!row.peer&&visible.has(row.peer)&&
   (!workspace.searchPeers||workspace.searchPeers.has(row.peer))&&!r.removed&&!row.catalog?.historical&&
   (r.previewAllowed??!row.downloadBlocked);
 }
 function canPlay(row:SearchRow){return media.local(row)||(online(row)&&!remoteBlocked(row)&&!!row.media_id&&!!row.size)}
 function play(row:SearchRow){
  if(!canPlay(row))return;
  const item=videoVersions(row);
  if(media.local(row))selectPlayback(row);
  const video={...item,imageUrl:undefined,catalog:!online(row)&&item.catalog?{...item.catalog,remote:'unknown' as const}:item.catalog};
  media.open(video,[video]);
 }
 function start(peer:string){
  if(!available.some(t=>t.peer===peer))return;
  const next=[peer,...recent.filter(id=>id!==peer)].slice(0,5);
  remember(next);saveThreshold(threshold);
  try{localStorage.setItem(key,JSON.stringify(next))}catch{/* optional */}
  setTarget(peer);
 }
 const access=JSON.stringify(available.filter(t=>t.peer===source.peer||t.peer===target).map(t=>[t.peer,t.revision,t.rootEpoch,visible.has(t.peer)]));
 useLayoutEffect(()=>{
  if(!target)return;
  if(!groups.some(g=>g.peer===target)||!blocks.allows(source)){close();return}
  const controller=new AbortController();
  void scanGroup({account,root,source,target,threshold,proxy:media.proxy,allows:blocks.allows,online,signal:controller.signal,report})
   .catch(()=>{if(!controller.signal.aborted)report({...idleScan,phase:'error',error:'对查中断，群组索引或访问范围可能已变化，请重新对查。'})});
  return ()=>controller.abort();
 },[account,root,source,target,threshold,media.proxy,access,workspace,blocks.ids]);
 return <CrossCheckPanel source={source} sourceTitle={groups.find(g=>g.peer===source.peer)?.title||(source as SearchRow).sourceTitle||source.peer||'原群组'}
  groups={groups} target={target} threshold={threshold} onThreshold={setThreshold} onStart={start} state={state}
  onClose={close} onBack={()=>{setTarget(undefined);report(idleScan)}} onPlay={play} canPlay={canPlay} onLocate={row=>{close();locate(row)}}/>;
}
