import ReviewPanel from './ReviewPanel';
import {listen} from '@tauri-apps/api/event';
import {trace} from './mediaTrace';
import {invoke} from '@tauri-apps/api/core';
import type {Category} from './Groups';
import type {View} from './Navigation';
import {useBlockedMedia} from './BlockedMedia';
import GroupFeed from './GroupFeed';
import type {SearchRow} from './ResourceSearch';
import MessageSearch from './MessageSearch';
import {serialized} from './browseCache';
import {byteLimit,loadTransfer,transferKey,validLimit} from './transfer';
import CandidateGrid from './CandidateGrid';
import Overview from './Overview';
import {useEffect, useMemo, useRef, useState} from 'react';
import {desktop, type Job, type Preview, type MutateAction, type Update} from './desktop';
import './Queue.css';
import Quota from './Quota';
import QueueCards from './QueueCards';
import MediaHost from './MediaHost';
import QualitySettings from './QualitySettings';
import {downloadQuality,forDownload} from './quality';
import type {Row,EnqueueResult} from './desktop';
import {ACTION_DONE, allowsQueueAction, formatBytes, stateSummary} from './queue';

const formatsAll = ['jpg','png','webp','mp4','webm','mkv'];

/** 真实 Tauri 运行时才有 metadata.currentWindow/currentWebview；宿主夹具只替换 invoke。 */
function nativeDesktopRuntime() {
  if (typeof window === 'undefined' || !desktop.available()) return false;
  const internals = (window as unknown as {__TAURI_INTERNALS__?: {invoke?: unknown; metadata?: {currentWindow?: unknown; currentWebview?: unknown}}}).__TAURI_INTERNALS__;
  return typeof internals?.invoke === 'function' && Boolean(internals.metadata?.currentWindow || internals.metadata?.currentWebview);
}

type Props = {peers:string[]; visit?:string; verificationScope?:string; localOnly?:boolean; enabled: boolean; proxy: string; busy: boolean; setBusy: (value: boolean) => void; onRunning?:(value:boolean)=>void};


