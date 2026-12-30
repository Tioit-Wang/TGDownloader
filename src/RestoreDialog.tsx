import {useEffect,useRef,useState} from 'react';
import type {Tracked} from './desktop';
import './TrackDialog.css';

export type Restore=(row:Tracked,subscription?:boolean,catchUp?:boolean)=>Promise<void>;
type Props={row:Tracked;restore:Restore;close:(message?:string)=>void};

export default function RestoreDialog({row,restore,close}:Props){
 const dialog=useRef<HTMLDialogElement>(null);
 const locked=useRef(false);
 const [pending,setPending]=useState(false);
 const [error,setError]=useState('');
 const [subscription,setSubscription]=useState(false);
 const [catchUp,setCatchUp]=useState(false);
 useEffect(()=>{const el=dialog.current!;el.showModal();return()=>el.close()},[]);
 async function confirm(){
  if(locked.current)return;
  locked.current=true;setPending(true);setError('');
  try{
   await restore(row,subscription,subscription&&catchUp);
   close(subscription?'已重新跟踪并恢复订阅设置。':'已重新跟踪，未开启订阅下载。');
  }catch(e){locked.current=false;setPending(false);setError(String(e))}
 }
 return <dialog className="track-dialog restore-dialog" ref={dialog} aria-labelledby="restore-heading" onCancel={e=>{e.preventDefault();if(!locked.current)close()}}>
  <h2 id="restore-heading">重新跟踪 <bdi>{row.dialog.title||row.peer}</bdi></h2>
  <p>沿用原来的目录、规则、排序和浏览位置。默认只恢复跟踪，不下载文件。</p>
  <label><input type="checkbox" checked={subscription} disabled={pending} onChange={e=>{setSubscription(e.target.checked);setCatchUp(false)}}/>同时恢复订阅下载</label>
  <label><input type="checkbox" checked={catchUp} disabled={pending||!subscription} onChange={e=>setCatchUp(e.target.checked)}/>补齐取消跟踪期间的新增资源</label>
  <p>仅恢复订阅时，从现在起接收新增资源。补齐只处理移除期间符合规则的新发布资源，不解除手动暂停。</p>
  {error&&<p role="alert">{error}</p>}
  <footer><button className="plain" disabled={pending} onClick={()=>close()}>取消</button><button disabled={pending} onClick={()=>void confirm()}>{pending?'正在核验…':'确认重新跟踪'}</button></footer>
 </dialog>;
}
