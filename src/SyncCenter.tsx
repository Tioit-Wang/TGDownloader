import {useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties} from 'react';
import {invoke} from '@tauri-apps/api/core';
import './SyncCenter.css';

/* ---------------------------------------------------------------------------
 * 同步中心（T3e）与统一后台活动（T3g）
 * 只读/控制原生 IPC，不在前端发明进度或成功状态。展开面板固定在触发按钮上方，
 * 不修改群列表 DOM、滚动位置或当前群。
 * ------------------------------------------------------------------------- */

export type SyncAction = 'snapshot' | 'pause' | 'resume' | 'prioritize' | 'pauseAll' | 'resumeAll';

export type SyncGroup = {
  peer: string;
  name: string;
  indexed: number;
  covers: number;
  total: number | null;
  estimate: boolean;
  stage: string;
  paused: boolean;
  reason: string | null;
  reasons?: string[];
  priority: boolean;
};

export type SyncSnapshot = {
  account: string;
  generation: number;
  sequence: number;
  paused: boolean;
  groups: SyncGroup[];
  downloadBps: number;
  playbackBps: number | null;
  backgroundBps: number | null;
};

export type ActivityReasonKind = 'network' | 'platform' | 'disk' | 'playback' | 'manual' | 'other';
export type ActivityKind = 'download' | 'playback' | 'sync' | 'subscription' | 'review' | 'dedup' | 'migration' | 'other';
export type ActivityUnit = 'task' | 'file' | 'item' | 'byte';

export type ActivityReason = {kind: ActivityReasonKind; text: string};

export type ActivityEntry = {
  id: string;
  kind: ActivityKind;
  label: string;
  group?: string | null;
  stage?: string;
  done?: number | null;
  total?: number | null;
  unit?: ActivityUnit;
  paused?: boolean;
  allowed?: ('pause' | 'resume')[];
  reason?: string | null;
  reasonKind?: ActivityReasonKind | null;
  reasons?: ActivityReason[];
  updatedAt?: number | null;
};

export type UnifiedActivity = {
  account: string;
  generation: number;
  sequence?: number;
  sampledAt?: number | null;
  entries: ActivityEntry[];
};

export type ActivityLoadContext = {
  account: string;
  root: string;
  generation: number;
  peer: string | null;
  reason: 'open' | 'refresh' | 'poll' | 'after-control';
};

export type ActivityControlRequest = {
  account: string;
  root: string;
  generation: number;
  id: string;
  kind: ActivityKind;
  action: 'pause' | 'resume';
};

// 真实活动分类与跳转：分类只由条目 kind 决定，顺序稳定，不随进度刷新跳动。
export type ActivityDestination = 'subscription' | 'review' | 'download' | 'dedup' | 'migration';

export type ActivityCategoryMeta = {
  label: string;
  order: number;
  destination: ActivityDestination | null;
  jumpLabel: string;
  jumpHint: string;
};

export const ACTIVITY_CATEGORIES: Record<ActivityKind, ActivityCategoryMeta> = {
  dedup: {label: '查重', order: 10, destination: 'dedup', jumpLabel: '查看查重', jumpHint: '打开媒体库查重'},
  migration: {label: '迁移', order: 20, destination: 'migration', jumpLabel: '查看迁移', jumpHint: '打开 设置 › 媒体目录 的缓存迁移'},
  subscription: {label: '订阅', order: 30, destination: 'subscription', jumpLabel: '查看订阅', jumpHint: '打开 设置 › 下载规则'},
  review: {label: '待确认', order: 40, destination: 'review', jumpLabel: '查看待确认', jumpHint: '打开 下载队列 › 待确认'},
  download: {label: '下载', order: 50, destination: 'download', jumpLabel: '查看下载', jumpHint: '打开 下载队列'},
  sync: {label: '同步', order: 60, destination: null, jumpLabel: '', jumpHint: ''},
  playback: {label: '播放', order: 70, destination: null, jumpLabel: '', jumpHint: ''},
  other: {label: '其他', order: 80, destination: null, jumpLabel: '', jumpHint: ''},
};

export function activityCategory(kind: ActivityKind): ActivityCategoryMeta {
  return ACTIVITY_CATEGORIES[kind] ?? ACTIVITY_CATEGORIES.other;
}

export type SyncCenterProps = {
  account: string;
  root: string;
  generation: number;
  settings: () => void;
  currentPeer?: string | null;
  active?: boolean;
  refreshMs?: number;
  staleAfterMs?: number;
  activityPollMs?: number;
  loadActivity?: (context: ActivityLoadContext) => Promise<UnifiedActivity | null | void>;
  controlActivity?: (request: ActivityControlRequest) => Promise<UnifiedActivity | null | void>;
  onJump?: (destination: ActivityDestination, entry: ActivityEntry) => void;
};

type RejectCode = 'invalid' | 'foreign' | 'stale';
class SyncReject extends Error {
  code: RejectCode;
  constructor(code: RejectCode) {
    super(code);
    this.code = code;
  }
}

const STAGE_LABEL: Record<string, string> = {
  pending: '待同步',
  first: '首批索引',
  safe: '稳定补全',
  history: '历史补齐',
  complete: '已收全',
};

