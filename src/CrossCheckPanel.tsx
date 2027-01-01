import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import Cover from './Cover';
import { dateText, durationText, kindLabels } from './candidateModel';
import { messageLink } from './duplicateMatching';
import { formatBytes } from './queue';
import type { PanelProps } from './crossCheckTypes';
import './CrossCheckPanel.css';

type ScanState = PanelProps['state'];
type Phase = ScanState['phase'];
type Hit = ScanState['hits'][number];
type GroupMeta = PanelProps['groups'][number];
type FlatHit = { hit: Hit; order: number; peer: string };
type HitGroup = { peer: string; title: string; original: boolean; hits: FlatHit[] };
type IconName = 'scan' | 'chevron' | 'close' | 'search' | 'play' | 'locate' | 'link' | 'check' | 'alert' | 'info' | 'image' | 'group' | 'back';
type IndexStyle = CSSProperties & { '--ccp-delay': string };
type RangeStyle = CSSProperties & { '--ccp-fill': string };

const PAGE_SIZE = 6;
const PAGE_STEP = 8;
const PHASE_LABEL: Record<Phase, string> = { idle: '准备中', index: '索引中', covers: '比对封面', done: '已完成', error: '出错' };
const EXTRA_KINDS: Record<string, string> = { photo: '图片', document: '文档', archive: '压缩包' };

function count(value: number | undefined) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function thresholdValue(value: number) {
  return Number.isFinite(value) ? Math.min(100, Math.max(80, Math.round(value))) : 90;
}

function rowTitle(row: PanelProps['source']) {
  return row.title?.trim() || row.name?.trim() || '未命名资源';
}

function groupName(group: GroupMeta) {
  return group.title?.trim() || group.peer;
}

function kindLabel(kind?: string) {
  if (!kind) return '媒体';
  if (Object.prototype.hasOwnProperty.call(kindLabels, kind)) return kindLabels[kind as keyof typeof kindLabels];
  return EXTRA_KINDS[kind] ?? '资源';
}

function scoreValue(score: number | undefined) {
  return typeof score === 'number' && Number.isFinite(score) ? Math.min(100, Math.max(0, score)) : null;
}

function scoreText(score: number) {
  return Number.isInteger(score) ? String(score) : score.toFixed(1);
}

function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  const common = {
    className: 'ccp-icon', width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true, focusable: 'false' as const,
  };
  switch (name) {
    case 'scan':
      return <svg {...common}><path d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15"/><path d="M7.5 12h9"/></svg>;
    case 'chevron':
      return <svg {...common}><path d="m6 9 6 6 6-6"/></svg>;
    case 'close':
      return <svg {...common}><path d="m6 6 12 12M18 6 6 18"/></svg>;
    case 'search':
      return <svg {...common}><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg>;
    case 'play':
      return <svg {...common}><path d="M8 5.5v13l10.5-6.5L8 5.5Z" fill="currentColor" stroke="none"/></svg>;
    case 'locate':
      return <svg {...common}><circle cx="12" cy="12" r="5.5"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/><circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none"/></svg>;
    case 'link':
      return <svg {...common}><path d="M10 13.8a4 4 0 0 0 5.7.2l2.6-2.6a4 4 0 0 0-5.7-5.7l-1.3 1.3"/><path d="M14 10.2a4 4 0 0 0-5.7-.2l-2.6 2.6a4 4 0 0 0 5.7 5.7l1.3-1.3"/></svg>;
    case 'check':
      return <svg {...common}><path d="m5 12.5 4.5 4.5L19 7"/></svg>;
    case 'alert':
      return <svg {...common}><path d="M12 4.5 21 19H3L12 4.5Z"/><path d="M12 10v4.5"/><circle cx="12" cy="16.8" r=".8" fill="currentColor" stroke="none"/></svg>;
    case 'info':
      return <svg {...common}><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5"/><circle cx="12" cy="8" r=".8" fill="currentColor" stroke="none"/></svg>;
    case 'image':
      return <svg {...common}><rect x="3.5" y="5" width="17" height="14" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.4"/><path d="m5 17 4.6-4.4 3.1 3 2.2-2.1L19.5 17"/></svg>;
    case 'group':
      return <svg {...common}><circle cx="9.5" cy="8.5" r="3.2"/><path d="M3.5 19v-1.2a4.5 4.5 0 0 1 4.5-4.5h3a4.5 4.5 0 0 1 4.5 4.5V19"/><path d="M16 5.8a3.2 3.2 0 0 1 0 5.8M17 13.5a4 4 0 0 1 3.5 4V19"/></svg>;
    case 'back':
      return <svg {...common}><path d="M19 12H5M11 18l-6-6 6-6"/></svg>;
  }
  return null;
}

