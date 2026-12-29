import {useEffect,useRef,useState} from 'react';
import {desktop} from './desktop';
import {downloadQuality} from './quality';

export default function BotPanel({proxy,ready}:{proxy:string;ready:boolean}) {
 const field=useRef<HTMLInputElement>(null);
 const [info,setInfo]=useState<Awaited<ReturnType<typeof desktop.bot>>>({running:false,status:'读取中…'});
 const [busy,setBusy]=useState(false);
 const [error,setError]=useState('');
 const seq=useRef(0);
 async function act(action:Parameters<typeof desktop.bot>[0]) {
  const id=++seq.current;
  if(action!=='status'){setBusy(true);setError('')}
  const token=action==='save'?field.current?.value.trim():undefined;
  if(action==='save'&&field.current)field.current.value='';
  try {const result=await desktop.bot(action,proxy.trim(),token,action==='start'?downloadQuality():undefined);if(id===seq.current)setInfo(result)}
  catch(e){if(id===seq.current)setError(String(e))}
  finally{if(action!=='status')setBusy(false)}
 }
 useEffect(()=>{void act('status')},[]);
 useEffect(()=>{
  if(!info.running||busy)return;
  const timer=setTimeout(()=>void act('status'),3000);
  return ()=>clearTimeout(timer);
 },[info,busy]);
 return <details><summary>私人 Bot · {info.running?'运行中':'关闭'}</summary>
 <p role="status">{info.status}</p>
 {error&&<p role="alert">{error}</p>}
 {info.running?<><p className="path">{info.proxy}<br/>{info.root}</p><button disabled={busy} onClick={()=>act('stop')}>关闭 Bot</button></>:<>
 <p>仅接收本人私聊。启动时绑定当前代理和媒体目录，重启应用后默认关闭。</p>
 <input ref={field} type="password" aria-label="Bot 令牌" placeholder="Bot 令牌" autoComplete="off" maxLength={150}/>
 <button disabled={busy||!ready} onClick={()=>act('save')}>加密保存</button>
 <button disabled={busy||!ready} onClick={()=>act('forget')}>删除令牌</button>
 <button disabled={busy||!ready} onClick={()=>act('start')}>{ready?'启动 Bot':'请先选择媒体目录'}</button></>}
 </details>;
}
