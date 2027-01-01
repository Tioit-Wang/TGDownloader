import {useMemo,useRef,useSyncExternalStore} from 'react';
import type {Row} from './desktop';

const event='workbench-blocks-changed';
function subscribe(refresh:()=>void){
 window.addEventListener(event,refresh);
 window.addEventListener('storage',refresh);
 return ()=>{window.removeEventListener(event,refresh);window.removeEventListener('storage',refresh)};
}
function read(key:string){
 try{return localStorage.getItem(key)??'[]'}catch{return '[]'}
}
function parse(value:string):Set<string>{
 try{
  const ids:unknown=JSON.parse(value);
  if(Array.isArray(ids))return new Set(ids.filter(id=>typeof id==='string'&&id.trim()));
 }catch{/* Ignore malformed local preferences. */}
 return new Set();
}
export function useBlockedMedia(account:string){
 const key='workbench-blocks-v1:'+account;
 const raw=useSyncExternalStore(subscribe,()=>read(key));
 const ids=useMemo(()=>parse(raw),[raw]);
 function update(id:string,block:boolean){
  try{
   const next=parse(localStorage.getItem(key)??'[]');
   if(block)next.add(id);else next.delete(id);
   if(next.size)localStorage.setItem(key,JSON.stringify([...next]));else localStorage.removeItem(key);
  }catch{throw Error('无法保存屏蔽列表，请检查本机存储权限')}
  window.dispatchEvent(new Event(event));
 }
 return {ids,update,allows:(row:Row)=>!ids.size||(!ids.has(row.media_id??'')&&!row.variants?.some(v=>ids.has(v.media_id)))};
}
export type MediaBlocks=ReturnType<typeof useBlockedMedia>;
export function BlockedMedia({blocks}:{blocks:MediaBlocks}){
 const dialog=useRef<HTMLDialogElement>(null);
 const error=useRef<HTMLParagraphElement>(null);
 if(!blocks.ids.size)return null;
 return <>
  <button className="cg-btn" type="button" onClick={()=>dialog.current?.showModal()}>已屏蔽 · {blocks.ids.size}</button>
  <dialog ref={dialog} className="desk-dialog cg-dialog" aria-label="已屏蔽的媒体 ID">
   <h2>已屏蔽的媒体 ID</h2>
   <p className="cg-dialog-sum">仅在本机当前账号的工作台隐藏，适用于所有群组，不删除文件。</p>
   <div>{[...blocks.ids].reverse().map(id=><p key={id} style={{display:'flex',alignItems:'center',gap:12,justifyContent:'space-between'}}>
    <code style={{overflowWrap:'anywhere'}}>{id}</code>
    <button type="button" className="cg-btn" onClick={()=>{
     try{blocks.update(id,false);if(blocks.ids.size===1)dialog.current?.close()}
     catch(e){if(error.current)error.current.textContent=String(e)}
    }}>解除屏蔽</button>
   </p>)}</div>
   <p role="alert" ref={error}/>
   <footer><button className="cg-btn" type="button" onClick={()=>dialog.current?.close()}>关闭</button></footer>
  </dialog>
 </>;
}