const QUEUE_STATE_LABEL: Record<string, string> = {
  downloading: '下载中',
  waiting: '等待中',
  cooldown: '冷却中',
  paused: '已暂停',
  failed: '失败',
  skipped: '已跳过',
  completed: '已完成',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function nonNegativeOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function formatCount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  const text = String(Math.floor(value));
  return text.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value < 1024) return `${Math.floor(value)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let amount = value / 1024;
  let index = 0;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index++;
  }
  return `${amount >= 100 ? amount.toFixed(0) : amount.toFixed(1)} ${units[index]}`;
}

function formatRate(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return '—';
  const rounded = Math.floor(value);
  if (rounded === 0) return '0 B/s';
  if (rounded < 1024) return `${rounded} B/s`;
  const units = ['KB/s', 'MB/s', 'GB/s', 'TB/s'];
  let amount = rounded / 1024;
  let index = 0;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index++;
  }
  return `${amount >= 100 ? amount.toFixed(0) : amount.toFixed(1)} ${units[index]}`;
}

function formatRateShort(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) return '—';
  const rounded = Math.floor(value);
  if (rounded === 0) return '0B/s';
  if (rounded < 100) return `${rounded}B/s`;
  const units = ['K/s', 'M/s', 'G/s', 'T/s'];
  let amount = rounded / 1024;
  let index = 0;
  while (amount >= 1024 && index < units.length - 1) {
    amount /= 1024;
    index++;
  }
  return `${amount >= 100 ? amount.toFixed(0) : amount.toFixed(1)}${units[index]}`;
}

function formatClock(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function inferReasonKind(text: string): ActivityReasonKind {
  if (/平台|冷却|FLOOD|限流/i.test(text)) return 'platform';
  if (/磁盘|空间|卷|目录失效|存储|reserve/i.test(text)) return 'disk';
  if (/播放|观看|让路|观看优先/i.test(text)) return 'playback';
  if (/网络|连接|断网|离线|超时|重连/i.test(text)) return 'network';
  if (/手动|用户暂停|已暂停|暂停/i.test(text)) return 'manual';
  return 'other';
}

function normalizeReasonKind(value: unknown): ActivityReasonKind {
  return value === 'network' || value === 'platform' || value === 'disk' || value === 'playback' || value === 'manual' || value === 'other'
    ? value
    : 'other';
}

function normalizeKind(value: unknown): ActivityKind {
  return value === 'download' || value === 'playback' || value === 'sync' || value === 'subscription' || value === 'review' || value === 'dedup' || value === 'migration' || value === 'other'
    ? value
    : 'other';
}

function normalizeUnit(value: unknown): ActivityUnit {
  return value === 'task' || value === 'file' || value === 'item' || value === 'byte' ? value : 'item';
}

function hasBlockingReason(reason: string | null): boolean {
  return !!reason && /冷却|等待|空间|磁盘|让路|网络|不足|失效|受限|暂停/.test(reason);
}

function parseSnapshot(raw: unknown): SyncSnapshot {
  if (!isRecord(raw)
    || typeof raw.account !== 'string'
    || typeof raw.generation !== 'number' || !Number.isFinite(raw.generation)
    || typeof raw.sequence !== 'number' || !Number.isFinite(raw.sequence)
    || typeof raw.paused !== 'boolean'
    || !Array.isArray(raw.groups)) {
    throw new SyncReject('invalid');
  }
  const seen = new Set<string>();
  const groups: SyncGroup[] = [];
  for (const item of raw.groups) {
    if (!isRecord(item) || typeof item.peer !== 'string' || !item.peer) continue;
    if (seen.has(item.peer)) continue;
    seen.add(item.peer);
    groups.push({
      peer: item.peer,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.peer,
      indexed: nonNegative(item.indexed),
      covers: nonNegative(item.covers),
      total: nonNegativeOrNull(item.total),
      estimate: item.estimate === true,
      stage: typeof item.stage === 'string' && item.stage.trim() ? item.stage.trim() : 'unknown',
      paused: item.paused === true,
      reason: typeof item.reason === 'string' && item.reason.trim() ? item.reason.trim() : null,
      reasons: Array.isArray(item.reasons) ? item.reasons.filter((r): r is string => typeof r === 'string' && !!r.trim()) : [],
      priority: item.priority === true,
    });
  }
  return {
    account: raw.account,
    generation: raw.generation,
    sequence: raw.sequence,
    paused: raw.paused,
    groups,
    downloadBps: nonNegative(raw.downloadBps),
    playbackBps: raw.playbackBps === null || raw.playbackBps === undefined ? null : nonNegative(raw.playbackBps),
    backgroundBps: raw.backgroundBps === null || raw.backgroundBps === undefined ? null : nonNegative(raw.backgroundBps),
  };
}

function parseActivityEntry(raw: unknown): ActivityEntry | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id.trim() || typeof raw.label !== 'string' || !raw.label.trim()) return null;
  const reasons: ActivityReason[] = [];
  if (Array.isArray(raw.reasons)) {
    for (const item of raw.reasons) {
      if (isRecord(item) && typeof item.text === 'string' && item.text.trim()) {
        reasons.push({kind: normalizeReasonKind(item.kind), text: item.text.trim()});
      }
    }
  }
  const reason = typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim() : null;
  if (!reasons.length && reason) {
    reasons.push({kind: raw.reasonKind ? normalizeReasonKind(raw.reasonKind) : inferReasonKind(reason), text: reason});
  }
  const paused = raw.paused === true;
  const allowed: ('pause' | 'resume')[] = [];
  if (Array.isArray(raw.allowed)) {
    for (const item of raw.allowed) {
      if ((item === 'pause' || item === 'resume') && !allowed.includes(item)) allowed.push(item);
    }
  }
  return {
    id: raw.id.trim(),
    kind: normalizeKind(raw.kind),
    label: raw.label.trim(),
    group: typeof raw.group === 'string' && raw.group.trim() ? raw.group.trim() : null,
    stage: typeof raw.stage === 'string' && raw.stage.trim() ? raw.stage.trim() : undefined,
    done: nonNegativeOrNull(raw.done),
    total: nonNegativeOrNull(raw.total),
    unit: normalizeUnit(raw.unit),
    paused,
    allowed,
    reason,
    reasonKind: reason ? normalizeReasonKind(raw.reasonKind) : null,
    reasons,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : null,
  };
}

function parseFeed(raw: unknown, account: string, generation: number): UnifiedActivity {
  if (!isRecord(raw)) throw new SyncReject('invalid');
  if (raw.account !== account || raw.generation !== generation) throw new SyncReject('foreign');
  if (!Array.isArray(raw.entries)) throw new SyncReject('invalid');
  const seen = new Set<string>();
  const entries: ActivityEntry[] = [];
  for (const item of raw.entries) {
    const entry = parseActivityEntry(item);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
  }
  const sequence = typeof raw.sequence === 'number' && Number.isFinite(raw.sequence) && raw.sequence >= 0 ? raw.sequence : undefined;
  const sampledAt = typeof raw.sampledAt === 'number' && Number.isFinite(raw.sampledAt) ? raw.sampledAt : null;
  return {account, generation, ...(sequence === undefined ? {} : {sequence}), sampledAt, entries};
}

type Progress =
  | {kind: 'unknown'; total: null; pct: null; width: 0; label: ''}
  | {kind: 'estimate' | 'known' | 'complete'; total: number; pct: number; width: number; label: string};

function progressOf(indexed: number, total: number | null, estimate: boolean): Progress {
  if (total === null || !Number.isFinite(total) || total <= 0) {
    return {kind: 'unknown', total: null, pct: null, width: 0, label: ''};
  }
  const ratio = indexed / total;
  const width = Math.min(100, Math.max(0, ratio * 100));
  if (ratio >= 1) {
    return estimate
      ? {kind: 'estimate', total, pct: 100, width, label: '约 100%'}
      : {kind: 'complete', total, pct: 100, width: 100, label: '100%'};
  }
  const pct = Math.max(0, Math.min(99, Math.floor(ratio * 100)));
  return estimate
    ? {kind: 'estimate', total, pct, width, label: `约 ${pct}%`}
    : {kind: 'known', total, pct, width, label: `${pct}%`};
}

function dedupeReasons(reasons: ActivityReason[]): ActivityReason[] {
  const seen = new Set<string>();
  const out: ActivityReason[] = [];
  for (const reason of reasons) {
    const key = `${reason.kind}\u0000${reason.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(reason);
  }
  return out;
}

function entryReasons(entry: ActivityEntry): ActivityReason[] {
  const reasons: ActivityReason[] = [];
  if (entry.reasons?.length) reasons.push(...entry.reasons);
  if (!reasons.length && entry.reason) {
    reasons.push({kind: entry.reasonKind ?? inferReasonKind(entry.reason), text: entry.reason});
  }
  if (entry.paused && !reasons.some(reason => reason.kind === 'manual')) {
    reasons.push({kind: 'manual', text: '手动暂停'});
  }
  return dedupeReasons(reasons);
}

function groupReasons(group: SyncGroup): ActivityReason[] {
  const reasons: ActivityReason[] = [];
  if (group.paused) reasons.push({kind: 'manual', text: '手动暂停'});
  for (const text of group.reasons?.length ? group.reasons : group.reason ? [group.reason] : []) {
    if (group.paused && text === '本群已暂停') continue;
    reasons.push({kind: inferReasonKind(text), text});
  }
  return dedupeReasons(reasons);
}

