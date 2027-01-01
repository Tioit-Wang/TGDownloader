import {serialized} from './browseCache';
import {downloadQuality} from './quality';
import {useEffect,useRef,useState} from 'react';
import {desktop, type Page, type Subscription, type SubscriptionAction} from './desktop';
const labels:Record<string,string>={incremental:'只收新增',week:'最近 7 天',month:'最近 30 天',all:'全部历史',recent:'最近 N 条',dates:'日期',messages:'消息编号'};

type Props={workspace:string;onTracked:(peers:string[])=>void;layout:string;peers:string[];proxy:string;busy:boolean;setBusy:(busy:boolean)=>void;refresh:()=>void;formats:string[];minimum:string;maximum:string};
export default function History({workspace,onTracked,layout,peers,proxy,busy,setBusy,refresh,formats,minimum,maximum}:Props){
 const [mode,setMode]=useState('recent');
 const preset=mode==='week'||mode==='month';
 const [count,setCount]=useState('100');
 const [start,setStart]=useState('');
 const [end,setEnd]=useState('');
 const [ascending,setAscending]=useState(false);
 const [confirmed,setConfirmed]=useState(false);
 const [running,setRunning]=useState(false);
 const [notice,setNotice]=useState('');
 const [page,setPage]=useState<Page>();
 const [items,setItems]=useState<Subscription[]>();
 const [confirm,setConfirm]=useState('');
 const mounted=useRef(true);
 const active=useRef(0);
 const lock=useRef(false);
 const workspaceRef=useRef(workspace);
 workspaceRef.current=workspace;
 const live=(gen:number,origin:string)=>mounted.current&&gen===active.current&&origin===workspaceRef.current;
 useEffect(()=>{
   mounted.current=true;
   return ()=>{mounted.current=false;active.current++};
 },[]);
 useEffect(()=>{
   setItems(undefined);setPage(undefined);setNotice('');setConfirm('');
 }, [workspace]);
 function settings(){
   const range=mode==='incremental'||preset?{}:mode==='recent'?{count:Number(count)}:mode==='all'?{confirmAll:confirmed}:mode==='dates'?{start:Date.parse(start)/1000,end:Date.parse(end)/1000+86399}:{start:Number(start),end:Number(end)};
   const options={layout,mode,downloadQuality:downloadQuality(),...range,ascending:mode==='incremental'||(!preset&&mode!=='recent'&&ascending),formats:[...formats].sort(),minBytes:Math.ceil(Number(minimum||0)*1048576),maxBytes:Math.floor(Number(maximum||8192)*1048576)};
   return options;
 }
async function manage(action:SubscriptionAction,s?:Subscription){
 if(busy||lock.current)return;
 lock.current=true;
 const gen=++active.current;
 const origin=workspace;
 setBusy(true);setNotice('正在更新订阅…');
 try{
  const options=action==='add'||action==='replace'?settings():undefined;
  const rows=await desktop.subscriptions({action,id:s?.id,revision:s?.revision,options,peer:peers[0],confirmed:action==='delete'&&confirm===`delete${s?.id}`});
  if(!live(gen,origin))return;
  setItems(rows);onTracked(rows.map(row=>row.peer));
  setNotice(action==='list'?'已读取本机订阅。':'订阅已更新。');
  setConfirmed(false);
 }catch(e){if(live(gen,origin))setNotice(String(e))}finally{
  lock.current=false;
  setBusy(false);
  if(live(gen,origin))setConfirm('');
 }
}
async function scan(s?:Subscription,replay=false){
 if(busy||lock.current||(!s&&!peers.length))return;
 lock.current=true;
 const gen=++active.current;
 const origin=workspace;
 setConfirm('');setBusy(true);setRunning(true);setNotice('正在核对群组…');setPage(undefined);
 try{
  const opts=settings();
  const {added,limited}=await serialized(()=>desktop.scan(proxy.trim(),s?[]:peers,s?{mode:'subscription',id:s.id,revision:s.revision}:replay?{...opts,ascending:true,replay:true}:opts,p=>{if(live(gen,origin))setPage(p)}));
  if(!live(gen,origin))return;
  setNotice(`本轮新增 ${added} 项。${limited?`${limited} 个群达到页数上限，请按原条件继续扫描。`:''}扫描只添加下载任务，实际下载状态请在下载中心查看。`);
 }catch(e){if(live(gen,origin))setNotice(String(e))}finally{
  try{
   if(s&&live(gen,origin))try{const rows=await desktop.subscriptions({action:'list'});if(live(gen,origin))setItems(rows)}catch{if(live(gen,origin))setNotice(n=>n+' 运行记录刷新失败。')}
  }finally{
   lock.current=false;
   setBusy(false);
   if(mounted.current){setRunning(false);setConfirmed(false)}
   if(live(gen,origin))refresh();
  }
 }
}
return <section className="links history-panel" style={{display:'block',marginTop:12,padding:12}}>
 <fieldset className="media-filter" disabled={busy}>
 <legend>群组历史 · 已选 {peers.length} 个</legend>
 <div><label>范围<select value={mode} onChange={e=>{setMode(e.target.value);setStart('');setEnd('');setConfirmed(false)}}>
 <option value="incremental">只收新增（手动）</option>
 <option value="week">最近 7 天</option><option value="month">最近 30 天</option>
 <option value="recent">最近 N 条消息</option><option value="messages">消息编号</option><option value="dates">日期（UTC）</option><option value="all">全部历史</option></select></label>
 {mode==='recent'?<label>每群<input type="number" min="1" value={count} onChange={e=>setCount(e.target.value)}/></label>:!preset&&mode!=='incremental'&&<label>顺序<select value={ascending?'asc':'desc'} onChange={e=>setAscending(e.target.value==='asc')}><option value="desc">新到旧</option><option value="asc">旧到新</option></select></label>}
 </div>
 {(mode==='dates'||mode==='messages')&&<div><label>从<input type={mode==='dates'?'date':'number'} value={start} onChange={e=>setStart(e.target.value)}/></label><label>到（含）<input type={mode==='dates'?'date':'number'} value={end} onChange={e=>setEnd(e.target.value)}/></label></div>}
 {mode==='messages'&&<button type="button" disabled={peers.length!==1||!formats.length||!start||!end||Number(end)<Number(start)||Number(end)-Number(start)>=32} onClick={()=>void scan(undefined,true)}>复扫编辑或删除的消息（单群，最多 32 个编号）</button>}
 {mode==='dates'&&<p>日期按 UTC 筛选，可能需要读取全部历史页。</p>}
 {mode==='all'&&<label><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>确认读取所选群的全部历史并将匹配项加入下载任务</label>}
 {preset&&<p>从首次同步时刻向前计算，续扫沿用原时间范围。按新到旧筛选，可能需要读取全部历史页。</p>}
 {mode==='incremental'?<p>首次仅记录当前位置，不下载历史。再次点击从记录处向后同步，每群最多 10 页。更换目录、筛选或模板会另设起点。</p>:<p>每群每轮最多 10 页，每页最多 32 条。相同目录和条件从上次提交的页面继续，已完成范围不重复读取。</p>}
 <button type="button" disabled={!peers.length||!formats.length||(mode==='all'&&!confirmed)} onClick={()=>void scan()}>{mode==='incremental'?'设置起点 / 同步新增':'扫描 / 继续添加下载任务'}</button>
 </fieldset>
 <fieldset className="media-filter" disabled={busy}>
 <legend>群组订阅 · 默认手动</legend>
 <p>选择一个群组，保存当前目录、媒体筛选和首次范围。保存不联网。每次点击“立即同步”时检查新增消息并继续回填。</p>
 <div><button type="button" onClick={()=>void manage('list')}>读取本机订阅</button>
 <button type="button" disabled={peers.length!==1||!formats.length||(mode==='all'&&!confirmed)} onClick={()=>void manage('add')}>订阅所选群组</button></div>
 {items?.length===0&&<p>尚未添加订阅。</p>}
 {items?.map(s=><details key={s.id}>
 <summary>群 {s.peer} · {s.paused?'已暂停':'可同步'} · {labels[s.options.mode]}</summary>
 <p>{s.root} · {s.options.layout}</p><p>{s.options.formats.join(' / ')} · {s.options.minBytes/1048576}–{s.options.maxBytes/1048576} MiB</p>
 {s.options.count&&<p>最近 {s.options.count} 条</p>}
 {s.options.start!==undefined&&<p>{s.options.mode==='dates'?[s.options.start,s.options.end!].map(t=>new Date(t*1000).toISOString().slice(0,10)).join(' 至 '):`${s.options.start} 至 ${s.options.end}`}</p>}
 <div><button type="button" disabled={s.paused} onClick={()=>void scan(s)}>立即同步</button>
 <button type="button" onClick={()=>void manage(s.paused?'resume':'pause',s)}>{s.paused?'恢复订阅':'暂停订阅'}</button>
 {(['replace','delete'] as const).map(action=>confirm===action+s.id?<div key={action}>
 <p>{action==='delete'?'删除订阅和运行记录？已加入的下载任务和文件不变。':'用当前目录和上方规则覆盖该订阅？变更条件会使用另一套进度。'}</p>
 <button type="button" disabled={action==='replace'&&(!formats.length||(mode==='all'&&!confirmed))} onClick={()=>void manage(action,s)}>确认{action==='delete'?'删除':'覆盖'}</button>
 <button type="button" onClick={()=>setConfirm('')}>取消</button></div>:<button key={action} type="button" onClick={()=>setConfirm(action+s.id)}>{action==='delete'?'删除订阅':'替换目录和规则'}</button>)}
 </div><ScheduleEditor key={s.revision} item={s} proxy={proxy} setItems={setItems} setBusy={setBusy} notice={setNotice}/><strong>最近 20 次运行</strong>
 {!s.runs.length&&<p>尚未同步</p>}
 {s.runs.map((r,i)=><p key={i}>{new Date(r.started*1000).toLocaleString()} · {r.result??'同步中'} · 新增 {r.added} 项</p>)}
 </details>)}
 </fieldset>
 {running&&<button type="button" onClick={()=>void desktop.cancelScan().then(ok=>{if(mounted.current)setNotice(ok?'正在停止，等待当前请求返回…':'当前没有活动扫描')}).catch(e=>{if(mounted.current)setNotice(String(e))})}>取消扫描</button>}
 {page&&<p>群 {page.peer} · 第 {page.pages} 页 · 已检查 {page.seen} 条 · 合计新增 {page.added} 项 · 本页跳过 {page.skipped} 条 {page.reason&&`（如：${page.reason}）`}</p>}
 <p role="status">{running&&page&&notice==='正在核对群组…'?'扫描中…':notice}</p>
 </section>
}