function MediaCover({ row, refreshKey, emptyLabel = '暂无缓存封面' }: { row: PanelProps['source']; refreshKey?: string; emptyLabel?: string }) {
  return <div className="ccp-cover">
    <span className="ccp-cover-fallback" aria-hidden="true"><Icon name="image" size={17}/><span>{emptyLabel}</span></span>
    <Cover key={refreshKey ?? 'cover'} row={row} localOnly comparison />
  </div>;
}

function RowMeta({ row }: { row: PanelProps['source'] }) {
  const size = typeof row.size === 'number' && Number.isFinite(row.size) && row.size > 0 ? formatBytes(row.size) : '未知';
  return <div className="ccp-meta">
    <span>{kindLabel(row.kind)}</span>
    <span><span className="ccp-meta-k">时长</span> {durationText(row.duration) || '未知'}</span>
    <span><span className="ccp-meta-k">大小</span> {size}</span>
    <span><span className="ccp-meta-k">发布</span> {dateText(row.date, 'full') || '未知'}</span>
  </div>;
}

function SourceCard({ source, sourceTitle, groups, refreshKey, compact = false, sourceMissing = false }: {
  source: PanelProps['source']; sourceTitle: string; groups: GroupMeta[]; refreshKey: string; compact?: boolean; sourceMissing?: boolean;
}) {
  const title = rowTitle(source);
  const original = !!source.peer && groups.some(group => group.peer === source.peer);
  return <section className="ccp-source" data-compact={compact ? 'true' : undefined} aria-label="源视频">
    <MediaCover row={source} refreshKey={refreshKey} emptyLabel={sourceMissing ? '无可用封面' : '暂无缓存封面'}/>
    <div className="ccp-source-copy">
      <div className="ccp-source-eyebrow">
        <span className="ccp-eyebrow">源视频</span>
        {original && <span className="ccp-tag ccp-tag-origin">原群</span>}
      </div>
      <h3 className="ccp-source-title" title={title}>{title}</h3>
      <p className="ccp-source-group"><Icon name="group" size={13}/><span title={sourceTitle || undefined}>{sourceTitle?.trim() || '来源群未知'}</span></p>
      <RowMeta row={source}/>
    </div>
  </section>;
}

function GroupOption({ group, checked, onSelect, radioName, original, showRecent }: {
  group: GroupMeta; checked: boolean; onSelect: (peer: string) => void; radioName: string; original: boolean; showRecent: boolean;
}) {
  const label = groupName(group);
  return <label className="ccp-group-option" data-selected={checked ? 'true' : 'false'}>
    <input className="ccp-group-input" type="radio" name={radioName} value={group.peer} checked={checked} onChange={() => onSelect(group.peer)}/>
    <span className="ccp-radio" aria-hidden="true"/>
    <span className="ccp-group-name">{label}</span>
    {(original || showRecent) && <span className="ccp-tags">
      {original && <span className="ccp-tag ccp-tag-origin">原群</span>}
      {showRecent && <span className="ccp-tag">最近</span>}
    </span>}
  </label>;
}