function amountText(value: number, unit: ActivityUnit): string {
  if (unit === 'byte') return formatBytes(value);
  if (unit === 'file') return `${formatCount(value)} 个文件`;
  if (unit === 'task') return `${formatCount(value)} 项任务`;
  return `${formatCount(value)} 项`;
}

function buildBuiltinEntries(discovery: unknown, review: unknown, queue: unknown, now: number): ActivityEntry[] {
  const entries: ActivityEntry[] = [];

  if (isRecord(queue) && Array.isArray(queue.rows)) {
    const rows = queue.rows.filter(isRecord);
    const counts: Record<string, number> = {};
    for (const row of rows) {
      if (typeof row.state === 'string') counts[row.state] = (counts[row.state] ?? 0) + 1;
    }
    const active = (counts.downloading ?? 0) + (counts.waiting ?? 0) + (counts.cooldown ?? 0) + (counts.paused ?? 0);
    if (active > 0 || (counts.failed ?? 0) > 0 || (counts.skipped ?? 0) > 0) {
      const reasons: ActivityReason[] = [];
      for (const row of rows) {
        const state = typeof row.state === 'string' ? row.state : '';
        if (!['downloading', 'waiting', 'cooldown', 'paused', 'failed', 'skipped'].includes(state)) continue;
        if (row.spaceBlocked === true) reasons.push({kind: 'disk', text: '磁盘空间不足'});
        if (row.userBlocked === true) reasons.push({kind: 'manual', text: '手动暂停'});
        if (state === 'cooldown' && !(typeof row.reason === 'string' && row.reason.trim())) {
          reasons.push({kind: 'other', text: '等待重试'});
        }
        if (typeof row.reason === 'string' && row.reason.trim()) {
          reasons.push({kind: inferReasonKind(row.reason), text: row.reason.trim()});
        }
        if (state === 'paused' && row.userBlocked !== true && !(typeof row.reason === 'string' && row.reason.trim())) {
          reasons.push({kind: 'manual', text: '手动暂停'});
        }
      }
      const summary = ['downloading', 'waiting', 'cooldown', 'paused', 'failed', 'skipped']
        .filter(key => (counts[key] ?? 0) > 0)
        .map(key => `${QUEUE_STATE_LABEL[key]} ${counts[key]}`)
        .join(' · ');
      entries.push({
        id: 'download-queue',
        kind: 'download',
        label: '正式下载队列',
        stage: summary || `已处理 ${formatCount(active)} 项任务`,
        done: null,
        total: null,
        unit: 'task',
        paused: false,
        allowed: [],
        reasons: dedupeReasons(reasons),
        updatedAt: now,
      });
    }
  }

  if (isRecord(discovery) && isRecord(discovery.totals)) {
    const totals = discovery.totals;
    const discovered = nonNegative(totals.discovered);
    const matched = nonNegative(totals.matched);
    const completed = nonNegative(totals.completed);
    const waiting = nonNegative(totals.waiting);
    const duplicate = nonNegative(totals.duplicate);
    const reviewCount = nonNegative(totals.review);
    const failed = nonNegative(totals.failed);
    if (discovered > 0 || matched > 0 || completed > 0 || waiting > 0 || failed > 0) {
      const parts = [`发现 ${formatCount(discovered)}`, `匹配 ${formatCount(matched)}`, `完成 ${formatCount(completed)}`];
      if (waiting) parts.push(`等待 ${formatCount(waiting)}`);
      if (duplicate) parts.push(`重复 ${formatCount(duplicate)}`);
      if (reviewCount) parts.push(`待确认 ${formatCount(reviewCount)}`);
      if (failed) parts.push(`失败 ${formatCount(failed)}`);
      entries.push({
        id: 'subscription-activity',
        kind: 'subscription',
        label: '订阅活动',
        stage: parts.join(' · '),
        done: completed,
        total: matched > 0 ? matched : discovered > 0 ? discovered : null,
        unit: 'item',
        paused: false,
        allowed: [],
        reasons: [],
        updatedAt: now,
      });
    }
  }

  if (isRecord(review) && Array.isArray(review.items) && review.items.length > 0) {
    const count = review.items.length;
    entries.push({
      id: 'subscription-review',
      kind: 'review',
      label: '待确认项',
      stage: `${formatCount(count)} 项疑似重复等待人工决定`,
      done: null,
      total: null,
      unit: 'item',
      paused: false,
      allowed: [],
      reasons: [{kind: 'other', text: '在待确认面板处理，不会自动覆盖文件'}],
      updatedAt: now,
    });
  }

  return entries;
}

type ViewState = {
  key: string;
  snapshot: SyncSnapshot | null;
  receivedAt: number;
  error: string;
  notice: string;
  fetching: boolean;
  pending: {action: SyncAction; peer: string | null} | null;
  feed: UnifiedActivity | null;
  feedReceivedAt: number;
  feedError: string;
  supplement: ActivityEntry[];
  activityPending: {id: string; action: 'pause' | 'resume'} | null;
};

function freshView(key: string, fetching = false): ViewState {
  return {
    key,
    snapshot: null,
    receivedAt: 0,
    error: '',
    notice: '',
    fetching,
    pending: null,
    feed: null,
    feedReceivedAt: 0,
    feedError: '',
    supplement: [],
    activityPending: null,
  };
}

function actionNotice(action: SyncAction, groupName: string | null): string {
  if (action === 'pause') return `已暂停「${groupName ?? '该群'}」的后台同步`;
  if (action === 'resume') return `已继续「${groupName ?? '该群'}」的后台同步`;
  if (action === 'prioritize') return `已优先同步「${groupName ?? '该群'}」，仅调整同步顺序`;
  if (action === 'pauseAll') return '已全部暂停同步；单群暂停与等待原因保持不变';
  if (action === 'resumeAll') return '已恢复全部同步；原有单群暂停与等待原因保留';
  return '';
}

function IconSync() {
  return <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" focusable="false">
    <path d="M3.4 7.8A7 7 0 0 1 15.9 6l.7.9M16.6 12.2A7 7 0 0 1 4.1 14l-.7-.9" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/>
    <path d="M16.6 3.8V6.9h-3.1M3.4 16.2v-3.1h3.1" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}

function IconChevron({open}: {open: boolean}) {
  return <svg className="sc-chevron" data-open={open} viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
    <path d="M3.5 6.2 8 10.4l4.5-4.2" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}

