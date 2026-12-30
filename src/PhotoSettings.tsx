import {useState} from 'react';
import {maxFullKiB,savePhotoPolicy,usePhotoPolicy,validCap} from './photoPolicy';
import './PhotoSettings.css';

export default function PhotoSettings(){
 const policy=usePhotoPolicy()!;
 const [error,setError]=useState('');
 function save(next:typeof policy){
  const ok=savePhotoPolicy(next);
  setError(ok?'':'无法保存照片设置，请检查本地存储。');return ok;
 }
 return <section className="photo-settings" aria-label="照片预览">
  <div><strong>照片预览</strong>
   <div role="group" aria-label="照片清晰度">
    {([['economy','节省流量'],['balanced','均衡'],['hd','高清']] as const).map(([mode,label])=>
     <button key={mode} type="button" aria-pressed={policy.mode===mode} onClick={()=>save({...policy,mode})}>{label}</button>)}
   </div>
  </div>
  <label>自动加载整图上限
   <input key={policy.fullKiB} type="number" min={0} max={maxFullKiB} step={1} defaultValue={policy.fullKiB}
    onKeyDown={e=>{if(e.key==='Enter'){e.preventDefault();e.currentTarget.blur()}}}
    onBlur={e=>{
     const fullKiB=e.currentTarget.valueAsNumber;
     if(!validCap(fullKiB)){setError(`请输入 0–${maxFullKiB} 的整数，已保留原值。`)}
     else if(save({...policy,fullKiB}))return;
     e.currentTarget.value=String(policy.fullKiB);
    }}/> KiB
  </label>
  <p>优先使用清晰缩略图。仅普通照片可在上限内加载整图，设为 0 可关闭。默认 96 KiB，文件图片只取缩略图。</p>
  {error&&<p role="alert">{error}</p>}
 </section>;
}
