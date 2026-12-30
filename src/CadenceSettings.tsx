import {useEffect,useState} from 'react';
import {cadenceSettings,type TrayPolicy} from './cadenceBridge';

const options=[
 ['index','闲时同步','继续检查普通跟踪群和补齐历史索引。'],
 ['cover','封面预加载','闲时为已跟踪的资源准备预览图。'],
 ['subscription','订阅下载','仅接收已授权且规则匹配的新任务，不启动手动等待项。'],
] as const;

export default function CadenceSettings(){
 const [value,setValue]=useState<TrayPolicy>();
 const [busy,setBusy]=useState(true);
 const [error,setError]=useState('');
 const [retry,setRetry]=useState(0);
 useEffect(()=>{
  let live=true;
  setBusy(true);setError('');
  void cadenceSettings(null).then(saved=>{if(live)setValue(saved)},()=>{
   if(live)setError('无法读取托盘设置。');
  }).finally(()=>{if(live)setBusy(false)});
  return ()=>{live=false};
 },[retry]);
 async function change(key:keyof TrayPolicy){
  if(!value||busy)return;
  setBusy(true);setError('');
  try{setValue(await cadenceSettings({...value,[key]:!value[key]}))}
  catch{setError('设置未保存，请重试。')}
  finally{setBusy(false)}
 }
 return <section aria-labelledby="tray-heading" aria-busy={busy}>
  <h2 id="tray-heading">最小化或隐藏到托盘时</h2>
  <p>关闭订阅下载不会停止新增检查。完全退出后停止所有后台工作。</p>
  {!value&&busy&&<p role="status">正在读取设置…</p>}
  {value&&options.map(([key,label,description])=><label key={key} style={{display:'flex',gap:10,alignItems:'center',marginBlock:12}}>
   <input type="checkbox" role="switch" aria-label={label} checked={value[key]} disabled={busy} onChange={()=>void change(key)}/>
   <span>{label}<small style={{display:'block'}}>{description}</small></span>
  </label>)}
  {error&&<p role="alert">{error}{!value&&<button type="button" className="plain" onClick={()=>setRetry(n=>n+1)}>重试</button>}</p>}
 </section>;
}