function SelectionBody({ source, sourceTitle, groups, selectedPeer, onSelect, refreshKey }: {
  source: PanelProps['source']; sourceTitle: string; groups: GroupMeta[]; selectedPeer: string; onSelect: (peer: string) => void; refreshKey: string;
}) {
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const radioName = useId();
  const normalized = query.trim().toLowerCase();
  const matches = normalized ? groups.filter(group => `${group.title ?? ''} ${group.peer}`.toLowerCase().includes(normalized)) : groups;
  const recent = matches.filter(group => group.recent);
  const others = matches.filter(group => !group.recent);
  function clear() {
    setQuery('');
    inputRef.current?.focus();
  }
  function options(list: GroupMeta[], showRecent: boolean) {
    return list.map((group, index) => <GroupOption key={`${group.peer}-${index}`} group={group} checked={selectedPeer === group.peer}
      onSelect={onSelect} radioName={radioName} original={!!source.peer && group.peer === source.peer} showRecent={showRecent}/>);
  }
  return <>
    <SourceCard source={source} sourceTitle={sourceTitle} groups={groups} refreshKey={refreshKey}/>
    <section className="ccp-picker" aria-label="选择对查群组">
      <div className="ccp-section-head">
        <h3 className="ccp-section-title">选择对查群组</h3>
        <span className="ccp-count-pill">{groups.length} 个群组</span>
      </div>
      {groups.length === 0 ? (
        <div className="ccp-empty">
          <span className="ccp-empty-icon"><Icon name="group" size={18}/></span>
          <strong>暂无可对查的群组</strong>
          <p>当前没有已收录且可选择的群组。</p>
        </div>
      ) : <>
        <div className="ccp-search">
          <Icon name="search" size={15}/>
          <input ref={inputRef} type="search" value={query} placeholder="按群名筛选" aria-label="按群名筛选对查群组"
            autoComplete="off" spellCheck={false} onChange={event => setQuery(event.currentTarget.value)}/>
          {query && <button type="button" className="ccp-search-clear" aria-label="清除群名筛选" title="清除筛选" onClick={clear}>
            <Icon name="close" size={13}/>
          </button>}
        </div>
        {normalized ? (
          matches.length > 0 ? (
            <div className="ccp-group-blocks">
              <div className="ccp-group-block">
                <p className="ccp-group-label">筛选结果 <span className="ccp-label-count">{matches.length}</span></p>
                <div className="ccp-group-list" role="radiogroup" aria-label="筛选后的对查群组">{options([...recent, ...others], true)}</div>
              </div>
            </div>
          ) : (
            <div className="ccp-empty">
              <span className="ccp-empty-icon"><Icon name="search" size={18}/></span>
              <strong>没有匹配的群组</strong>
              <p>没有群名包含“{query.trim()}”。</p>
              <button type="button" className="ccp-btn" onClick={clear}>清除筛选</button>
            </div>
          )
        ) : (
          <div className="ccp-group-blocks" role="radiogroup" aria-label="对查群组">
            {recent.length > 0 && <div className="ccp-group-block">
              <p className="ccp-group-label">最近分组 <span className="ccp-label-count">{recent.length}</span></p>
              <div className="ccp-group-list">{options(recent, false)}</div>
            </div>}
            {others.length > 0 && <div className="ccp-group-block">
              <p className="ccp-group-label">{recent.length > 0 ? '其他群组' : '全部群组'} <span className="ccp-label-count">{others.length}</span></p>
              <div className="ccp-group-list">{options(others, false)}</div>
            </div>}
          </div>
        )}
      </>}
    </section>
    <p className="ccp-inline-note"><Icon name="info" size={14}/><span>查找目标群全部已收录视频。优先使用缓存，权限允许时按需补齐封面，不下载视频。媒体 ID 匹配不受阈值影响。</span></p>
  </>;
}

function SelectionFooterContent({ threshold, onThreshold, selectedTitle, canStart, onStart }: {
  threshold: number; onThreshold: (value: number) => void; selectedTitle: string; canStart: boolean; onStart: () => void;
}) {
  const id = useId();
  const value = thresholdValue(threshold);
  const style: RangeStyle = { '--ccp-fill': `${((value - 80) / 20) * 100}%` };
  return <>
    <div className="ccp-slider">
      <div className="ccp-slider-head">
        <label htmlFor={id}>封面相似度阈值</label>
        <output htmlFor={id} className="ccp-range-value">{value}%</output>
      </div>
      <input id={id} className="ccp-range" type="range" min={80} max={100} step={1} value={value} style={style}
        aria-valuetext={`${value}%`} title="数值越高，封面匹配越严格"
        onChange={event => onThreshold(Math.min(100, Math.max(80, Math.round(event.currentTarget.valueAsNumber))))}/>
      <div className="ccp-slider-scale" aria-hidden="true"><span>80 宽松</span><span>100 严格</span></div>
    </div>
    <div className="ccp-start-row">
      <p className="ccp-start-label">{canStart ? <>已选：<strong title={selectedTitle}>{selectedTitle}</strong></> : '请先选择一个群组'}</p>
      <button type="button" className="ccp-btn ccp-btn-primary ccp-btn-start" disabled={!canStart} onClick={onStart}>
        <Icon name="scan" size={15}/>开始对查
      </button>
    </div>
  </>;
}

