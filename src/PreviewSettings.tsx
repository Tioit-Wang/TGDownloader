import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {desktop} from './desktop';
import './PreviewSettings.css';

type Props={account:string;root:string};
const kinds=['photo','cover'] as const;
type Kind=typeof kinds[number];
const labels={index:'资源索引',photo:'图片预览',cover:'视频封面',playback:'播放缓存',dedup:'查重索引'};
type Row={peer:string;category:keyof typeof labels;bytes:number;shared:number;count:number};
export type Usage={directory:string;total:number;common:number;managed:number;playback:number;index_payload:number;index_shared:number;warning:boolean;blocked:boolean;rows:Row[]};
export type Scope={peer:string|null;categories:Kind[]};
export type Plan={token:string;count:number;bytes:number;busy:number};
const peerName=(peer:string)=>peer==='unassigned'?'未归属':peer==='local'?'本地资源':peer||'全部群组';
function size(bytes:number){
 const units=['B','KiB','MiB','GiB','TiB','PiB'];
 let unit=0;
 while(bytes>=1024&&unit<units.length-1){bytes/=1024;unit++}
 return `${Number(bytes.toFixed(2))} ${units[unit]}`;
}
const managed=(row:Row):row is Row&{category:Kind}=>row.category==='photo'||row.category==='cover';
const sum=(rows:Row[])=>rows.reduce((total,row)=>total+row.bytes,0);

export default function PreviewSettings({account,root}:Props){
 if(!account||!root)return <p>登录并选择媒体目录后可管理预览缓存。</p>;
 return <Editor key={JSON.stringify([account,root])} account={account} root={root}/>;
}

