import type {Category} from './Groups';
import type {View} from './Navigation';
import GroupFeed from './GroupFeed';
import {afterReads,serialized} from './browseCache';
import {byteLimit,loadTransfer,transferKey,validLimit} from './transfer';
import CandidateGrid from './CandidateGrid';
import Overview from './Overview';
import {useEffect, useMemo, useRef, useState} from 'react';
import {desktop, type Job, type Preview, type MutateAction, type Update} from './desktop';
import './Queue.css';
import History from './History';
import Quota from './Quota';
import QueueCards from './QueueCards';
import MediaHost from './MediaHost';
import QualitySettings from './QualitySettings';
import {downloadQuality,forDownload} from './quality';
import type {Row,EnqueueResult} from './desktop';
import {ACTION_DONE, ACTION_STATES, RUNNING_ACTIONS, formatBytes, stateSummary} from './queue';

const formatsAll = ['jpg','png','webp','mp4','webm','mkv'];

type Props = {peers:string[]; enabled: boolean; proxy: string; busy: boolean; setBusy: (value: boolean) => void; onRunning?:(value:boolean)=>void};


type WorkspaceProps=Props & {user:string;directory:string;view:View;category:Category;settings:(c:Category)=>void;navigate:(v:View)=>void;onTracked:(ids:string[])=>void};
export default function LinkPreview({user,directory,peers,enabled,proxy,busy,setBusy,onRunning,view,category,settings,navigate,onTracked,children}:React.PropsWithChildren<WorkspaceProps>) {
  const [tab,setTab]=useState('群组媒体');
  const [reading,setReading]=useState(false);
  const peerKey=peers.join(',');
  const workspace=JSON.stringify([user,directory]);
  useEffect(()=>{invalidate()},[proxy,peerKey,tab,directory,user,enabled]);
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
  const [receipts, setReceipts] = useState<Update[]>([]);
  const [jobs, setJobs] = useState<Job[]>();
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [selected, setSelected] = useState<Set<number>>(() => new Set<number>());
  const [acting, setActing] = useState<MutateAction | null>(null);
  const [queueError, setQueueError] = useState('');
  const [queueNotice, setQueueNotice] = useState('');
  const [running, setRunning] = useState(false);
  const [transfer,setTransfer]=useState(loadTransfer);
  const {files,connections,unlimited}=transfer;
  const [rate,setRate]=useState(transfer.rate);
  const bps=byteLimit(unlimited,rate);
  const validRate=Number.isSafeInteger(bps);
  function saveTransfer(change:Partial<typeof transfer>) {
    const next={...transfer,...change};
    setTransfer(next);
    try { localStorage.setItem(transferKey,JSON.stringify(next)); } catch { /* Keep session settings. */ }
  }
  const [runSummary, setRunSummary] = useState('');
  const [updatedAt, setUpdatedAt] = useState(0);

  const mounted = useRef(true);
  const enabledRef = useRef(enabled);
  const seqRef = useRef(0);
  const previewGen = useRef(0);
  const previewRun = useRef(0);
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const previewInput = JSON.stringify([enabled, workspace, proxy.trim(), peers, tab, text, formats, minimum, maximum, layout]);
  const previewInputRef = useRef(previewInput);
  previewInputRef.current = previewInput;
  const listBusyRef = useRef(false);
  const listAgainRef = useRef(false);
  const mutatingRef = useRef(false);
  const runningRef = useRef(false);
  const progressFrame = useRef<number | null>(null);
  const pendingProgress = useRef<Map<number, Update>>(new Map<number, Update>());
  const finishedRef = useRef<Set<number>>(new Set());

  const jobList = jobs ?? [];
  const hasRunnable = validRate && jobList.some(job => job.state === 'waiting' || job.state === 'cooldown');
  const parentLocked = busy && !running;

  const summary = useMemo(() => stateSummary(jobs ?? []), [jobs]);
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
    setRunSummary('');
    if(enabled)void loadQueue();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled,directory]);
  useEffect(()=>{
    if(!enabled||view!=='queue')return;
    const refresh=()=>{if(!document.hidden&&!mutatingRef.current&&!listBusyRef.current)void loadQueue()};
    const timer=setInterval(refresh,running?3000:15000);
    document.addEventListener('visibilitychange',refresh);
    return ()=>{clearInterval(timer);document.removeEventListener('visibilitychange',refresh)};
  },[enabled,view,directory,running]);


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
      const {rows} = await desktop.queue('list', []);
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
    if (busy && !runningRef.current) return;
    if (runningRef.current && !RUNNING_ACTIONS.has(action)) return;
    const states = ACTION_STATES[action];
    const targets=explicit?new Set(explicit):selected;
    const ids = jobList.filter(job => targets.has(job.id) && states.has(job.state)).map(job => job.id);
    if (ids.length === 0) return;
    mutatingRef.current = true;
    setActing(action);
    setQueueError('');
    setQueueNotice('');
    setRunSummary('');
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

  function handleUpdate(p: Update) {
    if (!mounted.current||finishedRef.current.has(p.at)) return;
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
    pendingProgress.current.set(p.at, p);
    if (progressFrame.current === null) {
      if (typeof requestAnimationFrame === 'function') progressFrame.current = requestAnimationFrame(flushProgress);
      else flushProgress();
    }
  }

  async function runQueue() {
    if (!enabled || busy || runningRef.current || mutatingRef.current || !hasRunnable) return;
    runningRef.current = true;
    onRunning?.(true);
    setRunning(true);
    setBusy(true);
    setRunSummary('');
    setQueueError('');
    setQueueNotice('');
    if (progressFrame.current !== null) {
      cancelAnimationFrame(progressFrame.current);
      progressFrame.current = null;
    }
    pendingProgress.current.clear();
    finishedRef.current.clear();
    setProgress(new Map<number, Update>());
    setReceipts([]);
    try {
      const completed = await afterReads(()=>desktop.run(proxy.trim(),files,connections,bps,handleUpdate));
      if (mounted.current) setRunSummary(`本次执行结束：完成 ${completed} 项。`);
    } catch (e) {
      if (mounted.current) setQueueError(String(e));
    } finally {
      runningRef.current = false;
      onRunning?.(false);
      if (mounted.current) {
        if (progressFrame.current !== null) {
          cancelAnimationFrame(progressFrame.current);
          progressFrame.current = null;
        }
        pendingProgress.current.clear();
        setProgress(new Map<number, Update>());
        setRunning(false);
      }
      setBusy(false);
      if (mounted.current) void loadQueue();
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
    setReceipts([]);
    setProgress(new Map<number, Update>());
    setRunSummary('');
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

  async function enqueue(submit:()=>Promise<number>, origin=workspace):Promise<EnqueueResult> {
    if (busy || acting || mutatingRef.current || runningRef.current) {
      return {status:'busy',count:0,message:'队列正忙，未提交，请稍后重试'};
    }
    setBusy(true);
    setError('');
    setQueueNotice('');
    setRunSummary('');
    setResult(current => current ? {...current, ticket: undefined} : current);
    try {
      const count = await serialized(async()=>{
        if (!mounted.current || origin !== workspaceRef.current) throw Error('工作区已变更，未提交');
        return submit();
      });
      if (mounted.current && origin === workspaceRef.current) {
        setQueueNotice(count > 0 ? `已加入本机队列 ${count} 项。只有点击“执行队列”才会开始下载。` : '未新增任务：已在队列中的等待任务不会重复入队。点击“执行队列”继续已有任务。');
        void loadQueue();
        navigate('queue');
      }
      return count > 0
        ? {status:'added',count,message:`已加入下载队列 ${count} 项`}
        : {status:'duplicate',count:0,message:'未新增任务：资源已在队列中或已完成'};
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
    }, origin);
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
      setQueueNotice(file ? '本地文件已删除，任务已移出队列。' : '记录已删除，磁盘文件未改动。');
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
  const groupTab=tab==='群组媒体';
  const args={group:peers[0],root:directory,formats,minBytes:Math.ceil(Number(minimum||0)*1048576),maxBytes:Math.floor(Number(maximum||8192)*1048576),layout};
  const scope=JSON.stringify(['browse-v2',user,directory,args.group]);
  function addMedia(rows:Row[],version?:string){
    return enqueue(async()=>{
      const groups=new Map<string,Row[]>();
      for(const row of rows){
        if(row.downloadBlocked)throw Error(row.downloadBlocked);
        if(!row.peer)throw Error('来源已失效，请刷新');
        const list=groups.get(row.peer)??[];
        list.push(forDownload(row,version));groups.set(row.peer,list);
      }
      let added=0;
      for(const [group,batch] of groups)added+=await desktop.enqueueGroup({...args,group,proxy:proxy.trim()},batch);
      return added;
    });
  }
  const pager=groupTab&&enabled&&view==='groups'&&peers.length===1&&peers[0]?{
    group:peers[0],root:directory,
    fetch:(before:number)=>serialized(()=>desktop.preview({...args,proxy:proxy.trim(),text:'',before})),
  }:undefined;
  const historyTab=tab==='历史与跟踪';
  const speed=progressList.reduce((sum,p)=>sum+(p.seconds?0:p.bps??0),0);
  return <MediaHost key={workspace} jobs={jobList} scope={workspace} view={view} proxy={proxy.trim()} download={addMedia} pager={pager}>
   {children}
   {error&&view!=='groups'&&<p role="alert">{error}</p>}
   <section hidden={view!=='groups'} className="work-content links">
    <div className="work-tools"><div className="desk-seg">{['群组媒体','消息链接','历史与跟踪'].map(name=><button key={name} disabled={reading} aria-pressed={tab===name} onClick={()=>setTab(name)}>{name}</button>)}</div><button className="soft" onClick={()=>settings('下载规则')}>筛选规则 · {formats.length} 种</button></div>
    <div hidden={historyTab}>
     {!groupTab&&<label>消息链接 · 每行一条，最多 100 条<textarea rows={3} disabled={busy} placeholder="https://t.me/频道名/消息编号" value={text} onChange={e=>{setText(e.target.value);invalidate()}}/></label>}
     {groupTab&&peers.length!==1?<div className="work-empty"><h2>{peers.length?'已选择多个群组':'选择一个群组'}</h2><p>{peers.length?'使用历史扫描可将多个群组的匹配内容批量加入队列。':'单击左侧群组查看媒体，或勾选多个群组批量扫描。'}</p><button className="soft" onClick={()=>setTab(peers.length?'历史与跟踪':'消息链接')}>{peers.length?'打开历史扫描':'使用消息链接'}</button></div>:
     groupTab?enabled&&<GroupFeed key={scope+proxy} scope={scope} args={{...args,proxy:proxy.trim()}} active={view==='groups'} busy={parentLocked||acting!==null} queueRunning={running} enqueue={addMedia}/>:
     <div className="preview-tools"><button disabled={!enabled||busy||!text.trim()} onClick={()=>void preview()}>{reading?'正在读取…':'预览链接'}</button><small>确认后才会加入队列</small></div>}
     {error&&<p role="alert">{error}</p>}
     {!groupTab&&result&&<CandidateGrid key={result.ticket} result={result} proxy={proxy.trim()} busy={busy||acting!==null} enqueue={indices=>enqueuePreview(result.ticket,indices)}/>}
    </div>
    <div className="history-slot" hidden={!historyTab}>
     {enabled&&<History workspace={workspace} onTracked={onTracked} layout={layout} key={workspace+peerKey} peers={peers} proxy={proxy} busy={busy} setBusy={setBusy} refresh={()=>void loadQueue()} formats={formats} minimum={minimum} maximum={maximum}/>}
    </div>
   </section>
   <div className="links settings-stack" hidden={view!=='settings'||category!=='下载规则'}>
    <QualitySettings onDownloadChange={downloadPreferenceChanged}/>
    <section><h2>媒体格式与保存模板</h2><p>以下规则用于下载、链接预览、历史扫描和新建订阅，不限制群组浏览。</p>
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
        <fieldset className="queue-run" disabled={busy || running}>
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
    <section className="queue">{enabled?<Quota busy={busy || running} updated={updatedAt}/>:<button onClick={()=>settings('媒体目录')}>选择媒体目录后设置额度</button>}</section>
   </div>
   <div hidden={view!=='queue'}>
    <div className="work-header"><div><h1 id="queue-title">下载队列</h1><p>{jobs?`共 ${jobs.length} 项 · ${summary||'暂无任务'}`:'本机持久队列'}</p></div><button className="soft" onClick={()=>settings('传输与额度')}>传输与额度</button></div>
    <div className="desk-stats">{[['实时速度',`${formatBytes(speed)}/s`],['等待中',jobList.filter(j=>j.state==='waiting').length],['已完成',jobList.filter(j=>j.state==='completed').length],['失败',jobList.filter(j=>j.state==='failed').length]].map(([label,value])=><div key={label}><small>{label}</small><b>{value}</b></div>)}</div>
    {enabled&&<Overview speed={speed}/>}
    <section className="queue" aria-labelledby="queue-title">
      {!enabled?<p className="queue-empty">选择媒体目录后读取本机队列。</p>:<>
        <div className="queue-head"><p className="queue-hint">点击“执行队列”才会开始下载。</p>{updatedAt>0&&<span className="queue-updated">更新于 {new Date(updatedAt).toLocaleTimeString()}</span>}</div>
        <p className="queue-hint">并发文件 {files} · 引擎连接上限 {connections} · 总下载限速 {unlimited?'不限制':validRate?`${rate} MB/s`:'输入无效'}</p>
        {!validRate&&<p role="alert">请在传输与额度中修正限速。</p>}
        {listError && <p role="alert" className="queue-error">{listError}{jobs ? ' 当前显示上次读取结果。' : ''}</p>}
        <div className="queue-controls">
          <div className="queue-run">
            <button type="button" className="queue-primary" disabled={busy || running || acting !== null || !hasRunnable || jobs === undefined} onClick={() => void runQueue()}>{running ? '执行中…' : '执行队列'}</button>
            <button type="button" className="queue-btn-ghost" disabled={listLoading || acting !== null || parentLocked} onClick={() => void loadQueue()}>{listLoading ? '刷新中…' : '刷新'}</button>
          </div>
        </div>
        {running && <p role="status" className="queue-running">队列执行中，可暂停或取消任务，也可浏览群组和播放视频。目录与代理暂不可更改。</p>}
        {queueError && <p role="alert" className="queue-error">{queueError}</p>}
        {queueNotice && <p role="status" className="queue-notice">{queueNotice}</p>}
        {runSummary && <p role="status" className="queue-notice">{runSummary}</p>}
        {!jobs ? <p className="queue-empty">{listLoading?'正在读取本机队列…':'暂未读取队列，请刷新。'}</p> :
          <QueueCards jobs={jobList} selected={selected} select={setSelected} locked={parentLocked||acting!==null} running={running} act={mutate} remove={removeCompleted} progress={progressList} receipts={receipts} now={now}/>}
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
  </MediaHost>;
}