function ProgressCard({ targetTitle, targetIsOriginal, state, hitCount }: {
  targetTitle: string; targetIsOriginal: boolean; state: ScanState; hitCount: number;
}) {
  const { phase } = state;
  if (phase === 'error') return null;
  const checked = count(state.checked);
  const total = count(state.total);
  const processed = count(state.processed);
  const candidates = count(state.candidates);
  const missing = count(state.missing);
  const blocked = count(state.blocked);
  const blockedKnown = typeof state.blocked === 'number' && Number.isFinite(state.blocked) && state.blocked >= 0;
  let title = '';
  let detail = '';
  let pct: number | null = null;
  if (phase === 'idle') {
    title = '等待开始对查';
    detail = '目标群组已选定，准备读取本地索引。';
  } else if (phase === 'index') {
    title = '正在索引候选资源';
    detail = total > 0 ? `已检查 ${checked} / ${total} 项` : `已检查 ${checked} 项`;
    pct = total > 0 ? Math.min(100, (checked / total) * 100) : null;
  } else if (phase === 'covers') {
    title = '正在比对封面';
    detail = candidates > 0 ? `已比对 ${processed} / ${candidates} 项` : '正在准备候选封面…';
    pct = candidates > 0 ? Math.min(100, (processed / candidates) * 100) : null;
  } else {
    title = '对查完成';
    detail = `发现 ${hitCount} 项重复或相似资源`;
    pct = 100;
  }
  const active = phase === 'idle' || phase === 'index' || phase === 'covers';
  const showIndex = (phase === 'index' || phase === 'done') && total > 0;
  const showCovers = phase === 'covers' || phase === 'done';
  const showMissing = missing > 0 && (phase === 'covers' || phase === 'done');
  const showBlocked = blockedKnown && phase !== 'idle';
  const hasStats = showIndex || showCovers || showMissing || showBlocked;
  return <section className="ccp-scan" data-phase={phase} aria-label="对查进度" aria-busy={active || undefined}>
    <div className="ccp-scan-target">
      <span className="ccp-eyebrow">对查群组</span>
      <strong title={targetTitle}>{targetTitle}</strong>
      {targetIsOriginal && <span className="ccp-tag ccp-tag-origin">原群</span>}
    </div>
    <div className="ccp-scan-head">
      <span className="ccp-scan-icon" data-active={active ? 'true' : undefined}><Icon name={phase === 'done' ? 'check' : 'scan'} size={17}/></span>
      <div className="ccp-scan-copy"><strong>{title}</strong><span>{detail}</span></div>
      {pct !== null && <span className="ccp-scan-pct" aria-hidden="true">{Math.round(pct)}%</span>}
    </div>
    <div className="ccp-progress" role="progressbar" aria-label={title} aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={pct === null ? undefined : Math.round(pct)}
      aria-valuetext={pct === null ? detail : `${Math.round(pct)}%，${detail}`}
      data-indeterminate={pct === null ? 'true' : undefined}>
      <span style={pct === null ? undefined : { width: `${pct}%` }}/>
    </div>
    {hasStats && <div className="ccp-scan-stats">
      {showIndex && <span className="ccp-stat">索引检查 <b>{checked}</b> / {total} 项</span>}
      {showCovers && <span className="ccp-stat">封面比对 <b>{processed}</b> / {candidates} 项</span>}
      {showMissing && <span className="ccp-stat" data-tone="warn">{state.sourceMissing ? '未比对' : '缺封面'} <b>{missing}</b> 项</span>}
      {showBlocked && <span className="ccp-stat">已跳过屏蔽 <b>{blocked}</b> 项</span>}
    </div>}
  </section>;
}