function ScheduleEditor({item,proxy,setItems,setBusy,notice}:{item:Subscription;proxy:string;setItems:(rows:Subscription[])=>void;setBusy:(busy:boolean)=>void;notice:(text:string)=>void}){
 const saved=item.schedule;
 const [mode,setMode]=useState(saved?.mode??'manual');
 const [minutes,setMinutes]=useState(saved?.mode==='interval'?String(saved.value):'60');
 const [time,setTime]=useState(new Date((saved?.mode==='daily'?saved.value:480)*60000).toISOString().slice(11,16));
 const [confirmed,confirm]=useState(false);
 const mounted=useRef(true);
 const saving=useRef(false);
 useEffect(()=>{
   mounted.current=true;
   return ()=>{mounted.current=false};
 },[]);
 async function save(){
  if(saving.current)return;
  saving.current=true;
  const [h,m]=time.split(':').map(Number);
  const value=mode==='interval'?Number(minutes):mode==='daily'?h*60+m:0;
  setBusy(true);
  try{const rows=await desktop.schedule(item,mode,value,proxy.trim(),confirmed);if(mounted.current){setItems(rows);notice('同步计划已更新。')}}
  catch(e){if(mounted.current)notice(String(e))}finally{saving.current=false;if(mounted.current)setBusy(false)}
 }
 return <fieldset className="media-filter"><legend>同步计划</legend>
 <p>{saved?`已保存代理 ${saved.proxy} · ${saved.due?'下次计划（本地时间） '+new Date(saved.due*1000).toLocaleString():'下次启动时执行'}`:'当前仅手动同步'}</p>
 <label>触发方式<select value={mode} onChange={e=>{setMode(e.target.value);confirm(false)}}><option value="manual">仅手动</option><option value="startup">应用启动</option><option value="interval">按间隔</option><option value="daily">每日（UTC）</option></select></label>
 {mode==='interval'&&<label>间隔分钟（1–1440）<input type="number" min="1" max="1440" value={minutes} onChange={e=>{setMinutes(e.target.value);confirm(false)}}/></label>}
 {mode==='daily'&&<label>UTC 时间<input type="time" value={time} onChange={e=>{setTime(e.target.value);confirm(false)}}/></label>}
 {mode!=='manual'&&<label><input type="checkbox" checked={confirmed} onChange={e=>confirm(e.target.checked)}/>允许应用运行时经 {proxy} 自动扫描新增并下载符合规则的内容</label>}
 <button type="button" disabled={mode!=='manual'&&!confirmed} onClick={()=>void save()}>保存同步计划</button></fieldset>
}
