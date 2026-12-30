import {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {desktop, type MediaRow} from './desktop';
import type {DuplicateEntry, DuplicateResult} from './DuplicateTypes';
import {formatBytes} from './queue';
import DuplicateCleanup from './CleanupSelection';
import './DuplicatePanel.css';

const sections = [ ['exact', '完全重复'], ['otherQuality', '同源不同画质'], ['similar', '疑似重复'] ] as const;
const statusLabel = {ready: '', missing: '文件缺失', changed: '文件已变化，等待重新核验', pending: '尚未索引'};
const weak = '证据不足，不能确认正文相同。请播放核对。';
type Props = {
  row?: MediaRow;
  groupName: (peer: string) => string;
  onChanged: () => void;
  scope: string;
  onClose: () => void;
  onPlay: (row: MediaRow, playlist: MediaRow[]) => void;
};

function Entry({entry, play, compare}: {entry: DuplicateEntry; play: () => void; compare?: () => void}) {
  const {row, width, height, quality, codec, evidence, status} = entry;
  const [location, setLocation] = useState<'idle' | 'busy' | 'error' | 'done'>('idle');
  const ready = status === 'ready';
  async function locate() {
    setLocation('busy');
    try {
      const message = row.copy ? await desktop.copyFolder(row.id).then(()=>'') : await desktop.mediaAction(row.id, 'folder');
      setLocation(message?.trim() ? 'error' : 'done');
    } catch { setLocation('error'); }
  }
  return <article className="dup-entry" data-id={row.id}>
    <div>
      <strong>{row.name || '未命名视频'}</strong>
      <p>{row.copy?'独立副本 · ':''}来源 {row.peer} · 消息 #{row.message}</p>
      <div className="dup-specs">
        <span>时长 {row.durationMs && row.durationMs > 0 ? `${row.durationMs / 1000} 秒` : '未知'}</span>
        <span>大小 {row.bytes > 0 ? formatBytes(row.bytes) : '未知'}</span>
        <span>画质 {quality || (!width || !height ? '未知' : '')}{width && height ? ` ${width} × ${height}` : ''}</span>
        <span>编码 {codec || '未知'}</span>
      </div>
      {evidence.length > 0 && <p className="dup-proof">依据：{evidence.join('；')}</p>}
      {!ready && <p className="dup-warning">{statusLabel[status]}</p>}
    </div>
    <div className="dup-actions">
      {compare && <button type="button" className="dup-primary" onClick={compare}>对比</button>}
      <button type="button" disabled={!ready} onClick={play}>播放</button>
      <button type="button" disabled={!ready || location === 'busy'} onClick={locate}>{location === 'busy' ? '定位中…' : '定位文件'}</button>
    </div>
    {location === 'error' && <p role="alert">定位失败，请检查文件是否仍在原目录。</p>}
    {location === 'done' && <p role="status">已打开所在文件夹</p>}
  </article>;
}

function Results({result, onPlay}: {result: DuplicateResult; onPlay: Props['onPlay']}) {
  const {target, pending, missing} = result;
  const [pair, setPair] = useState<{entry: DuplicateEntry; label: string} | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  const trigger = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (pair) back.current?.focus();
    else trigger.current?.focus({preventScroll: true});
  }, [pair]);
  function play(entry: DuplicateEntry, other?: DuplicateEntry) {
    const list = other ? [target, other] : [target];
    onPlay(entry.row, list.filter(item => item.status === 'ready').map(item => item.row));
  }
  return <>
    {pair && <div className="dup-compare">
      <button type="button" ref={back} onClick={() => setPair(null)}>← 返回结果</button>
      <h3>{pair.label} · 文件对比</h3>
      {pair.label === '疑似重复' && <p className="dup-warning">{weak}</p>}
      <div className="dup-columns">
        <section><h4>原视频</h4><Entry entry={target} play={() => play(target, pair.entry)} /></section>
        <section><h4>对比视频</h4><Entry entry={pair.entry} play={() => play(pair.entry, pair.entry)} /></section>
      </div>
    </div>}
    <div hidden={!!pair} className="dup-list">
      <div className="dup-source"><h3>原视频</h3><Entry entry={target} play={() => play(target)} /></div>
      {(pending > 0 || missing > 0) && <p className="dup-warning">其他视频中，{pending} 项尚未索引，{missing} 项缺失或不可用。结果可能不完整。</p>}
      {!!result.unavailable?.length&&<section><h3>无法核验的副本</h3>{result.unavailable.map((entry,i)=><Entry key={i} entry={entry} play={()=>{}}/>)}</section>}
      {target.status !== 'ready' ? <p role="status">暂时无法核对，请在文件恢复并完成索引后重新查询。</p> : <>
        {!sections.some(([key]) => result[key].length) && <p role="status">已索引的视频中未找到重复项。</p>}
        {sections.map(([key, label]) => <section key={key} data-group={key}>
          <h3>{label} <span>{result[key].length}</span></h3>
          {key === 'similar' && result[key].length > 0 && <p className="dup-warning">{weak}</p>}
          {result[key].map(entry => <Entry key={entry.row.id} entry={entry} play={() => play(entry, entry)}
            compare={() => {trigger.current = document.activeElement as HTMLElement; setPair({entry, label});}} />)}
        </section>)}
      </>}
    </div>
  </>;
}