function ErrorCard({ error }: { error?: string }) {
  return <div className="ccp-alert" role="alert">
    <span className="ccp-alert-icon" aria-hidden="true"><Icon name="alert" size={17}/></span>
    <div>
      <strong>对查未能完成</strong>
      <p>{error?.trim() || '对查过程中发生错误，请返回群组选择后重试。'}</p>
    </div>
  </div>;
}

function ScanNotices({ state }: { state: ScanState }) {
  const { phase } = state;
  const missing = count(state.missing);
  const blocked = count(state.blocked);
  const items: { tone: 'warn' | 'info' | 'neutral'; icon: IconName; text: string }[] = [];
  if (!state.complete) {
    items.push({ tone: 'warn', icon: 'info', text: '历史索引尚未收全，结果只覆盖已收录资源，可能不完整。' });
  }
  if (phase !== 'idle' && blocked > 0) {
    items.push({ tone: 'neutral', icon: 'info', text: `已跳过屏蔽 ${blocked} 项，这些资源不参与本次对查。` });
  }
  if (phase === 'covers' || phase === 'done' || (phase === 'error' && state.sourceMissing)) {
    if (state.sourceMissing) {
      items.push({ tone: 'warn', icon: 'alert', text: `原视频缺少可用封面，${missing} 项仅核对了媒体 ID。播放中或权限受限时，可稍后重试。` });
    } else if (missing > 0 && phase !== 'error') {
      items.push({ tone: 'warn', icon: 'alert', text: `有 ${missing} 项缺少可用封面，仅核对了媒体 ID。播放中或权限受限时，可稍后重试。` });
    }
  }
  if (!items.length) return null;
  return <ul className="ccp-notices" aria-label="对查提示">
    {items.map((item, index) => <li key={index} className="ccp-notice" data-tone={item.tone}>
      <Icon name={item.icon} size={14}/><span>{item.text}</span>
    </li>)}
  </ul>;
}

function groupHits(hits: Hit[], groups: GroupMeta[], sourcePeer: string | undefined, target: string) {
  const meta = new Map<string, GroupMeta>();
  const metaOrder = new Map<string, number>();
  groups.forEach((group, index) => {
    if (!meta.has(group.peer)) {
      meta.set(group.peer, group);
      metaOrder.set(group.peer, index);
    }
  });
  const map = new Map<string, HitGroup>();
  hits.forEach((hit, order) => {
    const peer = hit.row.peer ?? '';
    let section = map.get(peer);
    if (!section) {
      const info = meta.get(peer);
      section = {
        peer,
        title: info ? groupName(info) : hit.row.sourceTitle?.trim() || (peer ? `群组 ${peer}` : '未知群组'),
        original: !!sourcePeer && peer === sourcePeer,
        hits: [],
      };
      map.set(peer, section);
    }
    section.hits.push({ hit, order, peer });
  });
  const sections = [...map.values()];
  sections.sort((a, b) => {
    if (a.peer === target && b.peer !== target) return -1;
    if (b.peer === target && a.peer !== target) return 1;
    const ai = metaOrder.get(a.peer);
    const bi = metaOrder.get(b.peer);
    if (ai !== undefined && bi !== undefined) return ai - bi;
    if (ai !== undefined) return -1;
    if (bi !== undefined) return 1;
    return 0;
  });
  const compare = (a: FlatHit, b: FlatHit) => {
    const as = scoreValue(a.hit.score);
    const bs = scoreValue(b.hit.score);
    if (as === null || bs === null) {
      if (as === null && bs !== null) return -1;
      if (as !== null && bs === null) return 1;
      return a.order - b.order;
    }
    if (as !== bs) return bs - as;
    return a.order - b.order;
  };
  for (const section of sections) section.hits.sort(compare);
  return { sections, flat: sections.flatMap(section => section.hits) };
}

