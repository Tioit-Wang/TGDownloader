import {useEffect, useRef, useState} from 'react';
import {invoke} from '@tauri-apps/api/core';
import {desktop, type Row} from './desktop';
import {formatBytes} from './queue';
import './ReviewPanel.css';

type Props = {account: string; root: string; proxy: string};
type Media = {name: string | null; peer: string; message: number; bytes: number;
  width: number | null; height: number | null; durationMs: number | null};
type Item = {candidateId: number; taskId: number; revision: string; incoming: Media;
  existing: Media | null; reasons: string[]};
type Pair = {revision: string; local: number; remote: number};
const labels = {download: '继续下载', manual: '使用已有文件', ignored: '忽略本次', compare: '播放对比'};
type Action = keyof typeof labels;
type Reply = {state: string; conflict?: string; remote?: Row; local?: number};
const release = (id: number) => void desktop.releaseLocal(id).catch(() => {});
const stop = (proxy: string, id: number) => void desktop.stream(proxy, undefined, id).catch(() => {});

function Side({title, value, stream}: {title: string; value: Media | null; stream?: number}) {
  const [failed, setFailed] = useState(false);
  return <section className="review-side" aria-label={title}>
    <h4>{title}</h4>
    {!value ? <p>已有文件不可用，请刷新后重新核验。</p> : <>
      <strong>{value.name || '未命名视频'}</strong>
      <dl>
        <dt>分辨率</dt><dd>{value.width && value.height ? `${value.width} × ${value.height}` : '未知'}</dd>
        <dt>时长</dt><dd>{value.durationMs ? `${value.durationMs / 1000} 秒` : '未知'}</dd>
        <dt>大小</dt><dd>{value.bytes ? formatBytes(value.bytes) : '未知'}</dd>
        <dt>来源</dt><dd>{value.peer} · 消息 #{value.message}</dd>
      </dl>
      {stream && <video aria-label={title} crossOrigin="anonymous" controls playsInline preload="metadata"
        src={desktop.videoUrl(stream)} onError={() => setFailed(true)} />}
      {failed && <p role="alert">视频暂时无法播放，请关闭对比后重试。</p>}
    </>}
  </section>;
}

function Panel({account, root, proxy}: Props) {
  const [items, setItems] = useState<Item[]>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [pair, setPair] = useState<Pair>();
  const seq = useRef(0), locked = useRef(false), current = useRef<Pair | undefined>(undefined);
  function close() {
    const p = current.current;
    if (p) {release(p.local); stop(proxy, p.remote); current.current = undefined;}
    setPair(undefined);
  }
  async function load() {
    if (locked.current) return;
    const token = ++seq.current;
    close(); setNotice(''); setBusy(true);
    try {
      const page = await invoke<{items: Item[]}>('subscription_review', {account, root, request: null});
      if (seq.current === token) setItems(page.items);
    } catch {
      if (seq.current === token) {setItems(undefined); setNotice('无法读取待确认列表，请检查登录和目录后刷新。');}
    } finally {if (seq.current === token) setBusy(false);}
  }
  useEffect(() => {
    void load();
    return () => {seq.current++; close();};
  }, []);
  async function decide({candidateId, taskId, revision}: Item, action: Action) {
    if (locked.current || busy) return;
    if (action === 'compare' && current.current?.revision === revision) {close(); return;}
    const token = ++seq.current;
    locked.current = true; setBusy(true); close(); setNotice('');
    let local: number | undefined;
    try {
      const result = await invoke<Reply>('subscription_review', {account, root, request: {candidateId, taskId, revision, action}});
      local = result.local;
      if (seq.current !== token) return;
      if (result.state !== 'review') setItems(rows => rows?.filter(x => x.revision !== revision));
      if (result.conflict) {setNotice(result.conflict); return;}
      if (action === 'compare') {
        if (!local || !result.remote) throw Error();
        const remote = await desktop.stream(proxy, result.remote);
        if (seq.current !== token) {stop(proxy, remote); return;}
        current.current = {revision, local, remote}; setPair(current.current); local = undefined;
      } else {
        setNotice({download: '本次已放行，等待队列派发。', manual: '已记录本次人工复用，未判定正文一致。', ignored: '已忽略本次，不影响以后订阅。'}[action]);
      }
    } catch (error) {
      if (seq.current === token) setNotice(typeof error === 'string' ? error : '操作未确认，请刷新并重新核验。');
    } finally {
      if (local) release(local);
      if (seq.current === token) {locked.current = false; setBusy(false);}
    }
  }
  return <section className="review-panel" aria-label="订阅待确认" aria-busy={busy}>
    <div className="review-heading">
      <h3>待确认 {items && <span>{items.length}</span>}</h3>
      <button type="button" className="soft" disabled={busy} onClick={() => void load()}>刷新</button>
    </div>
    <p>等待确认不占用下载槽。相似不代表正文相同，使用已有文件只对本次生效。</p>
    <div role="status">{busy ? '正在核验…' : notice}</div>
    {items?.length === 0 && <p className="review-empty">暂无待确认的订阅资源</p>}
    {items?.map(item => {
      const active = pair?.revision === item.revision ? pair : undefined;
      return <article key={item.revision}>
        <div className="review-columns" key={active?.local ?? 0}>
          <Side title="新资源" value={item.incoming} stream={active?.remote} />
          <Side title="已有文件" value={item.existing} stream={active?.local} />
        </div>
        <p className="review-evidence">相似依据：{item.reasons.join(' · ')}</p>
        <div className="review-actions">
          {(Object.keys(labels) as Action[]).map(action => <button key={action} type="button"
            className={action === 'download' ? 'primary' : 'soft'}
            disabled={busy || (!item.existing && (action === 'manual' || action === 'compare'))}
            onClick={() => void decide(item, action)}>
            {action === 'compare' && active ? '关闭对比' : labels[action]}
          </button>)}
        </div>
      </article>;
    })}
  </section>;
}

export default function ReviewPanel(props: Props) {
  return props.account && props.root ? <Panel key={JSON.stringify([props.account, props.root, props.proxy])} {...props} />
    : <p>请先登录并选择媒体目录。</p>;
}
