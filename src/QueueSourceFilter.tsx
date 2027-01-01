import {useId} from 'react';
import './QueueOrigin.css';

export type QueueOrigin = 'manual' | 'history' | 'subscription' | 'bot' | 'legacy';
export type QueueOriginFilter = QueueOrigin | 'all';

/** Display order of task origins; legacy stays last because it is the fallback for old rows. */
export const QUEUE_ORIGINS: readonly QueueOrigin[] = ['manual', 'history', 'subscription', 'bot', 'legacy'];

type OriginMeta = {label: string; description: string};

export const ORIGIN_META: Record<QueueOrigin, OriginMeta> = {
  manual: {label: '手动', description: '手动提交：链接预览、群组媒体选择或播放器下载'},
  history: {label: '历史', description: '历史批量下载'},
  subscription: {label: '订阅', description: '订阅自动发现；授权、空位、额度与目标磁盘空间复核通过后自动开始下载'},
  bot: {label: 'Bot', description: '私人 Bot 提交'},
  legacy: {label: '旧记录', description: '旧版本记录，来源未标记；不会由订阅自动开始下载'},
};

/** Unknown or missing origins from old rows are shown as legacy, never dropped. */
export function normalizeOrigin(value: unknown): QueueOrigin {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return (QUEUE_ORIGINS as readonly string[]).includes(text) ? (text as QueueOrigin) : 'legacy';
}

export function originMeta(value: unknown) {
  return ORIGIN_META[normalizeOrigin(value)];
}

export function originLabel(value: unknown) {
  return originMeta(value).label;
}

export type OriginCounts = Record<QueueOriginFilter, number>;

type Props = {
  value: QueueOriginFilter;
  counts: OriginCounts;
  onChange: (value: QueueOriginFilter) => void;
};

/**
 * 来源筛选（与状态标签、搜索组合为 AND）。计数基于当前状态与搜索范围，
 * 未选择来源时各来源计数之和等于“全部来源”。
 */
export default function QueueSourceFilter({value, counts, onChange}: Props) {
  const labelId = useId();
  return <div className="qc-sources" role="group" aria-labelledby={labelId}>
    <span className="qc-sources-label" id={labelId}>来源</span>
    <div className="qc-source-chips">
      <button
        type="button"
        className="qc-source-chip"
        data-origin="all"
        aria-pressed={value === 'all'}
        title="显示全部来源的任务"
        onClick={() => onChange('all')}>
        <span className="qc-source-name">全部来源</span>
        <span className="qc-source-count">{counts.all}</span>
      </button>
      {QUEUE_ORIGINS.map(origin => <button
        key={origin}
        type="button"
        className="qc-source-chip"
        data-origin={origin}
        aria-pressed={value === origin}
        title={ORIGIN_META[origin].description}
        onClick={() => onChange(origin)}>
        <span className="qc-source-dot" aria-hidden="true" />
        <span className="qc-source-name">{ORIGIN_META[origin].label}</span>
        <span className="qc-source-count">{counts[origin]}</span>
      </button>)}
    </div>
  </div>;
}