function HitItem({ hit, index, onPlay, canPlay, onLocate }: {
  hit: Hit; index: number; onPlay: PanelProps['onPlay']; canPlay: PanelProps['canPlay']; onLocate: PanelProps['onLocate'];
}) {
  const { row, score } = hit;
  const [copy, setCopy] = useState<'idle' | 'busy' | 'ok' | 'error'>('idle');
  const timer = useRef<number | undefined>(undefined);
  const alive = useRef(true);
  useEffect(() => () => {
    alive.current = false;
    window.clearTimeout(timer.current);
  }, []);
  const shownScore = scoreValue(score);
  const link = messageLink(row);
  const playable = canPlay(row);
  const title = rowTitle(row);
  const style: IndexStyle = { '--ccp-delay': `${(index % PAGE_SIZE) * 18}ms` };
  async function copyLink() {
    if (!link || copy === 'busy') return;
    setCopy('busy');
    let result: 'ok' | 'error' = 'ok';
    try { await navigator.clipboard.writeText(link); }
    catch { result = 'error'; }
    if (!alive.current) return;
    setCopy(result);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopy('idle'), result === 'ok' ? 2200 : 3600);
  }
  return <li className="ccp-hit" style={style}>
    <MediaCover row={row}/>
    <div className="ccp-hit-body">
      <div className="ccp-hit-top">
        {shownScore === null
          ? <span className="ccp-score ccp-score-exact">确认重复</span>
          : <span className="ccp-score ccp-score-cover" title="封面相似度百分数">封面相似 <strong>{scoreText(shownScore)}%</strong></span>}
        {row.message_id != null && <span className="ccp-msg" title={`消息 #${row.message_id}`}>#{row.message_id}</span>}
      </div>
      <h4 className="ccp-hit-title" title={title}>{title}</h4>
      <RowMeta row={row}/>
    </div>
    <div className="ccp-hit-actions">
      <button type="button" className="ccp-btn ccp-btn-sm ccp-btn-play" disabled={!playable}
        title={playable ? '播放此资源' : '当前资源不可播放'} onClick={() => onPlay(row)}>
        <Icon name="play" size={12}/>播放
      </button>
      <button type="button" className="ccp-btn ccp-btn-sm" title="定位到原消息" onClick={() => onLocate(row)}>
        <Icon name="locate" size={13}/>定位到消息
      </button>
      <button type="button" className="ccp-btn ccp-btn-sm ccp-btn-copy" data-state={copy === 'idle' ? undefined : copy}
        disabled={!link || copy === 'busy'} title={!link ? '无法生成该消息的链接' : '复制消息链接'} onClick={() => void copyLink()}>
        <Icon name={copy === 'ok' ? 'check' : 'link'} size={13}/>{copy === 'busy' ? '复制中…' : copy === 'ok' ? '已复制' : '复制链接'}
      </button>
    </div>
    {copy === 'ok' && <p className="ccp-hit-feedback" role="status">消息链接已复制。</p>}
    {copy === 'error' && <p className="ccp-hit-feedback" role="alert">复制失败，请检查剪贴板权限。</p>}
  </li>;
}

