import {useEffect,useRef,useState} from 'react';
import DiscoveryRules,{initialDraft,parseRule} from './DiscoveryRules';
import type {Tracked,GrantChoice as Choice} from './desktop';
import './GrantDialog.css';

type Props={row:Tracked;root:string;submit:(choice:Choice)=>Promise<void>;close:()=>void};

export default function GrantDialog({row,root,submit,close}:Props){
 const dialog=useRef<HTMLDialogElement>(null);
 const locked=useRef(false);
 const [pending,setPending]=useState(false);
 const [error,setError]=useState('');
 const [mode,setMode]=useState<Choice['mode']>('inherit');
 const [replacement,setReplacement]=useState(false);
 const [expanded,setExpanded]=useState(false);
 const [draft,setDraft]=useState(()=>initialDraft('inherit'));
 const custom=JSON.stringify(draft)!==JSON.stringify(initialDraft(mode));
 const parsed=parseRule(draft);
 const invalid=!row.subscribed&&custom&&typeof parsed==='string'?parsed:'';
 const enabled=!row.subscribed;
 const title=enabled?'开启订阅下载':'关闭订阅下载';
 useEffect(()=>{
  const el=dialog.current!;
  el.showModal();
  return ()=>el.close();
 },[]);

 function cancel(){if(!locked.current)close()}
 async function confirm(){
  if(locked.current||invalid)return;
  locked.current=true;
  setPending(true);setError('');
  try{
   await submit({enabled,mode:enabled?mode:'inherit',replacement:enabled&&replacement,
    ...(enabled&&custom&&typeof parsed!=='string'?{rules:parsed}:{})});
  }catch(reason){
   const detail=reason instanceof Error?reason.message:typeof reason==='string'?reason:'';
   setError((enabled?'开启失败，订阅下载未生效。':'关闭失败，订阅下载未关闭。')+detail);
   locked.current=false;setPending(false);
   return;
  }
  if(dialog.current?.open)close();
 }

 return <dialog className="desk-dialog grant-dialog" ref={dialog} aria-labelledby="grant-title" aria-describedby="grant-scope" onCancel={e=>{e.preventDefault();cancel()}}>
  <h2 id="grant-title">{title}</h2>
  <dl>
   <dt>群组</dt><dd><bdi>{row.dialog.title||row.peer}</bdi></dd>
   <dt>下载目录</dt><dd><bdi>{root}</bdi></dd>
  </dl>
  {enabled?<>
   <p id="grant-scope">只下载开启后新发布且符合规则的资源，不会补下载历史资源。确认时以远端最新消息为开启基线。核验失败时，订阅不会生效。</p>
   <label className="grant-mode">下载规则
    <select value={mode} disabled={pending||custom} onChange={e=>{
     const next=e.target.value as Choice['mode'];setMode(next);setDraft(initialDraft(next));
    }}>
     <option value="inherit">继承全局规则</option>
     <option value="media">仅本群：全部媒体</option>
     <option value="video">仅本群：视频</option>
     <option value="image">仅本群：图片</option>
    </select>
   </label>
   <details className="ds-details" onToggle={e=>setExpanded(e.currentTarget.open)}>
    <summary>本群详细规则{custom?' · 已覆盖快捷选择':''}</summary>
    {expanded&&<>
     <p>修改后以本群详细规则为准，不再继承其他全局条件。子目录相对于上方下载目录。</p>
     <DiscoveryRules group draft={draft} change={setDraft} disabled={pending}/>
     <button type="button" className="soft" disabled={pending||!custom} onClick={()=>setDraft(initialDraft(mode))}>恢复快捷选择</button>
    </>}
   </details>
   {invalid&&<p role="alert">{invalid}</p>}
   <label className="grant-replacement"><input type="checkbox" checked={replacement} disabled={pending} onChange={e=>setReplacement(e.target.checked)} aria-describedby="grant-version"/>自动下载替换版本</label>
   <p id="grant-version">替换媒体不算新增。勾选后仍需匹配规则、核验权限并去重，不会覆盖旧文件。</p>
  </>:<p id="grant-scope">关闭后将停止本群今后的订阅下载，保留已下载的文件，继续跟踪本群。</p>}
  {error&&<p role="alert">{error}</p>}
  <footer>
   <button type="button" className="soft" disabled={pending} onClick={cancel}>取消</button>
   <button type="button" disabled={pending||!!invalid} onClick={confirm}>{pending?(enabled?'正在核验…':'正在关闭…'):title}</button>
  </footer>
 </dialog>;
}
