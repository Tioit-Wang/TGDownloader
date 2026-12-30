import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import type {MediaRow} from './desktop';
import {formatBytes} from './queue';
import {confirmReview, preview, scan, type Batch, type Choice, type Mode, type Range, type Receipt, type Review} from './duplicateCleanup';

const labels = {exact: '完全重复', otherQuality: '同源不同画质', similar: '疑似重复'} as const;
const actions = {removed: '记录已删除', protected: '已解除记录，文件受保护', failed: '未删除'};
const modes = {records: '仅删除记录', files: '同时删除本地文件'};
type Props = {
  scope: string; row?: MediaRow; groupName: (peer: string) => string;
  onPlay: (row: MediaRow, playlist: MediaRow[]) => void;
  onChanged: () => void; onLock: (locked: boolean) => void;
};

export default function DuplicateCleanup(props: Props) {
  const {scope, row, groupName} = props;
  const [range, setRange] = useState<Range>(row ? {kind: 'single', row} : {kind: 'all'});
  const [options, setOptions] = useState<{peers: string[]; directories: string[]}>({peers: [], directories: []});
  const [result, setResult] = useState<Batch>();
  const [error, setError] = useState(false);
  const [executing, setExecuting] = useState(false);
  const generation = useRef(0);
  function change(next: Range) {
    generation.current++;
    setResult(undefined); setError(false); setRange(next);
  }
  useEffect(() => {
    const current = ++generation.current;
    scan(scope, range).then(batch => {
      if (generation.current !== current) return;
      setOptions({peers: batch.peers, directories: batch.directories});
      setResult(batch);
    }, () => {if (generation.current === current) setError(true);});
    return () => {generation.current++;};
  }, [scope, range]);
  return <>
    <div className="dup-range">
      {row ? <strong>围绕「{row.name}」重新核对</strong> : <>
        <label>查询范围 <select disabled={executing} aria-label="查重范围" value={range.kind} onChange={e => {
          if (e.target.value === 'group') change({kind: 'group', peer: options.peers[0]});
          else if (e.target.value === 'directory') change({kind: 'directory', directory: options.directories[0]});
          else change({kind: 'all'});
        }}>
          <option value="all">全部群组</option>
          <option value="group" disabled={!options.peers.length}>指定群组</option>
          <option value="directory" disabled={!options.directories.length}>指定目录</option>
        </select></label>
        {range.kind === 'group' && <select disabled={executing} aria-label="查重群组" value={range.peer} onChange={e => change({kind: 'group', peer: e.target.value})}>
          {options.peers.map(peer => <option key={peer} value={peer}>{groupName(peer)}</option>)}
        </select>}
        {range.kind === 'directory' && <select disabled={executing} aria-label="查重目录" value={range.directory} onChange={e => change({kind: 'directory', directory: e.target.value})}>
          {options.directories.map(dir => <option key={dir} value={dir}>{dir === '.' ? '根目录直属文件' : `${dir}（含子目录）`}</option>)}
        </select>}
      </>}
      <button type="button" disabled={executing} onClick={() => change({...range})}>重新查重</button>
    </div>
    {error ? <p role="alert">查重失败，请检查账号、目录和文件后重新查询。</p> : !result ? <p role="status">正在核对完整本地视频索引…</p> :
      <Selection key={result.batch} {...props} batch={result} onLock={locked => {setExecuting(locked); props.onLock(locked);}} />}
  </>;
}