function ScanBody({ source, sourceTitle, groups, target, targetTitle, state, onPlay, canPlay, onLocate, sourceRevision }: {
  source: PanelProps['source']; sourceTitle: string; groups: GroupMeta[]; target: string; targetTitle: string; state: ScanState;
  onPlay: PanelProps['onPlay']; canPlay: PanelProps['canPlay']; onLocate: PanelProps['onLocate']; sourceRevision: number;
}) {
  const hits = state.hits;
  const grouped = useMemo(() => groupHits(hits, groups, source.peer, target), [hits, groups, source.peer, target]);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const visible = grouped.flat.slice(0, limit);
  const remaining = grouped.flat.length - visible.length;
  const visibleByPeer = new Map<string, { item: FlatHit; index: number }[]>();
  visible.forEach((item, index) => {
    const list = visibleByPeer.get(item.peer);
    if (list) list.push({ item, index });
    else visibleByPeer.set(item.peer, [{ item, index }]);
  });
  const { phase } = state;
  const limited = !state.complete || count(state.missing) > 0 || count(state.blocked) > 0 || !!state.sourceMissing;
  return <>
    <SourceCard source={source} sourceTitle={sourceTitle} groups={groups} refreshKey={`source-${sourceRevision}`} compact sourceMissing={state.sourceMissing}/>
    {phase === 'error'
      ? <ErrorCard error={state.error}/>
      : <ProgressCard targetTitle={targetTitle} targetIsOriginal={!!source.peer && target === source.peer} state={state} hitCount={hits.length}/>}
    <ScanNotices state={state}/>
    {phase === 'error' && hits.length > 0 && <p className="ccp-notice ccp-partial" role="status">
      <Icon name="alert" size={14}/><span>对查已中断，以下为中断前发现的 {hits.length} 项，结果可能不完整。</span>
    </p>}
    {grouped.flat.length > 0 ? (
      <section className="ccp-results" aria-label="分组结果">
        <div className="ccp-results-head">
          <h3 className="ccp-results-title">分组结果</h3>
          <span className="ccp-results-meta">共 {grouped.flat.length} 项 · {grouped.sections.length} 组</span>
        </div>
        <div className="ccp-result-groups">
          {grouped.sections.map(section => {
            const items = visibleByPeer.get(section.peer);
            if (!items?.length) return null;
            return <section className="ccp-result-group" key={section.peer} aria-label={`${section.title}，${section.hits.length} 项`}>
              <div className="ccp-group-head">
                <Icon name="group" size={14}/>
                <strong title={section.title}>{section.title}</strong>
                {section.original && <span className="ccp-tag ccp-tag-origin">原群</span>}
                <span className="ccp-group-count">{section.hits.length} 项</span>
              </div>
              <ul className="ccp-hits">
                {items.map(({ item, index }) => <HitItem key={`${item.peer}:${item.hit.row.message_id ?? ''}:${item.hit.row.catalog?.item ?? ''}:${item.hit.row.localId ?? ''}:${item.hit.row.media_id ?? ''}:${item.order}`}
                  hit={item.hit} index={index} onPlay={onPlay} canPlay={canPlay} onLocate={onLocate}/>)}
              </ul>
            </section>;
          })}
        </div>
        {remaining > 0 && <button type="button" className="ccp-btn ccp-more" onClick={() => setLimit(current => current + PAGE_STEP)}>
          再显示 {Math.min(PAGE_STEP, remaining)} 项<span>剩余 {remaining} 项</span>
        </button>}
      </section>
    ) : phase === 'done' ? (
      <div className="ccp-empty" data-tone="done">
        <span className="ccp-empty-icon"><Icon name="check" size={18}/></span>
        <strong>在已比对范围内未发现重复项</strong>
        <p>{limited ? '受上方提示限制，结果可能仍有未覆盖或未比对的资源。' : '该群已收录资源中没有确认重复，也没有达到当前阈值的相似封面。'}</p>
      </div>
    ) : phase === 'error' ? null : (
      <div className="ccp-waiting">
        <span className="ccp-wait-icon" aria-hidden="true"><Icon name="scan" size={16}/></span>
        <span>{phase === 'idle' ? '对查准备中，命中项会显示在这里。' : '正在查找重复项，命中后会实时显示在这里。'}</span>
      </div>
    )}
  </>;
}

function ScanFooterContent({ phase, onBack }: { phase: Phase; onBack: () => void }) {
  const running = phase === 'idle' || phase === 'index' || phase === 'covers';
  const hint = running ? '可继续滚动浏览或使用播放器，对查不会中断。' : phase === 'error' ? '本次对查已中断，可返回后重新开始。' : '仅供核对，不会修改或删除资源。';
  return <>
    <p className="ccp-foot-hint">{hint}</p>
    <button type="button" className="ccp-btn ccp-btn-back" title={running ? '停止当前对查并返回群组选择' : '返回群组选择'} onClick={onBack}>
      <Icon name="back" size={14}/>{running ? '取消对查' : '返回选择'}
    </button>
  </>;
}