function IconRefresh() {
  return <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" focusable="false">
    <path d="M13.1 8a5.1 5.1 0 1 1-1.5-3.6M13.4 2.8v3h-3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}

function IconClose() {
  return <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
    <path d="M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/>
  </svg>;
}

function IconArrow() {
  return <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
    <path d="M3 8h9.5M9 4.4 12.6 8 9 11.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>;
}

function IconAlert() {
  return <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
    <path d="M8 2.3 14 13H2L8 2.3Z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>
    <path d="M8 6.2v3.2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
    <circle cx="8" cy="11.2" r=".8" fill="currentColor"/>
  </svg>;
}

function ReasonChips({reasons, compact = false}: {reasons: ActivityReason[]; compact?: boolean}) {
  if (!reasons.length) return null;
  return <div className={`sc-reasons${compact ? ' sc-reasons-compact' : ''}`}>
    {reasons.map((reason, index) => <span key={`${reason.kind}-${index}-${reason.text}`} className="sc-reason" data-reason-kind={reason.kind}>
      <i aria-hidden="true" />{reason.text}
    </span>)}
  </div>;
}

function ActivityCard({entry, index, pending, controlDisabled, controlReady, onAction, onJump}: {
  entry: ActivityEntry;
  index: number;
  pending: {id: string; action: 'pause' | 'resume'} | null;
  controlDisabled: boolean;
  controlReady: boolean;
  onAction: (entry: ActivityEntry, action: 'pause' | 'resume') => void;
  onJump?: (destination: ActivityDestination, entry: ActivityEntry) => void;
}) {
  const meta = activityCategory(entry.kind);
  const reasons = entryReasons(entry);
  const unit = entry.unit ?? 'item';
  const done = entry.done ?? null;
  const total = entry.total ?? null;
  const known = done !== null && total !== null && total > 0;
  const width = known ? Math.min(100, Math.max(0, (done! / total!) * 100)) : 0;
  const percent = known ? Math.min(100, Math.max(0, Math.floor((done! / total!) * 100))) : null;
  const doneText = done !== null ? amountText(done, unit) : null;
  const totalText = total !== null ? amountText(total, unit) : null;
  const allowed = entry.allowed ?? [];
  const action: 'pause' | 'resume' | null = entry.paused && allowed.includes('resume') ? 'resume' : !entry.paused && allowed.includes('pause') ? 'pause' : null;
  const pendingAction = pending?.id === entry.id ? pending.action : null;
  const paused = entry.paused === true;
  const destination = meta.destination;
  const canJump = !!onJump && destination !== null;

  return <article className="sc-activity-item" data-activity-id={entry.id} data-kind={entry.kind} data-category={meta.label} data-paused={paused}
    data-destination={destination ?? undefined} style={{'--sc-i': index} as CSSProperties}>
    <header className="sc-activity-head">
      <div className="sc-activity-title">
        <span className="sc-kind" data-kind={entry.kind}>{meta.label}</span>
        <b>{entry.label}</b>
        {entry.group && <span className="sc-group-chip"><bdi>{entry.group}</bdi></span>}
      </div>
      {entry.stage && <span className="sc-activity-stage">{entry.stage}</span>}
    </header>
    {(done !== null || total !== null) && <div className="sc-activity-progress">
      {known ? <>
        <div className="sc-bar sc-bar-info" role="progressbar" aria-label={`${entry.label} 进度`} aria-valuemin={0} aria-valuemax={total!} aria-valuenow={Math.min(done!, total!)} aria-valuetext={`${doneText} / ${totalText}`}>
          <i style={{width: `${width}%`}} />
        </div>
        <span className="sc-activity-count">{doneText} / {totalText}{percent !== null ? ` · ${percent}%` : ''}</span>
      </> : <span className="sc-activity-count sc-unknown-count">{doneText ? `已处理 ${doneText}` : '总量统计中，仅显示已处理量'}</span>}
    </div>}
    <ReasonChips reasons={reasons} compact />
    {(action || canJump) && <div className="sc-activity-actions">
      {canJump && destination && <button type="button" className="sc-jump" data-destination={destination}
        title={meta.jumpHint} onClick={() => onJump!(destination, entry)}>
        {meta.jumpLabel}<IconArrow />
      </button>}
      {action && <button type="button" className="sc-btn sc-btn-small" disabled={controlDisabled || !controlReady || pending !== null}
        title={controlReady ? (action === 'pause' ? `暂停${entry.label}` : `恢复${entry.label}`) : '活动控制尚未接线'}
        onClick={() => onAction(entry, action)}>
        {pendingAction === action ? '确认中…' : action === 'pause' ? '暂停' : '恢复'}
      </button>}
    </div>}
  </article>;
}

export default function SyncCenter({
  account,
  root,
  generation,
  settings,
  currentPeer = null,
  active = true,
  refreshMs = 2000,
  staleAfterMs = 6000,
  activityPollMs,
  loadActivity,
  controlActivity,
  onJump,
}: SyncCenterProps) {
  const baseId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const titleId = `sc-title-${baseId}`;
  const panelId = `sc-panel-${baseId}`;
  const currentKey = `${account}\u0000${root}\u0000${generation}`;
  const ready = !!account.trim() && !!root.trim() && Number.isSafeInteger(generation) && generation > 0;
  const effectiveActivityPollMs = activityPollMs ?? (refreshMs > 0 ? Math.max(4000, refreshMs * 2) : 0);

  const [view, setView] = useState<ViewState>(() => freshView(currentKey, ready && active));
  const shown = view.key === currentKey ? view : freshView(currentKey, ready && active);
  const [open, setOpen] = useState(false);
  const [nowTs, setNowTs] = useState(() => Date.now());
  const [refreshTick, setRefreshTick] = useState(0);

  const keyRef = useRef(currentKey);
  keyRef.current = currentKey;
  const aliveRef = useRef(true);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const lastSequenceRef = useRef(-1);
  const lastFeedSequenceRef = useRef(-1);
  const actingRef = useRef(false);
  const activityActingRef = useRef(false);
  const restoreOnCloseRef = useRef(false);
  const feedTokenRef = useRef(0);
  const supplementTokenRef = useRef(0);
  const loadActivityRef = useRef(loadActivity);
  loadActivityRef.current = loadActivity;
  const controlActivityRef = useRef(controlActivity);
  controlActivityRef.current = controlActivity;
  const hasLoadActivity = !!loadActivity;

  const applyInScope = useCallback((key: string, update: (previous: ViewState) => ViewState) => {
    setView(previous => {
      if (keyRef.current !== key) return previous;
      const base = previous.key === key ? previous : freshView(key);
      return update(base);
    });
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  // Scope change: never expose stale account/root/generation data, and ignore
  // responses that were started under the previous scope.
  useLayoutEffect(() => {
    setView(freshView(currentKey, ready && active));
    setOpen(false);
    lastSequenceRef.current = -1;
    lastFeedSequenceRef.current = -1;
    actingRef.current = false;
    activityActingRef.current = false;
    restoreOnCloseRef.current = false;
    feedTokenRef.current++;
    supplementTokenRef.current++;
  }, [currentKey]);

  // Clear peer-scoped activity rows before loading the newly selected group.
  const lastPeerRef = useRef(currentPeer ?? null);
  useLayoutEffect(() => {
    const peer = currentPeer ?? null;
    if (lastPeerRef.current === peer) return;
    lastPeerRef.current = peer;
    const key = keyRef.current;
    setView(previous => previous.key === key ? {...previous, feed: null, feedError: ''} : previous);
  }, [currentPeer]);

  // Clock for rate-sample expiry and freshness text.
  useEffect(() => {
    if (!shown.snapshot) return;
    setNowTs(Date.now());
    const timer = window.setInterval(() => setNowTs(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [shown.snapshot, shown.receivedAt]);

  const loadFeedNow = useCallback(async (reason: ActivityLoadContext['reason'], key: string): Promise<UnifiedActivity | null> => {
    const loader = loadActivityRef.current;
    if (!loader) return null;
    const raw = await loader({account, root, generation, peer: currentPeer ?? null, reason});
    if (keyRef.current !== key || !aliveRef.current) return null;
    if (raw === null || raw === undefined) return null;
    const feed = parseFeed(raw, account, generation);
    if (feed.sequence !== undefined && feed.sequence < lastFeedSequenceRef.current) throw new SyncReject('stale');
    return feed;
  }, [account, root, generation, currentPeer]);

  // Main sync_center polling (serial, visibility-aware, cancelled on scope change).
  useEffect(() => {
    if (!ready || !active) return;
    const key = currentKey;
    let cancelled = false;
    let running = false;
    let pendingKick = false;
    let timer: number | undefined;

    const request = async (initial: boolean, manual = false) => {
      if (cancelled || running) return;
      running = true;
      if (initial || manual) {
        applyInScope(key, previous => ({...previous, fetching: true, ...(manual ? {notice: '', error: ''} : {})}));
      }
      try {
        const raw = await invoke<unknown>('sync_center', {account, root, generation, action: 'snapshot', peer: null});
        if (cancelled || keyRef.current !== key || !aliveRef.current) return;
        const snapshot = parseSnapshot(raw);
        if (snapshot.account !== account || snapshot.generation !== generation) throw new SyncReject('foreign');
        if (snapshot.sequence < lastSequenceRef.current) {
          applyInScope(key, previous => ({...previous, fetching: false}));
          return;
        }
        lastSequenceRef.current = snapshot.sequence;
        applyInScope(key, previous => ({
          ...previous,
          snapshot,
          receivedAt: Date.now(),
          error: '',
          fetching: false,
        }));
      } catch (error) {
        if (cancelled || keyRef.current !== key || !aliveRef.current) return;
        const message = error instanceof SyncReject && error.code === 'foreign'
          ? '收到其他账号或会话的状态，已忽略。'
          : error instanceof SyncReject && error.code === 'stale'
            ? '同步状态已更新，本次旧快照未采用。'
            : '无法读取同步状态，请检查连接后重试。';
        applyInScope(key, previous => ({...previous, fetching: false, error: message}));
      } finally {
        running = false;
        if (!cancelled && !document.hidden) {
          if (pendingKick) {
            pendingKick = false;
            void request(false);
          } else if (refreshMs > 0) {
            timer = window.setTimeout(() => void request(false), refreshMs);
          }
        }
      }
    };

    void request(true);
    const onVisibility = () => {
      if (cancelled) return;
      if (document.hidden) {
        if (timer) { window.clearTimeout(timer); timer = undefined; }
        return;
      }
      if (running) { pendingKick = true; return; }
      if (timer) { window.clearTimeout(timer); timer = undefined; }
      void request(false);
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [currentKey, ready, active, refreshMs, refreshTick, account, root, generation, applyInScope]);

  // Optional T3g real activity feed (dedup/migration/subscription/custom).
  useEffect(() => {
    if (!open || !ready || !hasLoadActivity) return;
    const key = currentKey;
    let cancelled = false;
    let running = false;
    let timer: number | undefined;
    const run = async (reason: ActivityLoadContext['reason']) => {
      if (cancelled || running) return;
      running = true;
      const token = ++feedTokenRef.current;
      try {
        const feed = await loadFeedNow(reason, key);
        if (cancelled || token !== feedTokenRef.current || keyRef.current !== key || !aliveRef.current) return;
        if (feed) {
          if (feed.sequence !== undefined) lastFeedSequenceRef.current = feed.sequence;
          applyInScope(key, previous => ({...previous, feed, feedReceivedAt: Date.now(), feedError: ''}));
        }
      } catch (error) {
        if (cancelled || token !== feedTokenRef.current || keyRef.current !== key || !aliveRef.current) return;
        const message = error instanceof SyncReject && error.code === 'foreign'
          ? '后台活动来源与当前账号不匹配，已忽略。'
          : error instanceof SyncReject && error.code === 'stale'
            ? ''
            : '后台活动读取失败，稍后自动重试。';
        applyInScope(key, previous => ({...previous, feedError: message}));
      } finally {
        running = false;
        if (!cancelled && effectiveActivityPollMs > 0) {
          timer = window.setTimeout(() => void run('poll'), effectiveActivityPollMs);
        }
      }
    };
    void run('open');
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      feedTokenRef.current++;
    };
  }, [open, ready, currentKey, currentPeer, hasLoadActivity, effectiveActivityPollMs, refreshTick, applyInScope, loadFeedNow]);

  // Existing read-only contracts supplement the T3g activity list when open.
  useEffect(() => {
    if (!open || !ready) return;
    const key = currentKey;
    let cancelled = false;
    const token = ++supplementTokenRef.current;
    void (async () => {
      const [discovery, review, queue] = await Promise.allSettled([
        invoke<unknown>('discovery_activity', {request: {account, generation, result: 'discovered'}}),
        invoke<unknown>('subscription_review', {account, root, request: null}),
        invoke<unknown>('queue_action', {action: 'list', ids: []}),
      ]);
      if (cancelled || token !== supplementTokenRef.current || keyRef.current !== key || !aliveRef.current) return;
      const entries = buildBuiltinEntries(
        discovery.status === 'fulfilled' ? discovery.value : null,
        review.status === 'fulfilled' ? review.value : null,
        queue.status === 'fulfilled' ? queue.value : null,
        Date.now(),
      );
      applyInScope(key, previous => ({...previous, supplement: entries}));
    })();
    return () => {
      cancelled = true;
      supplementTokenRef.current++;
    };
  }, [open, ready, currentKey, refreshTick, account, root, generation, applyInScope]);

  const snapshot = shown.snapshot;
  const groups = snapshot?.groups ?? [];
  const orderedGroups = useMemo(() => groups
    .map((group, index) => ({group, index}))
    .sort((a, b) => Number(b.group.priority) - Number(a.group.priority) || a.index - b.index)
    .map(item => item.group), [groups]);

  const totalIndexed = useMemo(() => groups.reduce((sum, group) => sum + group.indexed, 0), [groups]);
  const totalCovers = useMemo(() => groups.reduce((sum, group) => sum + group.covers, 0), [groups]);
  const age = snapshot && shown.receivedAt ? Math.max(0, nowTs - shown.receivedAt) : Number.POSITIVE_INFINITY;
  const stale = !!snapshot && age > staleAfterMs;
  const fresh = !!snapshot && !stale;
  const loading = ready && active && !snapshot && !shown.error;
  const completeGroups = groups.filter(group => group.stage === 'complete');
  const allComplete = groups.length > 0 && completeGroups.length === groups.length;
  const workingGroups = groups.filter(group => group.stage !== 'complete' && !group.paused && !snapshot?.paused && !hasBlockingReason(group.reason));
  const pausedGroups = groups.filter(group => group.paused);
  const waitingGroups = groups.filter(group => group.stage !== 'complete' && group.reason);
  const syncingCount = workingGroups.length;

  let statusLabel = '未就绪';
  let statusTone: 'neutral' | 'accent' | 'warn' | 'danger' = 'neutral';
  if (!ready) {
    statusLabel = '未就绪';
  } else if (!snapshot) {
    statusTone = shown.error ? 'danger' : 'neutral';
    statusLabel = shown.error ? '暂不可用' : loading ? '读取中' : '未更新';
  } else if (snapshot.paused) {
    statusLabel = '全部暂停';
    statusTone = 'warn';
  } else if (!groups.length) {
    statusLabel = '空闲';
  } else if (allComplete) {
    statusLabel = '已收全';
    statusTone = 'accent';
  } else if (syncingCount > 0) {
    statusLabel = '同步中';
    statusTone = 'accent';
  } else if (pausedGroups.length > 0) {
    statusLabel = '已暂停';
    statusTone = 'warn';
  } else if (groups.some(group => group.reason)) {
    statusLabel = '等待中';
    statusTone = 'warn';
  } else {
    statusLabel = '空闲';
  }

  let summary = '选择媒体目录后显示同步状态';
  if (ready) {
    if (!snapshot) {
      summary = shown.error ? '暂不可用，点击查看' : loading ? '正在读取活动…' : '等待同步更新';
    } else {
      const counts = `收录 ${formatCount(totalIndexed)} · 封面 ${formatCount(totalCovers)}`;
      if (snapshot.paused) summary = `全部暂停 · ${counts}`;
      else if (!groups.length) summary = '暂无同步群组';
      else if (allComplete) summary = `已收全 · ${counts}`;
      else if (workingGroups.length > 0) summary = `${workingGroups.length} 群同步中 · ${counts}`;
      else if (pausedGroups.length > 0) summary = `${pausedGroups.length} 群已暂停 · ${counts}`;
      else if (waitingGroups.length > 0) summary = `${waitingGroups.length} 群等待中 · ${counts}`;
      else summary = `空闲 · ${counts}`;
    }
  }

  const downloadValue = fresh ? formatRate(snapshot!.downloadBps) : '—';
  const playbackValue = fresh ? formatRate(snapshot!.playbackBps) : '—';
  const backgroundValue = fresh ? formatRate(snapshot!.backgroundBps) : '—';
  const downloadMini = fresh ? formatRateShort(snapshot!.downloadBps) : '—';
  const playbackMini = fresh ? formatRateShort(snapshot!.playbackBps) : '—';
  const backgroundMini = fresh ? formatRateShort(snapshot!.backgroundBps) : '—';
  const rateNote = stale ? '采样过期' : !snapshot ? (loading ? '读取中' : shown.error ? '暂不可用' : '等待更新') : '';
  const downloadSub = rateNote || (snapshot!.downloadBps > 0 ? '下载中' : '空闲');
  const playbackSub = rateNote || (snapshot!.playbackBps === null ? '未在播放' : snapshot!.playbackBps === 0 ? '播放中 · 无新增流量' : '播放中');
  const backgroundSub = rateNote || (snapshot!.backgroundBps === null ? '暂无实测' : snapshot!.backgroundBps === 0 ? '空闲' : '后台任务');

  const currentName = groups.find(group => group.peer === currentPeer)?.name ?? null;
  const currentLabel = currentPeer ? (currentName ?? '当前群未在同步列表') : '未选择当前群';

  const feedEntries = shown.feed?.entries ?? [];
  const activityEntries = useMemo(() => {
    const merged = new Map<string, ActivityEntry>();
    for (const entry of shown.supplement) merged.set(entry.id, entry);
    for (const entry of feedEntries) merged.set(entry.id, entry);
    // 分类固定先查重/迁移，再订阅/待确认/下载；同类保持原顺序，刷新不跳动。
    return Array.from(merged.values())
      .map((entry, index) => ({entry, index, order: activityCategory(entry.kind).order}))
      .sort((a, b) => a.order - b.order || a.index - b.index)
      .map(item => item.entry);
  }, [shown.supplement, feedEntries]);

  const pending = shown.pending;
  const activityPending = shown.activityPending;
  const locked = !!pending || !ready || !snapshot;
  const statusLine = pending ? '正在等待调度确认…' : activityPending ? '正在等待活动控制确认…' : shown.notice;

  const refreshNow = useCallback(() => {
    if (!ready || pending || shown.fetching) return;
    setRefreshTick(value => value + 1);
  }, [ready, pending, shown.fetching]);

  async function act(action: SyncAction, peer: string | null, groupName: string | null) {
    if (actingRef.current || !ready) return;
    const key = currentKey;
    actingRef.current = true;
    applyInScope(key, previous => ({...previous, pending: {action, peer}, error: '', notice: ''}));
    try {
      const raw = await invoke<unknown>('sync_center', {account, root, generation, action, peer});
      if (key !== keyRef.current || !aliveRef.current) return;
      const snapshotNext = parseSnapshot(raw);
      if (snapshotNext.account !== account || snapshotNext.generation !== generation) throw new SyncReject('foreign');
      if (snapshotNext.sequence < lastSequenceRef.current) throw new SyncReject('stale');
      lastSequenceRef.current = snapshotNext.sequence;
      applyInScope(key, previous => ({
        ...previous,
        snapshot: snapshotNext,
        receivedAt: Date.now(),
        pending: null,
        error: '',
        notice: actionNotice(action, groupName),
      }));
    } catch (error) {
      if (key !== keyRef.current || !aliveRef.current) return;
      const message = error instanceof SyncReject && error.code === 'foreign'
        ? '操作未确认：账号或会话已改变。'
        : error instanceof SyncReject && error.code === 'stale'
          ? '操作未确认：状态已变化，请刷新后重试。'
          : '操作未确认，已保留原状态，请重试。';
      applyInScope(key, previous => ({...previous, pending: null, error: message}));
    } finally {
      if (key === keyRef.current) actingRef.current = false;
    }
  }

  async function actActivity(entry: ActivityEntry, action: 'pause' | 'resume') {
    const controller = controlActivityRef.current;
    if (!controller || activityActingRef.current || !ready) return;
    const key = currentKey;
    activityActingRef.current = true;
    applyInScope(key, previous => ({...previous, activityPending: {id: entry.id, action}, error: '', notice: ''}));
    try {
      const result = await controller({account, root, generation, id: entry.id, kind: entry.kind, action});
      if (key !== keyRef.current || !aliveRef.current) return;
      let feed: UnifiedActivity | null = null;
      if (result !== null && result !== undefined) {
        feed = parseFeed(result, account, generation);
      } else if (loadActivityRef.current) {
        feed = await loadFeedNow('after-control', key);
        if (key !== keyRef.current || !aliveRef.current) return;
      }
      if (feed) {
        if (feed.sequence !== undefined && feed.sequence < lastFeedSequenceRef.current) throw new SyncReject('stale');
        if (feed.sequence !== undefined) lastFeedSequenceRef.current = feed.sequence;
        applyInScope(key, previous => ({
          ...previous,
          feed,
          feedReceivedAt: Date.now(),
          activityPending: null,
          error: '',
          notice: action === 'pause' ? `已暂停「${entry.label}」` : `已恢复「${entry.label}」`,
        }));
      } else {
        applyInScope(key, previous => ({
          ...previous,
          activityPending: null,
          error: '',
          notice: action === 'pause' ? `已暂停「${entry.label}」` : `已恢复「${entry.label}」`,
        }));
      }
    } catch (error) {
      if (key !== keyRef.current || !aliveRef.current) return;
      const message = error instanceof SyncReject && error.code === 'foreign'
        ? '活动控制未确认：账号或会话已改变。'
        : error instanceof SyncReject && error.code === 'stale'
          ? '活动控制未确认：状态已变化，请刷新后重试。'
          : '操作未确认，已保留原状态，请重试。';
      applyInScope(key, previous => ({...previous, activityPending: null, error: message}));
    } finally {
      if (key === keyRef.current) activityActingRef.current = false;
    }
  }

  // Anchor the fixed panel above the trigger without touching list layout.
  const positionPanel = useCallback(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!trigger || !panel) return;
    const rect = trigger.getBoundingClientRect();
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 1024;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 768;
    const width = Math.max(0, Math.min(420, viewportWidth - 24));
    const left = Math.min(Math.max(12, rect.left), Math.max(12, viewportWidth - width - 12));
    const spaceAbove = rect.top - 12;
    const spaceBelow = viewportHeight - rect.bottom - 12;
    panel.style.left = `${Math.round(left)}px`;
    panel.style.width = `${Math.round(width)}px`;
    panel.style.top = 'auto';
    panel.style.bottom = 'auto';
    if (spaceAbove >= 200 || spaceAbove >= spaceBelow) {
      const bottom = Math.max(12, viewportHeight - rect.top + 8);
      panel.style.bottom = `${Math.round(bottom)}px`;
      panel.style.maxHeight = `${Math.max(160, Math.min(680, viewportHeight - bottom - 12))}px`;
    } else {
      const top = Math.max(12, rect.bottom + 8);
      panel.style.top = `${Math.round(top)}px`;
      panel.style.maxHeight = `${Math.max(160, Math.min(680, viewportHeight - top - 12))}px`;
    }
    panel.dataset.placed = 'true';
  }, []);

  const closePanel = useCallback((restoreFocus = true) => {
    restoreOnCloseRef.current = restoreFocus;
    setOpen(false);
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      if (restoreOnCloseRef.current) {
        restoreOnCloseRef.current = false;
        triggerRef.current?.focus({preventScroll: true});
      }
      return;
    }
    positionPanel();
    const panel = panelRef.current;
    panel?.focus({preventScroll: true});
    const onResize = () => positionPanel();
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onResize, true);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined' && triggerRef.current) {
      observer = new ResizeObserver(onResize);
      observer.observe(triggerRef.current);
      if (triggerRef.current.parentElement) observer.observe(triggerRef.current.parentElement);
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closePanel(true);
        return;
      }
      if (event.key !== 'Tab' || !panelRef.current) return;
      const items = Array.from(panelRef.current.querySelectorAll<HTMLElement>(
        'button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"])',
      )).filter(element => element.getClientRects().length > 0);
      if (!items.length) {
        event.preventDefault();
        panelRef.current.focus({preventScroll: true});
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const activeElement = document.activeElement;
      if (activeElement === panelRef.current) {
        if (event.shiftKey) {
          event.preventDefault();
          last.focus();
        }
        return;
      }
      if (!panelRef.current.contains(activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      closePanel(false);
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onPointer, true);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onResize, true);
      observer?.disconnect();
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onPointer, true);
    };
  }, [open, positionPanel, closePanel]);

  // 活动来源失败时：无条目显示“暂不可用”，已有条目时在列表下补一行脱敏说明。
  const activityErrorNote = !!shown.feedError;

  return <div className="sync-center" data-open={open} data-ready={ready} data-stale={stale}>
    <button ref={triggerRef} type="button" className="sc-trigger" data-open={open}
      aria-expanded={open} aria-controls={panelId} aria-haspopup="dialog"
      onClick={() => {
        if (open) closePanel(true);
        else setOpen(true);
      }}>
      <span className="sc-trigger-icon" aria-hidden="true"><IconSync /></span>
      <span className="sc-trigger-main">
        <span className="sc-trigger-top">
          <span className="sc-trigger-title">同步中心</span>
          <span className="sc-pill" data-tone={statusTone}><i aria-hidden="true" />{statusLabel}</span>
          <IconChevron open={open} />
        </span>
        <span className="sc-trigger-summary">{summary}</span>
        <span className="sc-mini-rates" aria-label="当前速率">
          <span className="sc-mini-rate" data-kind="download" title={`正式下载 ${downloadValue}`}><small>下载</small><b>{downloadMini}</b></span>
          <span className="sc-mini-rate" data-kind="playback" title={`播放/预览 ${playbackValue}`}><small>播放</small><b>{playbackMini}</b></span>
          <span className="sc-mini-rate" data-kind="background" title={`后台同步 ${backgroundValue}`}><small>后台</small><b>{backgroundMini}</b></span>
        </span>
      </span>
    </button>

    {open && <div ref={panelRef} id={panelId} className="sc-panel" role="dialog" aria-modal="false" aria-labelledby={titleId} tabIndex={-1}>
      <header className="sc-head">
        <div className="sc-head-title">
          <span className="sc-kicker">后台活动</span>
          <h2 id={titleId}>同步中心</h2>
        </div>
        <div className="sc-head-actions">
          <span className="sc-pill" data-tone={statusTone} data-testid="status-pill"><i aria-hidden="true" />{statusLabel}</span>
          <button type="button" className={`sc-icon-btn${shown.fetching ? ' sc-spin' : ''}`} aria-label="刷新同步状态" title="刷新同步状态"
            disabled={!ready || !!pending || shown.fetching} onClick={refreshNow}>
            <IconRefresh />
          </button>
          <button type="button" className="sc-icon-btn" aria-label="关闭同步中心" title="关闭" onClick={() => closePanel(true)}>
            <IconClose />
          </button>
        </div>
      </header>

      <div className="sc-body">
        {snapshot?.paused && <div className="sc-banner sc-banner-paused" data-testid="paused-banner">
          <b>全部同步已暂停</b>
          <span>单群暂停、冷却与等待原因保持不变。</span>
        </div>}

        {shown.error && <div className="sc-alert" role="alert">
          <span className="sc-alert-icon"><IconAlert /></span>
          <span className="sc-alert-text">{shown.error}</span>
          <button type="button" className="sc-btn sc-btn-small" disabled={!ready || shown.fetching || !!pending} onClick={refreshNow}>重试</button>
        </div>}

        <p className="sc-status-line" role="status" aria-live="polite">{statusLine}</p>

        <section className="sc-rates" aria-label="当前速率" data-stale={stale}>
          <div className="sc-rate" data-kind="download" data-stale={stale}>
            <div className="sc-rate-label"><i aria-hidden="true" />正式下载</div>
            <div className="sc-rate-value">{downloadValue}</div>
            <div className="sc-rate-sub">{downloadSub}</div>
          </div>
          <div className="sc-rate" data-kind="playback" data-stale={stale}>
            <div className="sc-rate-label"><i aria-hidden="true" />播放/预览</div>
            <div className="sc-rate-value">{playbackValue}</div>
            <div className="sc-rate-sub">{playbackSub}</div>
          </div>
          <div className="sc-rate" data-kind="background" data-stale={stale}>
            <div className="sc-rate-label"><i aria-hidden="true" />后台同步</div>
            <div className="sc-rate-value">{backgroundValue}</div>
            <div className="sc-rate-sub">{backgroundSub}</div>
          </div>
        </section>
        <p className="sc-window-note">
          {stale ? <>采样已过期 · 上次采样 {formatClock(shown.receivedAt)}；过期样本不显示旧速率。</> :
            snapshot ? <>采样时间 {formatClock(shown.receivedAt)} · 仅统计实际新增网络字节；缓存命中、查重读盘与复制不计入网速。</> :
              <>等待首次采样 · 仅统计实际新增网络字节。</>}
        </p>

        {!ready && <div className="sc-empty" data-testid="empty-not-ready">
          <b>尚未就绪</b>
          <p>选择媒体目录并完成账号核验后，这里会显示同步群组与后台活动。</p>
          <button type="button" className="sc-btn sc-btn-accent" onClick={() => { closePanel(false); settings(); }}>打开同步设置</button>
        </div>}

        {ready && <>
          <section className="sc-stats" aria-label="同步概览">
            <div className="sc-stat" data-stat="groups">
              <span>同步群</span>
              <b>{snapshot ? `${syncingCount} / ${groups.length}` : '—'}</b>
              <small>同步中 / 已跟踪</small>
            </div>
            <div className="sc-stat" data-stat="indexed">
              <span>资源索引</span>
              <b>{snapshot ? formatCount(totalIndexed) : '—'}</b>
              <small>已收录资源</small>
            </div>
            <div className="sc-stat" data-stat="covers">
              <span>预览封面</span>
              <b>{snapshot ? formatCount(totalCovers) : '—'}</b>
              <small>已取封面</small>
            </div>
          </section>
          <p className="sc-count-note">资源索引、预览封面与正式下载分别统计；首屏目标或传输文件数不计作全群资源总量。</p>

          {!snapshot && loading && <div className="sc-skeleton" aria-hidden="true"><i /><i /><i /></div>}
          {!snapshot && !loading && !shown.error && <p className="sc-empty-note">{active ? '等待同步更新…' : '离开群组视图后暂停更新，返回后自动读取。'}</p>}

          {snapshot && <>
            <div className="sc-toolbar">
              <button type="button" className={`sc-btn${snapshot.paused ? ' sc-btn-accent' : ''}`}
                disabled={locked || (groups.length === 0 && !snapshot.paused)}
                onClick={() => {
                  if (snapshot.paused) void act('resumeAll', null, null);
                  else void act('pauseAll', null, null);
                }}>
                {pending?.action === (snapshot.paused ? 'resumeAll' : 'pauseAll') ? '确认中…' : snapshot.paused ? '全部恢复' : '全部暂停'}
              </button>
              <span className="sc-toolbar-note">只影响后台同步与收录，不占用播放与正式下载。</span>
            </div>

            <section className="sc-groups" aria-label="群同步进度">
              <div className="sc-section-head">
                <h3>群同步进度</h3>
                <span className="sc-current" data-testid="current-group">当前群：<b><bdi>{currentLabel}</bdi></b></span>
              </div>
              {orderedGroups.length === 0 && <p className="sc-empty-note">暂无同步中的群组。开启订阅或跟踪群组后，这里会显示每群收录进度。</p>}
              <div className="sc-group-list">
                {orderedGroups.map((group, index) => {
                  const progress = progressOf(group.indexed, group.total, group.estimate);
                  const reasons = groupReasons(group);
                  const isCurrent = currentPeer === group.peer;
                  const pauseAction: 'pause' | 'resume' = group.paused ? 'resume' : 'pause';
                  const pausePending = pending?.peer === group.peer && pending.action === pauseAction;
                  const priorityPending = pending?.peer === group.peer && pending.action === 'prioritize';
                  const unknown = progress.kind === 'unknown';
                  return <article key={group.peer} className="sc-group" data-peer={group.peer}
                    data-paused={group.paused} data-priority={group.priority} data-current={isCurrent}
                    data-estimate={group.estimate} data-progress={progress.kind}
                    style={{'--sc-i': index} as CSSProperties}>
                    <header className="sc-group-head">
                      <div className="sc-group-name">
                        <span className="sc-dot" data-tone={group.paused ? 'warn' : group.stage === 'complete' ? 'accent' : group.reason ? 'warn' : 'accent'} aria-hidden="true" />
                        <b><bdi>{group.name}</bdi></b>
                        {group.priority && <span className="sc-tag sc-tag-priority">优先</span>}
                        {isCurrent && <span className="sc-tag sc-tag-current">当前群</span>}
                      </div>
                      <span className="sc-stage" data-stage={group.stage}>{STAGE_LABEL[group.stage] ?? group.stage}</span>
                    </header>
                    <div className="sc-group-metrics">
                      <span className="sc-metric" data-metric="indexed">收录 <b>{formatCount(group.indexed)}</b></span>
                      {progress.kind === 'unknown'
                        ? <span className="sc-metric sc-metric-unknown" data-metric="total">总量统计中</span>
                        : <span className="sc-metric" data-metric="total">
                            共 {group.estimate ? '约 ' : ''}<b>{formatCount(progress.total)}</b>
                            <span className={`sc-tag ${group.estimate ? 'sc-tag-est' : 'sc-tag-known'}`} data-tag="calibration">{group.estimate ? '估算' : '已校准'}</span>
                          </span>}
                      <span className="sc-metric" data-metric="covers">封面 <b>{formatCount(group.covers)}</b></span>
                    </div>
                    <ReasonChips reasons={reasons} compact />
                    <div className="sc-group-progress">
                      {unknown ? <span className="sc-unknown-note" data-testid="unknown-total">总量统计中 · 仅显示已收录数量</span> : <>
                        <div className={`sc-bar${group.estimate ? ' sc-bar-estimate' : ''}${progress.kind === 'complete' ? ' sc-bar-complete' : ''}`}
                          role="progressbar" aria-label={`${group.name} 收录进度`} aria-valuemin={0}
                          aria-valuemax={progress.total} aria-valuenow={Math.min(group.indexed, progress.total)}
                          aria-valuetext={progress.label}>
                          <i style={{width: `${progress.width}%`}} />
                        </div>
                        <span className="sc-pct" data-testid="progress-label">{progress.label}</span>
                      </>}
                    </div>
                    <footer className="sc-group-actions">
                      <button type="button" className="sc-btn sc-btn-small" disabled={locked || (group.stage === 'complete' && !group.paused) || pending !== null}
                        title={group.paused ? '继续此群后台同步' : '暂停此群后台同步，不中断播放与下载'}
                        onClick={() => void act(pauseAction, group.peer, group.name)}>
                        {pausePending ? '确认中…' : group.paused ? '继续' : '暂停'}
                      </button>
                      <button type="button" className={`sc-btn sc-btn-small${group.priority ? ' sc-btn-on' : ''}`}
                        aria-pressed={group.priority}
                        disabled={locked || group.priority || group.stage === 'complete' || pending !== null}
                        title="只调整同步顺序，不占用播放与正式下载"
                        onClick={() => void act('prioritize', group.peer, group.name)}>
                        {priorityPending ? '确认中…' : group.priority ? '已优先' : '优先'}
                      </button>
                    </footer>
                  </article>;
                })}
              </div>
            </section>

            <section className="sc-activity" aria-label="统一后台活动">
              <div className="sc-section-head">
                <h3>后台活动</h3>
                <span className="sc-section-note">统一活动</span>
              </div>
              {activityEntries.length === 0 && <p className="sc-empty-note">{activityErrorNote ? '后台活动来源暂不可用。' : '当前没有订阅、查重或缓存迁移活动。'}</p>}
              <div className="sc-activity-list">
                {activityEntries.map((entry, index) => <ActivityCard key={entry.id} entry={entry} index={index}
                  pending={activityPending} controlReady={!!controlActivity} controlDisabled={activityPending !== null || !ready}
                  onAction={(target, action) => void actActivity(target, action)}
                  onJump={onJump ? (destination, target) => { closePanel(false); onJump(destination, target); } : undefined} />)}
              </div>
              {activityEntries.length > 0 && activityErrorNote && <p className="sc-activity-note" role="status">{shown.feedError}</p>}
            </section>
          </>}
        </>}
      </div>

      <footer className="sc-foot">
        <button type="button" className="sc-settings" onClick={() => { closePanel(false); settings(); }}>
          <span>同步设置</span><IconArrow />
        </button>
        <span className="sc-foot-hint">订阅规则、限速与缓存</span>
      </footer>
    </div>}
  </div>;
}
