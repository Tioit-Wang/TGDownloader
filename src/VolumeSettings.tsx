import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {desktop,type VolumeInfo} from './desktop';
import './VolumeSettings.css';

type Props={path?:string;visible:boolean;onStatus:(value:VolumeInfo)=>void};
const gib=(bytes:number)=>`${(bytes/2**30).toFixed(2)} GiB`;

export function VolumeSettings(props:Props){
 // A new directory owns a fresh draft, snapshot and request lifetime (including A → B → A).
 return <VolumeEditor key={props.path} {...props}/>;
}

function VolumeEditor({visible,onStatus,path}:Props){
 const [info,setInfo]=useState<VolumeInfo>();
 const [draft,setDraft]=useState<string>();
 const [busy,setBusy]=useState(false);
 const [notice,setNotice]=useState('');
 const live=useRef(false);
 const pending=useRef(false);
 const reserve=useRef<number|undefined>(undefined);
 const notify=useRef(onStatus);
 useLayoutEffect(()=>{notify.current=onStatus},[onStatus]);
 useLayoutEffect(()=>{live.current=true;return ()=>{live.current=false}},[]);

 async function request(value?:number){
  if(pending.current||!live.current)return;
  pending.current=true;setBusy(true);
  let result:VolumeInfo;
  try{
   result=await desktop.volume(value);
  }catch(error){
   if(!live.current)return;
   const message=`${value===undefined?'读取':'保存'}失败：${String(error)}`;
   notify.current({reserveGib:reserve.current??0,status:null,error:message});
   setInfo(undefined);setNotice(message);
   return;
  }finally{
   pending.current=false;
   if(live.current)setBusy(false);
  }
  if(!live.current)return;
  reserve.current=result.reserveGib;
  setInfo(result);notify.current(result);
  if(value!==undefined){setDraft(undefined);setNotice('预留已保存')}
  else setNotice('');
 }
 // Read once even off-screen. Refresh on entry and at low frequency only while visible.
 useEffect(()=>{
  const first=setTimeout(()=>void request(),0);
  return ()=>clearTimeout(first);
 },[]);
 useEffect(()=>{
  if(!visible)return;
  const refresh=()=>{if(!document.hidden)void request()};
  const timer=setInterval(refresh,30000);
  document.addEventListener('visibilitychange',refresh);
  return ()=>{clearInterval(timer);document.removeEventListener('visibilitychange',refresh)};
 },[visible]);
 const wasVisible=useRef(visible);
 useEffect(()=>{
  if(visible&&!wasVisible.current)void request();
  wasVisible.current=visible;
 },[visible]);

 const text=draft??String(reserve.current??'');
 const value=Number(text);
 const valid=/^\d+$/.test(text)&&value>=1&&value<=8192;
 const invalid=draft!==undefined&&!valid;
 const canSave=!busy&&valid&&value!==info?.reserveGib;
 const status=info?.status;
 const state=!status?'unknown':!status.allowed?'blocked':status.warning?'warning':'ok';
 const label={unknown:path?'磁盘余量未知':'请选择媒体目录以检查空间',blocked:'空间不足，已暂停此卷新增写入',warning:'空间预警：即将达到预留值',ok:'空间充足'}[state];
 return <div className="volume-settings" hidden={!visible}>
  <strong>磁盘安全预留</strong>
  <p>每个写入卷分别保留剩余空间，默认 5 GiB。这不是缓存上限，不会自动删除文件。</p>
  <form onSubmit={e=>{e.preventDefault();if(canSave)void request(value)}}>
   <label>预留 <input inputMode="numeric" aria-label="安全预留（GiB）" aria-invalid={invalid} placeholder="1–8192" disabled={busy} value={text} onChange={e=>{setDraft(e.target.value);setNotice('')}}/> GiB</label>
   <button disabled={!canSave}>保存预留</button>
   <button type="button" className="plain" disabled={busy} onClick={()=>void request()}>刷新空间</button>
  </form>
  {invalid&&<div role="alert">请输入 1 至 8192 之间的整数。</div>}
  <div role="status" data-state={state}>
   <b>{busy&&!info?'正在检查…':label}</b>
   {status&&<p>当前卷可用 {gib(status.free)} · 已预留 {info.reserveGib} GiB · 待写入 {gib(status.committed)} · 还能写入 {gib(Math.max(0,status.free-status.reserve-status.committed))}</p>}
   {info?.error&&<div role="alert">{info.error}</div>}
   {notice&&<div role={info?undefined:'alert'}>{notice}</div>}
  </div>
 </div>;
}