export default function DuplicatePanel({row, scope, onClose, onPlay, groupName, onChanged}: Props) {
  const [cleanup, setCleanup] = useState(!row);
  const [locked, setLocked] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<DuplicateResult | 'failed' | null>(null);
  const close = useRef(onClose);
  close.current = locked ? () => {} : onClose;
  useEffect(() => {
    if (!row) return;
    let live = true;
    desktop.duplicates(row, scope).then(value => {
      if (live) setResult(value);
    }, () => { if (live) setResult('failed'); });
    return () => { live = false; };
  }, [row, scope, attempt]);
  // A native modal would make the existing floating player inert. Give it first refusal on shortcuts.
  useLayoutEffect(() => {
    const previous = document.activeElement;
    panel.current?.focus();
    const keys = (event: KeyboardEvent) => {
      if (document.querySelector('.fp-window') || event.defaultPrevented || !panel.current) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        close.current();
      } else if (event.key === 'Tab') {
        const items = Array.from(panel.current.querySelectorAll('button:enabled, input:enabled, select:enabled')).filter((b): b is HTMLElement => b instanceof HTMLElement && !!b.getClientRects().length);
        const index = items.findIndex(b => b === document.activeElement);
        if (index < 0 || (event.shiftKey ? index === 0 : index === items.length - 1)) {
          event.preventDefault();
          items[event.shiftKey ? items.length - 1 : 0]?.focus();
        }
      }
    };
    window.addEventListener('keydown', keys);
    return () => {
      window.removeEventListener('keydown', keys);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({preventScroll: true});
    };
  }, []);
  return createPortal(<div className="dup-layer" onClick={e => {if (e.target === e.currentTarget) close.current();}}>
    <div className="dup-panel" ref={panel} tabIndex={-1} role="dialog" aria-labelledby="dup-title">
      <header><h2 id="dup-title">{cleanup ? '重复资源' : '查找本地重复'}</h2>
        {!cleanup && <button type="button" disabled={!result} onClick={() => {setResult(null); setAttempt(n => n + 1);}}>{result === 'failed' ? '重试' : '重新查询'}</button>}
        {!cleanup && result && result !== 'failed' && sections.some(([key]) => result[key].length) &&
          <button type="button" className="dup-primary" onClick={() => setCleanup(true)}>选择保留版本</button>}
        <button type="button" disabled={locked} onClick={onClose}>关闭</button>
      </header>
      {cleanup ? <DuplicateCleanup scope={scope} row={row} onPlay={onPlay} groupName={groupName} onChanged={onChanged} onLock={setLocked} />
        : !result ? <p role="status">正在核对本地索引…</p> : result === 'failed'
        ? <p role="alert">查询失败。请检查当前账号、下载目录和文件是否有变化。</p>
        : <Results result={result} onPlay={onPlay} />}
    </div>
  </div>, document.body);
}
