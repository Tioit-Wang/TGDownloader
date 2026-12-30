import type {MutateAction} from './desktop';

export const STATE_LABEL: Record<string, string> = {
  waiting: '等待中',
  downloading: '下载中',
  paused: '已暂停',
  cooldown: '冷却中',
  failed: '失败',
  completed: '已完成',
  removed: '文件已删除',
  cancelled: '已取消',
  skipped: '已跳过',
};
export const STATE_KEYS = ['downloading', 'waiting', 'paused', 'cooldown', 'failed', 'completed', 'removed', 'cancelled', 'skipped'];
export const ACTION_STATES: Record<MutateAction, ReadonlySet<string>> = {
  pause: new Set(['waiting', 'downloading', 'cooldown']),
  resume: new Set(['paused']),
  retry: new Set(['failed', 'skipped']),
  cancel: new Set(['waiting', 'downloading', 'paused', 'cooldown', 'failed', 'skipped']),
  raise: new Set(['waiting', 'paused', 'cooldown']),
};
export function allowsQueueAction(action: MutateAction, job: {state: string; reason?: string | null}) {
  return ACTION_STATES[action].has(job.state) && !(action === 'retry' && job.reason === '远端已删除');
}
export const ACTIONS: {key: MutateAction; label: string; title: string; tone?: 'danger'}[] = [
  {key: 'pause', label: '暂停', title: '暂停所选等待、下载中或冷却中的任务'},
  {key: 'resume', label: '继续', title: '继续所选已暂停任务'},
  {key: 'retry', label: '重试', title: '重试所选失败任务'},
  {key: 'raise', label: '提优先级', title: '提高所选等待、已暂停或冷却任务的优先级'},
  {key: 'cancel', label: '取消', title: '取消所选任务', tone: 'danger'},
];
export const RUNNING_ACTIONS: ReadonlySet<MutateAction> = new Set(['pause', 'cancel']);
export const ACTION_DONE: Record<MutateAction, string> = {
  pause: '已暂停',
  resume: '已继续',
  retry: '已重试',
  cancel: '已取消',
  raise: '已提高优先级',
};

export function stateClassOf(state: string) {
  return STATE_LABEL[state] ? state : 'unknown';
}

export function stateLabelOf(state: string) {
  return STATE_LABEL[state] ?? state;
}

export function stateSummary(rows: readonly {state: string}[]) {
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.state] = (counts[row.state] ?? 0) + 1;
  return STATE_KEYS.filter(key => counts[key]).map(key => `${STATE_LABEL[key]} ${counts[key]}`).join(' · ');
}

export function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

/* ---------- 队列卡片（QD1）：纯数据规则，便于单独核对筛选、显示状态与文案 ---------- */

export type QueueTab = 'all' | 'active' | 'done' | 'issue';

export const QUEUE_TABS: readonly {key: QueueTab; label: string; tone: 'neutral' | 'active' | 'done' | 'issue'}[] = [
  {key: 'all', label: '全部', tone: 'neutral'},
  {key: 'active', label: '进行中', tone: 'active'},
  {key: 'done', label: '已完成', tone: 'done'},
  {key: 'issue', label: '异常', tone: 'issue'},
];

const TAB_STATES: Record<QueueTab, ReadonlySet<string> | null> = {
  all: null,
  active: new Set(['waiting', 'downloading', 'paused', 'cooldown']),
  done: new Set(['completed']),
  issue: new Set(['failed', 'skipped']),
};

/** 卡片上不出现的状态：取消成功和文件已删除的记录都从队列、计数与选择中移除。 */
const HIDDEN_STATES: ReadonlySet<string> = new Set(['cancelled', 'removed']);

/** 这些状态下即使还有迟到的进度更新，也不能把卡片显示成“下载中”（冷却中的重试秒数只显示等待文案）。 */
const BLOCKING_STATES: ReadonlySet<string> = new Set(['paused', 'cooldown', 'cancelled', 'failed', 'completed', 'skipped', 'removed']);

