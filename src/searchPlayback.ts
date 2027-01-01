import {kindOf} from './candidateModel';
import {remoteBlocked} from './catalogPlayback';
import {useMedia} from './mediaContext';
import {usePreviewWorkspace} from './previewStore';
import {selectPlayback,videoVersions} from './quality';
import type {SearchRow} from './ResourceSearch';

// Only an explicit click opens a player. A search row is not a stream grant:
// native playback verifies the peer, message and selected source again.
export function useSearchPlayback(){
 const media=useMedia();
 const workspace=usePreviewWorkspace();
 function online(row:SearchRow){
  return !!row.peer&&!!row.message_id&&!!row.media_id&&!!row.catalog&&!row.removed&&
   !remoteBlocked(row)&&!workspace?.localOnly&&!workspace?.visit&&!!workspace?.searchPeers?.has(row.peer)&&
   (row.previewAllowed??!row.downloadBlocked);
 }
 function playable(row:SearchRow){
  const kind=kindOf(row);
  return media.local(row)?['video','image','gif','audio'].includes(kind):
   ['video','image','gif'].includes(kind)&&online(row);
 }
 function open(row:SearchRow,rows:SearchRow[]){
  if(!playable(row)){
   if(media.local(row)){media.folder(row);return}
   throw Error(['file','audio'].includes(kindOf(row))?'此文件暂不支持在线预览。':'当前媒体不可播放，请检查群组访问权限或文件状态。');
  }
  const list=rows.filter(playable);
  const index=list.indexOf(row);
  if(index<0)throw Error('搜索结果已更新，请重新选择。');
  const playlist=list.map(item=>{
   const r=videoVersions(item);
   // Do not let a removed or inaccessible local item switch to a network variant.
   return {...r,title:r.name||r.title,imageUrl:undefined,
    catalog:!online(item)&&r.catalog?{...r.catalog,remote:'unknown' as const}:r.catalog};
  });
  // A previous player's manual quality must not override a verified local
  // copy on a new search click. The viewer can still switch after opening.
  if(media.local(row))selectPlayback(row);
  media.open(playlist[index],playlist);
 }
 return open;
}