export default function CrossCheckPanel({ source, sourceTitle, groups, target, threshold, onThreshold, onStart, onBack, onClose, onPlay, canPlay, onLocate, state }: PanelProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [selectedPeer, setSelectedPeer] = useState(target ?? '');
  const [sourceRevision, setSourceRevision] = useState(0);
  const titleId = useId();
  const contentId = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  const savedScroll = useRef(0);
  const previousTarget = useRef(target);
  const doneKey = target && state.phase === 'done' ? target : '';
  const previousDone = useRef('');

  useEffect(() => {
    if (target) setSelectedPeer(target);
  }, [target]);

  // Entering "done" remounts the source cover once so an image that failed while
  // covers were being processed gets another chance to read the local cache.
  useEffect(() => {
    if (!doneKey) { previousDone.current = ''; return; }
    if (previousDone.current !== doneKey) {
      previousDone.current = doneKey;
      setSourceRevision(value => value + 1);
    }
  }, [doneKey]);

  useEffect(() => {
    if (previousTarget.current === target) return;
    previousTarget.current = target;
    savedScroll.current = 0;
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [target]);

  useLayoutEffect(() => {
    if (!collapsed && bodyRef.current) bodyRef.current.scrollTop = savedScroll.current;
  }, [collapsed]);

  const selectedValid = selectedPeer !== '' && groups.some(group => group.peer === selectedPeer);
  const selectedTitle = groups.find(group => group.peer === selectedPeer)?.title?.trim() || selectedPeer;
  const targetInfo = target ? groups.find(group => group.peer === target) : undefined;
  const targetTitle = target ? targetInfo?.title?.trim() || targetInfo?.peer || target : '';
  const subtitle = target ? `${targetTitle || '目标群组'} · ${PHASE_LABEL[state.phase]}` : `源群：${sourceTitle?.trim() || '未标注'}`;

  function toggleCollapsed() {
    if (!collapsed && bodyRef.current) savedScroll.current = bodyRef.current.scrollTop;
    setCollapsed(value => !value);
  }

  function start() {
    if (selectedValid) onStart(selectedPeer);
  }

  if (typeof document === 'undefined') return null;

  return createPortal(
    <section className="ccp-panel" role="dialog" aria-modal="false" aria-labelledby={titleId}
      data-collapsed={collapsed ? 'true' : 'false'} data-view={target ? 'scan' : 'select'} data-phase={state.phase}>
      <div className="ccp-head">
        <span className="ccp-mark" aria-hidden="true"><Icon name="scan" size={17}/></span>
        <div className="ccp-head-text">
          <h2 className="ccp-title" id={titleId}>跨群对查</h2>
          <p className="ccp-subtitle" title={subtitle}>{subtitle}</p>
        </div>
        <div className="ccp-head-actions">
          <button type="button" className="ccp-icon-btn ccp-toggle" aria-expanded={!collapsed} aria-controls={contentId}
            aria-label={collapsed ? '展开对查面板' : '折叠对查面板'} title={collapsed ? '展开面板' : '折叠面板'} onClick={toggleCollapsed}>
            <span className="ccp-chevron"><Icon name="chevron" size={16}/></span>
          </button>
          <button type="button" className="ccp-icon-btn ccp-close" aria-label="关闭对查面板" title="关闭" onClick={onClose}>
            <Icon name="close" size={16}/>
          </button>
        </div>
      </div>
      <div className="ccp-content" id={contentId} hidden={collapsed}>
        <div className="ccp-body" ref={bodyRef}>
          {target ? (
            <ScanBody key={target} source={source} sourceTitle={sourceTitle} groups={groups} target={target} targetTitle={targetTitle}
              state={state} onPlay={onPlay} canPlay={canPlay} onLocate={onLocate} sourceRevision={sourceRevision}/>
          ) : (
            <SelectionBody source={source} sourceTitle={sourceTitle} groups={groups} selectedPeer={selectedPeer}
              onSelect={setSelectedPeer} refreshKey={`source-${sourceRevision}`}/>
          )}
        </div>
        <div className="ccp-foot" data-mode={target ? 'scan' : 'select'}>
          {target
            ? <ScanFooterContent phase={state.phase} onBack={onBack}/>
            : <SelectionFooterContent threshold={threshold} onThreshold={onThreshold} selectedTitle={selectedTitle} canStart={selectedValid} onStart={start}/>}
        </div>
      </div>
    </section>,
    document.body,
  );
}
