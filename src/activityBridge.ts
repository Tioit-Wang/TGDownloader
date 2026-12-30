import {invoke} from '@tauri-apps/api/core';
import type {ActivityControlRequest, ActivityLoadContext, ActivityKind, UnifiedActivity} from './SyncCenter';

// T3g 原生活动桥（v1.1/process/T3g/BRIDGE.md）：
// - snapshot: {account, root, generation, action:'snapshot', kind:null, id:null}
// - pause/resume: {account, root, generation, action, kind, id}
// 只转发真实 IPC 返回值，不制造进度、不乐观切换。账号/代次/序号仍由
// SyncCenter.parseFeed 统一校验并显示脱敏错误；这里仅补全可推导的显示字段。

const CONTROLLED_KINDS: ReadonlySet<ActivityKind> = new Set<ActivityKind>(['dedup', 'migration']);

function normalizeEntry(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const entry = raw as Record<string, unknown>;
  const kind = entry.kind;
  if (typeof kind !== 'string' || !CONTROLLED_KINDS.has(kind as ActivityKind)) return entry;
  const paused = entry.paused === true;
  const next: Record<string, unknown> = {...entry};
  if (typeof next.label !== 'string' || !next.label.trim()) {
    next.label = kind === 'dedup' ? '查重扫描' : '缓存迁移';
  }
  if (next.unit === undefined || next.unit === null) {
    next.unit = kind === 'dedup' ? 'file' : 'byte';
  }
  if (!Array.isArray(next.allowed)) {
    next.allowed = paused ? ['resume'] : ['pause'];
  }
  return next;
}

function normalizeFeed(raw: unknown): UnifiedActivity {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw as UnifiedActivity;
  const record = raw as Record<string, unknown>;
  const account = typeof record.account === 'number' && Number.isSafeInteger(record.account)
    ? String(record.account)
    : record.account;
  const entries = Array.isArray(record.entries) ? record.entries.map(normalizeEntry) : record.entries;
  return {
    ...record,
    account: account as string,
    generation: record.generation as number,
    entries: entries as UnifiedActivity['entries'],
  };
}

export async function loadBackgroundActivity(context: ActivityLoadContext): Promise<UnifiedActivity> {
  const {account, root, generation} = context;
  const raw = await invoke<unknown>('background_activity', {
    account,
    root,
    generation,
    action: 'snapshot',
    kind: null,
    id: null,
  });
  return normalizeFeed(raw);
}

export async function controlBackgroundActivity(request: ActivityControlRequest): Promise<UnifiedActivity> {
  const {account, root, generation, action, kind, id} = request;
  if (action !== 'pause' && action !== 'resume') throw Error('不支持的活动控制');
  if (!kind || !id) throw Error('缺少活动标识');
  const raw = await invoke<unknown>('background_activity', {
    account,
    root,
    generation,
    action,
    kind,
    id,
  });
  return normalizeFeed(raw);
}