import CrossCheckHost from './CrossCheckHost';
type WorkspaceProps=Props & {tracked?:import('./desktop').Tracked[];generation?:number;queueJump?:{review:boolean};user:string;directory:string;view:View;category:Category;settings:(c:Category)=>void;searchRevision?:string;trackedCount?:number;locate?:(row:SearchRow)=>void;target?:SearchRow};
export default function LinkPreview({tracked,user,directory,generation,queueJump,peers,visit,verificationScope,localOnly,enabled,proxy,busy,setBusy,onRunning,view,category,settings,children,trackedCount,searchRevision,locate,target}:React.PropsWithChildren<WorkspaceProps>) {
  const [queueTab,setQueueTab]=useState<'下载任务'|'消息链接'|'待确认'>('下载任务');
  useEffect(()=>{setQueueTab('下载任务')},[directory,user,generation,view]);
  useEffect(()=>{if(queueJump)setQueueTab(queueJump.review?'待确认':'下载任务')},[queueJump]);
  const [reading,setReading]=useState(false);
  const workspace=JSON.stringify([user,directory]);
  useEffect(()=>{invalidate()},[proxy,directory,user,enabled,generation]);
  const [text, setText] = useState('');
  const [formats,setFormats] = useState(formatsAll);
  const [minimum,setMinimum] = useState('');
  const [layout,setLayout]=useState('{group}/{file}');
  const [maximum,setMaximum] = useState('');
  function invalidate() {
    previewGen.current++;
    setResult(undefined);
    setError('');
  }
  const downloadPreferenceChanged = () => {
    previewGen.current++;
    setResult(undefined);
    setError('下载画质已变更，请重新预览以确认版本与大小。');
  };
  const [result, setResult] = useState<Preview>();
  const [error, setError] = useState('');
  const [progress, setProgress] = useState<Map<number, Update>>(() => new Map<number, Update>());
  const lastSample=useRef(new Map<number,number>());
  const [receipts, setReceipts] = useState<Update[]>([]);
  const [jobs, setJobs] = useState<Job[]>();
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [selected, setSelected] = useState<Set<number>>(() => new Set<number>());
  const [acting, setActing] = useState<MutateAction | null>(null);
  const [queueError, setQueueError] = useState('');
  const [queueNotice, setQueueNotice] = useState('');
  const [transfer,setTransfer]=useState(loadTransfer);
  const {files,connections,unlimited}=transfer;
  const [rate,setRate]=useState(transfer.rate);
  const bps=byteLimit(unlimited,rate);
  const validRate=Number.isSafeInteger(bps);
  // 只有真实桌面运行时才同步本机传输策略；适配器/浏览器夹具不发送任何额外 IPC。
  useEffect(()=>{
    if(!validRate || !nativeDesktopRuntime()) return;
    void invoke('transfer_policy',{files,connections,bps}).catch(()=>{});
  },[files,connections,bps,validRate]);
  function saveTransfer(change:Partial<typeof transfer>) {
    const next={...transfer,...change};
    setTransfer(next);
    try { localStorage.setItem(transferKey,JSON.stringify(next)); } catch { /* Keep session settings. */ }
  }
  const [updatedAt, setUpdatedAt] = useState(0);

  const mounted = useRef(true);
  const enabledRef = useRef(enabled);
  const seqRef = useRef(0);
  const previewGen = useRef(0);
  const previewRun = useRef(0);
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const previewInput = JSON.stringify([enabled, workspace, generation, proxy.trim(), text, formats, minimum, maximum, layout]);
  const previewInputRef = useRef(previewInput);
  previewInputRef.current = previewInput;
  const posters = useRef(new Map<number,string>());
  const listBusyRef = useRef(false);
  const listAgainRef = useRef(false);
  const mutatingRef = useRef(false);
  const progressFrame = useRef<number | null>(null);
  const pendingProgress = useRef<Map<number, Update>>(new Map<number, Update>());
  const finishedRef = useRef<Set<number>>(new Set());

  const jobList = jobs ?? [];
  const activeCount = jobList.filter(job => job.state === 'downloading').length;
  const parentLocked = busy;
  useEffect(()=>{onRunning?.(activeCount>0)},[activeCount,onRunning]);

  const summary = useMemo(() => stateSummary(jobs ?? []), [jobs]);
  // Match the read-only Web meter: a silent or finished transfer has no live rate.
  useEffect(()=>{
    if(!enabled)return;
    const timer=window.setInterval(()=>{
      const cutoff=performance.now()-4000;
      setProgress(previous=>{
        let next=previous;
        for(const [id,p] of previous){
          if(!p.bps||(lastSample.current.get(id)??0)>cutoff)continue;
          if(next===previous)next=new Map(previous);
          next.set(id,{...p,bps:undefined,eta:undefined});
        }
        return next;
      });
    },500);
    return ()=>window.clearInterval(timer);
  },[enabled]);
  const progressList = useMemo(() => {
    const live=new Set(jobs?.filter(j=>['waiting','downloading','cooldown'].includes(j.state)).map(j=>j.id));
    return [...progress.values()].filter(p=>live.has(p.at));
  }, [progress,jobs]);

  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      seqRef.current++;
      previewGen.current++;
      if (progressFrame.current !== null) {
        cancelAnimationFrame(progressFrame.current);
        progressFrame.current = null;
      }
      pendingProgress.current.clear();
    };
  }, []);

  useEffect(() => {
    setReceipts([]);
    setProgress(new Map());
    seqRef.current++;
    listAgainRef.current = false;
    setJobs(undefined);
    setSelected(new Set<number>());
    setListError('');
    setListLoading(false);
    setUpdatedAt(0);
    setQueueError('');
    setQueueNotice('');
    finishedRef.current.clear();
    pendingProgress.current.clear();
    lastSample.current.clear();
    posters.current.clear();
    if(enabled)void loadQueue();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled,directory,user,generation]);
  useEffect(()=>{
    if(!enabled||(view!=='queue'&&!activeCount))return;
    const refresh=()=>{if(!document.hidden&&!mutatingRef.current&&!listBusyRef.current)void loadQueue()};
    refresh();
    const timer=setInterval(refresh,2000);
    document.addEventListener('visibilitychange',refresh);
    return ()=>{clearInterval(timer);document.removeEventListener('visibilitychange',refresh)};
  },[enabled,view,directory,user,generation,activeCount]);


  async function loadQueue() {
    if (!enabledRef.current) return;
    if (listBusyRef.current || mutatingRef.current) {
      listAgainRef.current = true;
      return;
    }
    listBusyRef.current = true;
    const seq = ++seqRef.current;
    if (mounted.current) {
      setListLoading(true);
      setListError('');
    }
    try {
      const {rows} = await desktop.queue('list', [], [...posters.current.keys()]);
      if (!mounted.current || seq !== seqRef.current) return;
      applyRows(rows);
    } catch (e) {
      if (mounted.current && seq === seqRef.current) setListError(String(e));
    } finally {
      listBusyRef.current = false;
      if (mounted.current) {
        setListLoading(false);
        if (listAgainRef.current && !mutatingRef.current) {
          listAgainRef.current = false;
          void loadQueue();
        }
      }
    }
  }

  function applyRows(rows: Job[]) {
    rows=rows.filter(row=>!['cancelled','removed'].includes(row.state));
    const nextPosters = new Map<number,string>();
    rows = rows.map(row=>{
      const poster = row.poster ?? posters.current.get(row.id);
      if(!poster)return row;
      nextPosters.set(row.id,poster);
      return row.poster ? row : {...row,poster};
    });
    posters.current = nextPosters;
    const active = new Set(rows.filter(row=>row.state==='downloading').map(row=>row.id));
    for(const row of rows)if(row.state==='waiting'||row.state==='downloading')finishedRef.current.delete(row.id);
    setProgress(old=>{
      if(![...old.keys()].some(id=>!active.has(id)))return old;
      return new Map([...old].filter(([id])=>active.has(id)));
    });
    setJobs(rows);
    setUpdatedAt(Date.now());
    setSelected(prev => {
      if (prev.size === 0) return prev;
      const ids = new Set(rows.map(row => row.id));
      let removed = false;
      const next = new Set<number>();
      prev.forEach(id => {
        if (ids.has(id)) next.add(id);
        else removed = true;
      });
      return removed ? next : prev;
    });
  }

  async function mutate(action: MutateAction, explicit?:number[]) {
    if (!enabled || mutatingRef.current) return;
    if (busy) return;
    const targets=explicit?new Set(explicit):selected;
    const ids = jobList.filter(job => targets.has(job.id) && allowsQueueAction(action, job)).map(job => job.id);
    if (ids.length === 0) return;
    mutatingRef.current = true;
    setActing(action);
    setQueueError('');
    setQueueNotice('');
    const seq = ++seqRef.current;
    try {
      const {rows, changed} = await desktop.queue(action, ids);
      if (!mounted.current || seq !== seqRef.current) return;
      applyRows(rows);
      if(action==='cancel'){
        const live=new Set(rows.filter(r=>!['cancelled','removed'].includes(r.state)).map(r=>r.id));
        const gone=ids.filter(id=>!live.has(id));
        for(const id of gone){finishedRef.current.add(id);pendingProgress.current.delete(id)}
        setProgress(prev=>{const next=new Map(prev);for(const id of gone)next.delete(id);return next});
      }
      setSelected(new Set<number>());
      setQueueNotice(`${ACTION_DONE[action]} ${changed} 项${changed < ids.length ? `，另有 ${ids.length - changed} 项状态已变化` : ''}。`);
    } catch (e) {
      if (mounted.current && seq === seqRef.current) setQueueError(String(e));
    } finally {
      mutatingRef.current = false;
      if (mounted.current) {
        setActing(null);
        if (listAgainRef.current) {
          listAgainRef.current = false;
          void loadQueue();
        }
      }
    }
  }

  function flushProgress() {
    progressFrame.current = null;
    if (!mounted.current) {
      pendingProgress.current.clear();
      return;
    }
    const batch = pendingProgress.current;
    pendingProgress.current = new Map<number, Update>();
    if (batch.size === 0) return;
    setProgress(prev => {
      const next = new Map(prev);
      let changed = false;
      batch.forEach((value, id) => {
        if (finishedRef.current.has(id)) return;
        next.set(id, value);
        changed = true;
      });
      return changed ? next : prev;
    });
  }

  useEffect(()=>{
    if(!enabled||!desktop.available())return;
    let live=true;
    const subscription=listen<Update & {account:string;root:string;generation:number;done:boolean}>('automatic-progress',({payload:p})=>{
      if(!live||!generation||p.account!==user||p.root!==directory||p.generation!==generation||workspace!==workspaceRef.current)return;
      if(!p.done){
        if(!lastSample.current.has(p.at))void loadQueue();
        handleUpdate(p);
        return;
      }
      if(p.sha256)handleUpdate(p);
      lastSample.current.delete(p.at);
      pendingProgress.current.delete(p.at);
      setProgress(old=>{const next=new Map(old);next.delete(p.at);return next});
      void loadQueue();
    }).catch(()=>undefined);
    return ()=>{live=false;void subscription.then(stop=>stop?.())};
  },[user,directory,generation,enabled]);
  function handleUpdate(p: Update) {
    trace(p.sha256?'receipt':'progress',0,p.bytes??0,p.bps??0);
    if (!mounted.current||finishedRef.current.has(p.at)) return;
    if(p.disk){
      setQueueNotice(p.disk==='warning'?'目标卷可用空间已接近安全预留。':'目标卷空间不足，已暂停受影响的写入并保留断点。');
      return;
    }
    if (p.sha256) {
      finishedRef.current.add(p.at);
      pendingProgress.current.delete(p.at);
      setProgress(prev => {
        if (!prev.has(p.at)) return prev;
        const next = new Map(prev);
        next.delete(p.at);
        return next;
      });
      setReceipts(list => {
        const index = list.findIndex(item => item.at === p.at);
        if (index >= 0) {
          const next = [...list];
          next[index] = p;
          return next;
        }
        return [p, ...list];
      });
      return;
    }
    lastSample.current.set(p.at,performance.now());
    pendingProgress.current.set(p.at,p.bytes===p.total||p.seconds?{...p,bps:undefined,eta:undefined}:p);
    if (progressFrame.current === null) {
      if (typeof requestAnimationFrame === 'function') progressFrame.current = requestAnimationFrame(flushProgress);
      else flushProgress();
    }
  }


  async function preview() {
    if (!enabled || busy) return;
    const gen = ++previewGen.current;
    const run = ++previewRun.current;
    const origin = workspace;
    const input = previewInput;
    const quality = downloadQuality();
    const stale = () =>
      !mounted.current ||
      run !== previewRun.current ||
      gen !== previewGen.current ||
      origin !== workspaceRef.current ||
      input !== previewInputRef.current ||
      quality !== downloadQuality();
    setReading(true);
    setQueueNotice('');
    setError('');
    setResult(undefined);
    setBusy(true);
    try {
      const minBytes = Math.ceil(Number(minimum || '0') * 1048576);
      const maxBytes = Math.floor(Number(maximum || '8192') * 1048576);
      if (!formats.length || !Number.isSafeInteger(minBytes) || !Number.isSafeInteger(maxBytes) || minBytes < 0 || maxBytes <= 0 || minBytes > maxBytes || maxBytes > 8589934592) throw new Error('请选择格式并检查大小范围，最大 8192 MiB');
      const next = await serialized(() => {
        if (stale()) return Promise.resolve(undefined);
        return desktop.preview({text,proxy:proxy.trim(),formats,minBytes,maxBytes,layout});
      });
      if (!next || stale()) return;
      setResult(next);
    } catch (e) {
      if (!stale()) setError(String(e));
    } finally {
      if (run === previewRun.current) {
        setBusy(false);
        if (mounted.current) setReading(false);
      }
    }
  }

  async function enqueue(submit:()=>Promise<number>, source:'media'|'links'):Promise<EnqueueResult> {
    const origin=workspace;
    if (busy || acting || mutatingRef.current) {
      return {status:'busy',count:0,message:'正在处理其他请求，请稍后重试'};
    }
    setBusy(true);
    setError('');
    if(source==='links'){
      setQueueNotice('');
      setResult(current => current ? {...current, ticket: undefined} : current);
    }
    try {
      const count = await serialized(async()=>{
        if (!mounted.current || origin !== workspaceRef.current) throw Error('工作区已变更，未提交');
        return submit();
      });
      if (mounted.current && origin === workspaceRef.current) {
        // The native dispatcher wakes on submission. A background download
        // must never take over navigation, even if the reply arrives late.
        if(source==='links'){
          setQueueTab('下载任务');
          setQueueNotice(count > 0
            ? `已创建 ${count} 个下载任务。`
            : '未新增任务：资源正在下载、已暂停或已完成。');
        }
        void loadQueue();
      }
      return count > 0
        ? {status:'added',count,message:`已创建 ${count} 个下载任务`}
        : {status:'duplicate',count:0,message:'已有下载任务或已完成'};
    } catch (e) {
      if (mounted.current && origin === workspaceRef.current) setError(current => current || String(e));
      return {status:'failed',count:0,message:`下载失败：${String(e)}`};
    } finally {
      setBusy(false);
    }
  }

  async function enqueuePreview(ticket: string | undefined, indices: number[]) {
    if (!ticket) {
      setError('预览已失效，请重新预览。');
      return;
    }
    const gen = previewGen.current;
    const origin = workspace;
    await enqueue(async () => {
      if (!mounted.current || gen !== previewGen.current || origin !== workspaceRef.current) {
        throw Error('预览已失效，请重新预览。');
      }
      return desktop.enqueue(ticket, proxy.trim(), indices);
    }, 'links');
  }

  async function removeCompleted(id: number, file: boolean) {
    if (busy || mutatingRef.current) return;
    mutatingRef.current = true;
    const seq = ++seqRef.current;
    setBusy(true); setQueueError(''); setQueueNotice('');
    try {
      const changed = await desktop.remove(id, file, proxy.trim());
      if (!mounted.current || seq !== seqRef.current || !changed) return;
      applyRows(jobList.filter(job => job.id !== id));
      setReceipts(list => list.filter(r => r.at !== id));
      setQueueNotice(file ? '本地文件和下载记录已删除。' : '记录已删除，磁盘文件未改动。');
    } catch (e) {
      if (mounted.current && seq === seqRef.current) setQueueError(String(e));
    } finally {
      mutatingRef.current = false;
      setBusy(false);
      if (mounted.current) {
        listAgainRef.current = false;
        void loadQueue();
      }
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const args={group:peers[0],root:directory,formats,minBytes:Math.ceil(Number(minimum||0)*1048576),maxBytes:Math.floor(Number(maximum||8192)*1048576),layout};
  const scope=JSON.stringify(['browse-v2',user,directory,args.group]);
  function addMedia(rows:Row[],version?:string){
    return enqueue(async()=>{
      const groups=new Map<string,Row[]>();
      for(const row of rows){
        if(row.downloadBlocked)throw Error(row.downloadBlocked);
        if(row.catalog&&['unknown','deleted','denied'].includes(row.catalog.remote))throw Error('请先重新核验远端，再提交下载');
        if(!row.peer)throw Error('来源已失效，请刷新');
        const list=groups.get(row.peer)??[];
        list.push(forDownload(row,version));groups.set(row.peer,list);
      }
      let added=0;
      for(const [group,batch] of groups){
        added+=await desktop.enqueueGroup({...args,group,proxy:proxy.trim()},batch);
      }
      return added;
    },'media');
  }
  const blocks=useBlockedMedia(user);
  const pager=!localOnly&&enabled&&view==='groups'&&peers.length===1&&peers[0]?{
    group:peers[0],root:directory,
    fetch:(before:number)=>serialized(async()=>{
      const page=await desktop.preview({...args,proxy:proxy.trim(),text:'',before},visit);
      return {...page,rows:page.rows.filter(blocks.allows)};
    }),
  }:undefined;
  const speed=progressList.reduce((sum,p)=>sum+(p.seconds?0:p.bps??0),0);
  useEffect(()=>{if(activeCount)trace('queue-ui',0,speed,progressList.length)},[activeCount,speed,progressList]);
  return <MediaHost key={workspace} jobs={jobList} scope={workspace} view={view} proxy={proxy.trim()} download={addMedia} pager={pager}>
   <CrossCheckHost account={user} root={directory} tracked={tracked} locate={locate} active={enabled&&(view==='groups'||view==='search')}>
   {children}
   {error&&view!=='groups'&&<p role="alert">{error}</p>}
   {enabled&&locate&&<MessageSearch account={user} root={directory} currentPeer={peers[0]} trackedCount={trackedCount}
     revision={searchRevision??verificationScope} active={view==='search'}
     query={q=>desktop.search(user,directory,q)} preferences={(peer,s)=>desktop.preferences(user,directory,peer,s)}
     onLocate={locate}/>}
   {view!=='search'&&<section hidden={view!=='groups'} className="work-content links">
    {(peers.length!==1||!enabled)&&<div className="work-tools"><strong>群组媒体</strong><button className="soft" onClick={()=>settings('下载规则')}>筛选规则 · {formats.length} 种</button></div>}
    {peers.length!==1?<div className="work-empty"><h2>选择一个群组</h2><p>从左侧打开已跟踪的群组。下载历史内容时，请在资源页勾选。</p></div>:
     enabled&&<GroupFeed key={JSON.stringify([scope,proxy,localOnly,visit,verificationScope,target?.message_id,target?.catalog?.item])} rules={<button className="soft" onClick={()=>settings('下载规则')}>筛选规则 · {formats.length} 种</button>} visit={visit} verificationScope={verificationScope} localOnly={localOnly} target={target} account={user} scope={scope} args={{...args,proxy:proxy.trim()}} active={view==='groups'} busy={parentLocked||acting!==null} enqueue={addMedia}/>}
    {error&&<p role="alert">{error}</p>}
   </section>}
   <div className="links settings-stack" hidden={view!=='settings'||category!=='下载规则'}>
    <QualitySettings onDownloadChange={downloadPreferenceChanged}/>
    <section><h2>媒体格式与保存模板</h2><p>以下规则用于下载和链接预览，不限制群组浏览。</p>
      <fieldset className="media-filter" disabled={busy} onChange={invalidate}>
        <legend>媒体筛选 · 含以文档发送的图片和视频</legend>
        <div>{formatsAll.map(f => <label key={f}><input type="checkbox" checked={formats.includes(f)} onChange={e => setFormats(e.target.checked ? [...formats,f] : formats.filter(x=>x!==f))}/>{f.toUpperCase()}</label>)}</div>
        <div><label>最小 MiB<input type="number" min="0" max="8192" step="any" placeholder="0" value={minimum} onChange={e=>setMinimum(e.target.value)}/></label>
        <label>最大 MiB<input type="number" min="0" max="8192" step="any" placeholder="8192" value={maximum} onChange={e=>setMaximum(e.target.value)}/></label>
        <button type="button" onClick={()=>{setFormats(formatsAll);setMinimum('');setMaximum('');invalidate()}}>重置筛选</button></div>
        <label>保存模板<input value={layout} maxLength={240} onChange={e=>setLayout(e.target.value)}/></label>
        <div><button type="button" onClick={()=>{setLayout('{group}/{type}/{month}/{file}');invalidate()}}>按群组、类型和年月</button>
        <button type="button" onClick={()=>{setLayout('{group}/{file}');invalidate()}}>仅按群组</button></div>
        <p>{'{group} 群组 ID · {type} 图片或视频 · {month} UTC 年月 · {file} 唯一文件名。必须保留群组 ID 和末尾文件名。'}</p>
      </fieldset>
    </section>
   </div>
   <div className="settings-stack" hidden={view!=='settings'||category!=='传输与额度'}>
    <section className="queue"><h2>并发与限速</h2>
        <fieldset className="queue-run" disabled={busy}>
          <legend>传输设置 · 自动保存到本机</legend>
          <label>每批并发文件 <select value={files} onChange={e=>saveTransfer({files:Number(e.target.value)})}>{[1,2,3,4].map(n=><option key={n}>{n}</option>)}</select></label>
          <label>引擎连接上限 <select value={connections} onChange={e=>saveTransfer({connections:Number(e.target.value)})}>{[1,2,3,4,5,6,7,8].map(n=><option key={n}>{n}</option>)}</select></label>
          <label>总下载限速 <select value={unlimited?'unlimited':'custom'} onChange={e=>{
            setRate(transfer.rate);
            saveTransfer({unlimited:e.target.value==='unlimited'});
          }}><option value="custom">自定义</option><option value="unlimited">不限制</option></select></label>
          <label>上限（MB/s） <input type="number" min="0.1" max="100" step="0.000001" value={rate} disabled={unlimited} aria-invalid={!validRate} onChange={e=>{
            const value=e.target.value;
            setRate(value);
            if(validLimit(value)) saveTransfer({rate:value});
          }}/></label>
          {!validRate && <span role="alert">请输入 0.1 至 100 MB/s，最多 6 位小数。</span>}
        </fieldset>
    </section>
    <section className="queue">{enabled?<Quota busy={busy} updated={updatedAt}/>:<button onClick={()=>settings('媒体目录')}>选择媒体目录后设置额度</button>}</section>
   </div>
   <div hidden={view!=='queue'}>
    <div className="work-header"><div><h1 id="queue-title">下载中心</h1><p>{jobs?`共 ${jobs.length} 项 · ${summary||'暂无任务'}`:'正在读取下载任务…'}</p></div><button className="soft" onClick={()=>settings('传输与额度')}>传输与额度</button></div>
    <div className="desk-stats">{[['实时速度',`${formatBytes(speed)}/s`],['下载中',activeCount],['已完成',jobList.filter(j=>j.state==='completed').length],['下载失败',jobList.filter(j=>j.state==='failed'||j.state==='skipped').length]].map(([label,value])=><div key={label}><small>{label}</small><b>{value}</b></div>)}</div>
    {enabled&&<div className="qc-tabs" role="group" aria-label="下载中心功能">
      {(['下载任务','消息链接','待确认'] as const).map(name=><button key={name} className="qc-tab" aria-pressed={queueTab===name} aria-selected={queueTab===name} onClick={()=>setQueueTab(name)}>{name}</button>)}
    </div>}
    {enabled&&queueTab==='待确认'&&view==='queue'&&<ReviewPanel key={workspace} account={user} root={directory} proxy={proxy.trim()}/>}
    {enabled&&queueTab==='消息链接'&&view==='queue'&&<section className="work-content links">
      <label>消息链接 · 每行一条，最多 100 条<textarea rows={3} disabled={busy} placeholder="https://t.me/频道名/消息编号" value={text} onChange={e=>{setText(e.target.value);invalidate()}}/></label>
      <div className="preview-tools"><button disabled={busy||!text.trim()} onClick={()=>void preview()}>{reading?'正在读取…':'预览链接'}</button><small>自动展开相册，默认选中所有符合下载规则的图片和视频。</small></div>
      {result&&<CandidateGrid key={result.ticket} result={result} proxy={proxy.trim()} busy={busy||acting!==null} enqueue={indices=>enqueuePreview(result.ticket,indices)}/>}
    </section>}
    <div hidden={queueTab!=='下载任务'&&enabled}>
    <section className="queue" aria-labelledby="queue-title">
      {!enabled?<p className="queue-empty">请选择媒体目录。</p>:<>
        {!validRate&&<p role="alert">请在传输与额度中修正限速。</p>}
        {listError && <p role="alert" className="queue-error">{listError}{jobs ? ' 当前显示上次读取结果。' : ''}</p>}
        {queueError && <p role="alert" className="queue-error">{queueError}</p>}
        {queueNotice && <p role="status" className="queue-notice">{queueNotice}</p>}
        {!jobs ? <p className="queue-empty">{listLoading?'正在读取下载任务…':'稍后自动重试。'}</p> :
          <QueueCards jobs={jobList} selected={selected} select={setSelected} locked={parentLocked||acting!==null} running={false} act={mutate} remove={removeCompleted} progress={progressList} receipts={receipts} now={now}/>}
        {receipts.length > 0 && <div className="queue-receipts">
          <h3>本次回执</h3>
          {receipts.map(r => <details key={r.at} className="queue-receipt">
            <summary>任务 #{r.at} 已校验 · {(r.bytes ?? 0).toLocaleString()} 字节</summary>
            <p>耗时 {r.ms ?? '—'} ms，复用 {(r.reused ?? 0).toLocaleString()} 字节。</p>
            {r.file && <p className="queue-file">文件：{r.file}</p>}
            <p className="queue-sha">SHA-256：<code>{r.sha256 ?? '—'}</code></p>
          </details>)}
        </div>}
      </>}
    </section>
    </div>
    {enabled&&<Overview speed={speed}/>}
   </div>
   </CrossCheckHost>
  </MediaHost>;
}