function Editor({account,root}:Props){
 const [usage,setUsage]=useState<Usage>();
 const [peer,setPeer]=useState('');
 const [categories,setCategories]=useState<Kind[]>([]);
 const [plan,setPlan]=useState<Plan>();
 const [target,setTarget]=useState('');
 const [busy,setBusy]=useState('');
 const [error,setError]=useState('');
 const [notice,setNotice]=useState('');
 const live=useRef(false),pending=useRef(false);
 const ctx={account,root};
 const scope:Scope={peer:peer||null,categories};
 const rows=usage?.rows??[];
 const peers=[...new Set(rows.map(row=>row.peer))];
 const filtered=rows.filter(row=>(!peer||row.peer===peer)&&
  (!categories.length||(managed(row)&&categories.includes(row.category))));
 const directory=target.trim();
 const canPreview=!!categories.length&&filtered.some(row=>row.count>0);
 const canMigrate=!!directory&&directory!==usage?.directory&&directory!==root;

 function reset(){setPlan(undefined);setNotice('');setError('')}
 async function run(action:'refresh'|'preview'|'confirm'|'migrate'){
  if(pending.current||!live.current)return;
  if(action==='confirm'&&(!plan?.token||!plan.count))return;
  if(action==='preview'&&!canPreview||action==='migrate'&&!canMigrate)return;
  pending.current=true;
  reset();
  setBusy({refresh:'正在读取占用…',preview:'正在计算清理范围…',confirm:'正在清理…',migrate:'正在复制并校验缓存…'}[action]);
  try{
   if(action==='preview'){
    const result=await desktop.previewCleanup(ctx,scope);
    if(live.current)setPlan(result);
    return;
   }
   if(action==='confirm'){
    const result=await desktop.previewCleanup(ctx,scope,plan!.token);
    if(live.current)setNotice(`已清理 ${result.count} 个引用，释放 ${size(result.bytes)}，跳过 ${result.busy} 个忙碌引用。`);
   }
   if(action==='migrate'){
    await desktop.previewMigrate(ctx,directory);
    if(live.current){setTarget('');setNotice('迁移完成，已切换缓存目录。原副本已保留。')}
   }
  }catch(e){
   if(live.current)setError(`${{preview:'清理预览失败',confirm:'清理未完成，请重新预览',migrate:'迁移失败，仍使用原目录',refresh:''}[action]}：${String(e)}`);
  }finally{
   // A failed cleanup can still have removed references. Read back after either mutation.
   if(live.current&&action!=='preview'){
    try{
     const result=await desktop.previewUsage(ctx);
     if(live.current){
      setUsage(result);
      if(peer&&!result.rows.some(row=>row.peer===peer)){setPeer('');setCategories([])}
     }
    }catch(e){
     if(live.current){setUsage(undefined);setError(prev=>`${prev} 读取缓存占用失败：${String(e)}`.trim())}
    }
   }
   pending.current=false;
   if(live.current)setBusy('');
  }
 }
 useLayoutEffect(()=>{live.current=true;return ()=>{live.current=false}},[]);
 useEffect(()=>{
  const timer=setTimeout(()=>void run('refresh'),0);
  return ()=>clearTimeout(timer);
 },[]);

 return <div className="preview-settings" aria-busy={!!busy}>
  <div className="ps-line"><strong>预览缓存</strong>
   <button className="plain" type="button" disabled={!!busy} onClick={()=>void run('refresh')}>刷新占用</button>
  </div>
  <p>图片、封面和视频播放的磁盘缓存默认不限容量、不过期。播放与下载共享最多 2 GiB 内存缓存，按需占用。每个卷单独预留安全空间，默认 5 GiB，不是缓存配额。</p>
  {usage&&<>
   <div className="ps-path">可迁移的预览目录：{usage.directory}</div>
   {(usage.blocked||usage.warning)&&<div role="alert" className="ps-space" data-blocked={usage.blocked}>
    {usage.blocked?'缓存卷已触及安全预留，已暂停该卷新增写入。':'缓存卷可用空间接近安全预留。'}可迁移到其他卷，或手动清理缓存。
   </div>}
   <div className="ps-line ps-totals">
    <span title={`${usage.total} B`}>缓存文件总占用 <b>{size(usage.total)}</b></span>
    <span title={`${usage.managed} B`}>预览目录 <b>{size(usage.managed)}</b></span>
    <span title={`${usage.playback} B`}>引擎播放缓存 <b>{size(usage.playback)}</b></span>
   </div>
   <p>按文件长度统计。预览目录含公共文件 {size(usage.common)}，共享文件只算一次。播放分片由引擎复用，无法确认群组的槽位列为“未归属”。本地播放直接读取下载文件，不另存副本。</p>
   <p>SQLite 索引文本 {size(usage.index_payload)}（含共享 {size(usage.index_shared)}），不计入缓存文件。按资源和查重记录的文本字节统计，不含数值、数据库页开销或日志。</p>
   <div className="ps-line">
    <select aria-label="筛选群组" value={peer} disabled={!!busy} onChange={e=>{reset();setPeer(e.target.value)}}>
     <option value="">全部群组</option>
     {peers.map(p=><option key={p} value={p}>{peerName(p)}</option>)}
    </select>
    {kinds.map(kind=><label key={kind}><input type="checkbox" checked={categories.includes(kind)} disabled={!!busy}
     onChange={e=>{reset();setCategories(e.target.checked?[...categories,kind]:categories.filter(c=>c!==kind))}}/>{labels[kind]}</label>)}
   </div>
   <div className="ps-table">
    <table aria-label="按群组和类别统计占用">
     <thead><tr><th>群组</th><th>类别</th><th>数量</th><th>独占字节</th><th>共享引用</th></tr></thead>
     <tbody>{filtered.map(row=><tr key={JSON.stringify([row.peer,row.category])}>
      <td>{peerName(row.peer)}</td><td>{labels[row.category]}{!managed(row)&&'（只读）'}</td><td>{row.count}</td>
      <td title={`${row.bytes} B`}>{size(row.bytes)}</td><td title={`${row.shared} B`}>{size(row.shared)}</td>
     </tr>)}</tbody>
    </table>
    {!filtered.length&&<p>暂无匹配的缓存或索引。</p>}
   </div>
   <p>当前预览独占小计 {size(sum(filtered.filter(managed)))}。仅图片预览和视频封面可勾选清理，使用中的文件会跳过。播放缓存、资源索引、查重索引和下载文件均不清理、不迁移。</p>
   {!plan?<button type="button" className="soft" disabled={!!busy||!canPreview} onClick={()=>void run('preview')}>预览清理</button>:
    <div className="ps-plan" role="status">
     <strong>{peerName(peer)} · {categories.map(c=>labels[c]).join('、')}</strong>
     <p>将清理 {plan.count} 个引用，预计释放 {size(plan.bytes)}，跳过 {plan.busy} 个忙碌引用。其他群组仍在使用的文件会保留。</p>
     <div className="ps-line">
      <button className="plain" type="button" onClick={reset}>取消</button>
      <button className="danger-link" type="button" disabled={!plan.count||!plan.token} onClick={()=>void run('confirm')}>确认清理</button>
     </div>
    </div>}
   <div className="ps-migrate">
    <strong>迁移图片预览和视频封面</strong>
    <p>迁移整个预览目录（{size(usage.managed)}），不受上方筛选影响。输入已有父目录的完整路径。将在其中新建独立子目录，校验成功后切换，保留原副本。下载目录不变。</p>
    <div className="ps-line">
     <input aria-label="迁移目标父目录" autoComplete="off" spellCheck={false} placeholder="粘贴目标父目录路径" value={target} disabled={!!busy}
      onChange={e=>{reset();setTarget(e.target.value)}}/>
     <button type="button" className="soft" disabled={!!busy||!canMigrate} onClick={()=>void run('migrate')}>迁移缓存</button>
    </div>
    {directory&&!canMigrate&&<p>请选择不同于当前缓存目录和下载目录的位置。</p>}
   </div>
  </>}
  {(busy||notice)&&<div className="ps-feedback" role="status">{busy||notice}</div>}
  {error&&<div className="ps-feedback" role="alert">{error}</div>}
 </div>;
}