function Selection({scope, batch, groupName, onPlay, onChanged, onLock}: Props & {batch: Batch}) {
  const [choices, setChoices] = useState<Record<number, Choice>>({});
  const [mode, setMode] = useState<Mode>('records');
  const [review, setReview] = useState<Review>();
  const [receipt, setReceipt] = useState<Receipt>();
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const [visible, setVisible] = useState(32);
  const pending = useRef(false);
  const alive = useRef(true);
  useLayoutEffect(() => {alive.current = true; return () => {alive.current = false;};}, []);
  const selected = Object.values(choices).filter(c => c.remove.length);
  const remove = new Set(selected.flatMap(c => c.remove));
  const conflict = Object.values(choices).some(c => remove.has(c.keep));
  const title = (id: number) => {
    const r = batch.entries[id].row;
    return `${r.name} · ${groupName(r.peer)} #${r.message}${r.copy ? ' · 独立副本' : ''}`;
  };
  function update(group: number, keep: number, remove: number[]) {
    setChoices(old => ({...old, [group]: {group, keep, remove: remove.filter(id => id !== keep)}}));
  }
  async function submit() {
    if (pending.current || conflict || !selected.length) return;
    pending.current = true; setBusy(true);
    try {
      if (!review) {
        const next = await preview(scope, batch.batch, selected, mode);
        if (alive.current && next.mode === mode) setReview(next);
      } else {
        onLock(true);
        const done = await confirmReview(scope, review);
        if (alive.current) {setReceipt(done); onChanged();}
      }
    } catch (reason) {
      if (alive.current) setFailure(typeof reason === 'string' ? reason : '无法核对当前文件与记录，请重新查重。');
    } finally {
      pending.current = false;
      if (alive.current) {setBusy(false); if (review) onLock(false);}
    }
  }
  if (failure) return <p role="alert">{failure} 请重新查重并预览，不会自动重试。</p>;
  if (receipt) return <div className="dup-list" role="status">
    <h3>清理结果 · 已释放 {formatBytes(receipt.releasedBytes)}</h3>
    {receipt.items.map(item => <p key={item.id}>{title(item.id)}：{actions[item.status]} · {formatBytes(item.releasedBytes)} {item.reason}</p>)}
  </div>;
  if (review) return <>
    <div className="dup-list" key="review">
      <h3>确认{modes[mode]} · {review.removeIds.length} 条记录</h3>
      <p className="dup-warning">{mode === 'files' ? '仅永久删除无其他引用且归属明确的文件，不移入回收站。受保护的文件仅解除记录。' : '只解除选中的下载或副本记录，所有本地文件都将保留。'}</p>
      <h4>保留清单</h4>
      {review.keepIds.map(id => <p key={id}>{title(id)}</p>)}
      <h4>将解除的记录 · 按文件合并</h4>
      {review.entities.map(entity => <section key={entity.ids[0]} className="dup-set">
        {entity.ids.map(id => <p key={id}>{title(id)}</p>)}
        <strong>{formatBytes(entity.bytes)} · 选择范围外 {entity.outsideRefs} 条引用 · 预计释放 {formatBytes(entity.estimatedBytes)}</strong>
        {entity.protectedReason && <p className="dup-warning">{entity.protectedReason}</p>}
      </section>)}
    </div>
    <footer className="dup-bar">
      <strong>预计释放 {formatBytes(review.estimatedBytes)}</strong>
      <button type="button" disabled={busy} className="dup-danger" onClick={submit}>{busy ? '复核并执行中…' : `确认${modes[mode]}`}</button>
      <button type="button" disabled={busy} onClick={() => setReview(undefined)}>取消并调整</button>
    </footer>
  </>;
  return <>
    <div className="dup-list" key="groups">
      <p>可用 {batch.indexed} 条 · {batch.entities} 个文件 · 未索引 {batch.pending} · 缺失 {batch.missing} · 无权或不可访问 {batch.denied} · 已变化 {batch.changed}</p>
      <p>建议仅供参考。先指定保留版本，再勾选要清理的记录。相似关系仅限标出的两项。</p>
      {!batch.groups.length && <p role="status">当前范围内未找到可核验的重复视频。</p>}
      {batch.groups.slice(0, visible).map(({kind, evidence, members, recommended, reason}, group) => {
        const choice = choices[group];
        return <section className="dup-set" key={group} data-kind={kind}>
          <h3>{labels[kind]} <span>{members.length} 项</span></h3>
          <p className={kind === 'similar' ? 'dup-warning' : 'dup-proof'}>{evidence}</p>
          <p>建议保留「{batch.entries[recommended].row.name}」：{reason}</p>
          {members.map(id => {
            const {row, width, height, quality, codec} = batch.entries[id];
            const marked = choice?.remove.includes(id) ?? false;
            return <article key={id} className="dup-entry" data-id={id}>
              <div><strong>{title(id)}</strong>{id === recommended && <span className="dup-pick">建议保留</span>}
                <p>可用 · {width && height ? `${width} × ${height}` : quality || '分辨率未知'} · {row.durationMs ? `${row.durationMs / 1000} 秒` : '时长未知'} · {formatBytes(row.bytes)} · {codec || '编码未知'}</p>
              </div>
              <div className="dup-actions">
                <button type="button" onClick={() => onPlay(row, members.map(i => batch.entries[i].row))}>播放对比</button>
                <label><input type="radio" name={`keep-${group}`} disabled={busy} checked={choice?.keep === id} onChange={() => update(group, id, choice?.remove ?? [])} />保留</label>
                <label><input type="checkbox" disabled={busy || !choice || choice.keep === id} checked={marked} onChange={() => update(group, choice.keep, marked ? choice.remove.filter(i => i !== id) : [...choice.remove, id])} />清理</label>
              </div>
            </article>;
          })}
          {members.length > 2 && <button type="button" disabled={busy || !choice} onClick={() => update(group, choice.keep, members)}>勾选本组其余记录</button>}
        </section>;
      })}
      {visible < batch.groups.length && <button type="button" onClick={() => setVisible(n => n + 32)}>更多分组（{visible} / {batch.groups.length}）</button>}
    </div>
    <footer className="dup-bar">
      {conflict ? <strong role="alert">保留与清理项冲突，请调整</strong> : <strong>已选 {remove.size} 条</strong>}
      <button type="button" disabled={busy} onClick={() => setChoices({})}>重置选择</button>
      <select disabled={busy} value={mode} aria-label="清理方式" onChange={e => setMode(e.target.value as Mode)}>
        <option value="records">仅删除记录</option><option value="files">同时删除本地文件</option>
      </select>
      <button type="button" className="dup-primary" disabled={busy || !remove.size || conflict} onClick={submit}>{busy ? '核对中…' : '预览清理'}</button>
    </footer>
  </>;
}
