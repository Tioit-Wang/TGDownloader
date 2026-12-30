import {desktop} from './desktop';
import {useSyncExternalStore} from 'react';

export type PreviewWorkspace={account:string;root:string;localOnly?:boolean;visit?:string;onWarning?:(message:string)=>void};
export type PreviewKey={peer:string;resource:string;category:'photo'|'cover';variant:'jpeg'};

// Groups owns one registration per committed workspace. Identity (not just
// account + root) also invalidates late replies after switching A -> B -> A.
let active:PreviewWorkspace|undefined;
// Revocation is not the same as a standalone host that never registered.
const revoked:PreviewWorkspace={account:'',root:'',localOnly:true};
const listeners=new Set<()=>void>();
function subscribe(listener:()=>void){listeners.add(listener);return ()=>{listeners.delete(listener)}}
function publish(next?:PreviewWorkspace){active=next;listeners.forEach(listener=>listener())}
export function configurePreviewStore(options:PreviewWorkspace){
 const session={...options};
 publish(session);
 return ()=>{if(active===session)publish(revoked)};
}
export function usePreviewWorkspace(){return useSyncExternalStore(subscribe,()=>active)}

export function previewSession(scope:string,registration=active){
 let workspace=registration;
 if(!workspace){
  // A standalone MediaHost still has an explicit scope. Never guess an
  // account from a peer, a file id, or a previously mounted workspace.
  try{
   const pair:unknown=JSON.parse(scope);
   if(!Array.isArray(pair)||pair.length!==2||pair.some(x=>typeof x!=='string'))return;
   workspace={account:pair[0],root:pair[1]};
  }catch{return}
 }
 const {account,root,localOnly,onWarning}=workspace;
 if(!account||!root||scope!==JSON.stringify([account,root]))return;
 const current=()=>registration===active;
 async function cache(key:PreviewKey,value?:string,live=()=>true,warn=onWarning){
  if(!current()||!live())return;
  try{
   const result=await desktop.previewCache({account,root},key,value);
   if(!current()||!live()||result===null)return;
   if(!result.startsWith('data:image/jpeg;base64,'))throw Error('预览格式无效');
   return result;
  }catch(error){
   if(current()&&live()){
    const reason=typeof error==='string'?`：${error}`:'';
    warn?.(`预览缓存${value===undefined?'读取失败':'未写入'}${reason}`);
   }
  }
 }
 return {current,cache,localOnly,onWarning};
}

// localCoverKey is minted and rechecked by localVideoCover against the
// workspace, receipt and current file metadata. MediaLibrary passes only it.
export async function cache(resource:string,value?:string){
 if(!active||!/^local-video-v1:[0-9a-f]{64}$/.test(resource))return;
 const session=previewSession(JSON.stringify([active.account,active.root]));
 return session?.cache({peer:'local',resource,category:'cover',variant:'jpeg'},value);
}