/** 卡片内“就近操作”的按钮顺序；completed 用打开文件夹/删除，不在此表。 */
export const QUICK_ACTIONS: Record<string, readonly MutateAction[]> = {
  waiting: ['pause', 'raise', 'cancel'],
  downloading: ['pause', 'cancel'],
  cooldown: ['pause', 'raise', 'cancel'],
  paused: ['resume', 'raise', 'cancel'],
  failed: ['retry', 'cancel'],
  skipped: ['retry', 'cancel'],
};

export const SKIPPED_HINT = '已跳过：可修复原因后重试，或取消此任务以从队列移除；重新提交来源也可再次入队。';

export function actionMeta(key: MutateAction) {
  const found = ACTIONS.find(action => action.key === key);
  if (!found) throw Error(`未知队列操作：${key}`);
  return found;
}

export function isQueueJobHidden(state: string) {
  return HIDDEN_STATES.has(state);
}

export function matchesQueueTab(state: string, tab: QueueTab) {
  if (HIDDEN_STATES.has(state)) return false;
  const states = TAB_STATES[tab];
  return states ? states.has(state) : true;
}

/** 状态标签计数：全部只统计可见任务（不含 cancelled / removed），其余按分组累加。 */
export function countQueueTabs(rows: readonly {state: string}[]): Record<QueueTab, number> {
  const counts: Record<QueueTab, number> = {all: 0, active: 0, done: 0, issue: 0};
  for (const row of rows) {
    if (HIDDEN_STATES.has(row.state)) continue;
    counts.all++;
    for (const key of ['active', 'done', 'issue'] as const) {
      if (TAB_STATES[key]?.has(row.state)) counts[key]++;
    }
  }
  return counts;
}

/** 卡片显示状态：本次运行已出回执即“已完成”；有实时进度且未被暂停/冷却/失败/完成阻断时为“下载中”。 */
export function displayStateOf(job: {state: string}, active: boolean, receipt: boolean) {
  if (receipt) return 'completed';
  if (active && !BLOCKING_STATES.has(job.state)) return 'downloading';
  return job.state;
}

export function queueSearchTokens(query: string) {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function queueSearchText(
  job: {id: number; path: string; peer: string; message: number; state: string; reason?: string | null},
  displayState: string,
) {
  return `#${job.id} ${job.id} ${job.path} ${job.peer} ${job.message} ${stateLabelOf(displayState)} ${displayState} ${stateLabelOf(job.state)} ${job.state} ${job.reason ?? ''}`.toLowerCase();
}

/** 多个词之间按“同时包含”匹配，大小写不敏感。 */
export function matchesQueueTokens(text: string, tokens: readonly string[]) {
  if (tokens.length === 0) return true;
  const haystack = text.toLowerCase();
  return tokens.every(token => haystack.includes(token));
}

/** 从 Windows 或 POSIX 路径取文件名，仅用于显示；原路径始终保留在 title 与数据中。 */
export function fileNameOf(path: string) {
  const trimmed = path.replace(/[\\/]+$/, '');
  const name = trimmed.split(/[\\/]/).pop();
  return name || path || '未命名文件';
}

/** 与后端 message_url 相同的频道编号推导；不满足时返回 null，不显示“打开原消息”。 */
export function messageChannelOf(peer: string) {
  const id = Number(peer);
  if (!Number.isSafeInteger(id) || id > -1_000_000_000_001) return null;
  const channel = -id - 1_000_000_000_000;
  return channel >= 1 ? channel : null;
}

export function formatAvailableAt(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  return new Date(seconds * 1000).toLocaleString('zh-CN', {month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'});
}

/** 把秒数写成简短中文时长：45 秒 / 3 分 20 秒 / 1 小时 5 分。 */
export function formatSpan(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0 秒';
  const total = Math.round(seconds);
  if (total < 60) return `${total} 秒`;
  if (total < 3600) return `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
  return `${Math.floor(total / 3600)} 小时 ${Math.floor((total % 3600) / 60)} 分`;
}
