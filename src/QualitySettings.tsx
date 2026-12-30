import {useState} from 'react';
import {downloadQuality,preferences,qualityCaps,savePreferences,type Preferences} from './quality';
import {desktop} from './desktop';

// Serialize rapid changes, reading the latest saved preference at send time.
let sync=Promise.resolve();

export default function QualitySettings({onDownloadChange}:{onDownloadChange?:()=>void}){
 const [p,set]=useState(preferences);
 const [error,fail]=useState(false);
 const [syncError,setSyncError]=useState(false);
 function update(change:Partial<Preferences>){
  const next={...p,...change};
  try{savePreferences(next)}catch{fail(true);return}
  set(next);fail(false);
  if(next.download!==p.download){
   onDownloadChange?.();
   if(desktop.available())sync=sync.then(async()=>{
    try{await desktop.bot('quality','',undefined,downloadQuality());setSyncError(false)}
    catch{setSyncError(true)}
   });
  }
 }
 return <section><h2>视频画质与预览</h2>
 <div className="preview-tools">{(['play','hover','download'] as const).map((field,i)=><label key={field}>{['播放','悬停预览','下载'][i]}
  <select value={p[field]} onChange={e=>update({[field]:Number(e.target.value)||e.target.value})}>
   {field==='play'&&<option value="auto">自动</option>}
   <option value="primary">主文件</option><option value="best">最高画质</option>
   {qualityCaps.map(n=><option key={n} value={n}>{n}P</option>)}
   <option value="smallest">最小文件</option>
  </select></label>)}</div>
 <p>自动播放优先使用本地版本；在线播放参考最近一分钟的传输速度和视频大小，在打开时选择画质。网络较慢时可手选更低画质。</p>
 <p>没有目标画质时逐级降低，只有更高版本时选择最低可用档。同档优先较大文件；最小文件同大小时优先较高画质。Bot 链接和 /range 跟随下载设置，订阅沿用各自规则。播放器手选只影响本次运行中的播放与播放器内下载。</p>
 {syncError&&<p role="alert">偏好已保存，Bot 同步失败，请重启 Bot 以应用新画质。</p>}
 <div className="preview-tools"><label><input type="checkbox" checked={p.enabled} onChange={e=>update({enabled:e.target.checked})}/>悬停静音预览</label>
 <label>延迟 {p.delay} ms <input type="range" min="100" max="10000" step="100" disabled={!p.enabled} value={p.delay} onChange={e=>update({delay:Number(e.target.value)})}/></label></div>
 {error&&<p role="alert">偏好保存失败，请检查本地存储空间。</p>}</section>
}
