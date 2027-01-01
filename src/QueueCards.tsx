import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {desktop, type Job, type MutateAction, type Update} from './desktop';
import {
  ACTIONS,
  allowsQueueAction,
  QUEUE_TABS,
  QUICK_ACTIONS,
  RUNNING_ACTIONS,
  SKIPPED_HINT,
  actionMeta,
  countQueueTabs,
  displayStateOf,
  fileNameOf,
  formatAvailableAt,
  formatBytes,
  formatSpan,
  isQueueJobHidden,
  matchesQueueTab,
  matchesQueueTokens,
  messageChannelOf,
  queueSearchText,
  queueSearchTokens,
  stateClassOf,
  stateLabelOf,
  type QueueTab,
} from './queue';
import QueueSourceFilter, {
  normalizeOrigin,
  originLabel,
  originMeta,
  type OriginCounts,
  type QueueOrigin,
  type QueueOriginFilter,
} from './QueueSourceFilter';
import QueueMedia from './QueueMedia';
import './QueueCards.css';

type QueueJob = Omit<Job, 'dedupMark' | 'origin'> & {
  /* 旧记录可能缺少来源/传输标记；缺省时按 legacy 与“未起传”回退，不丢行。 */
  origin?: string;
  started?: boolean | number | string;
  dedupMark?: boolean | number | string;
  dedup_mark?: boolean | number | string;
  /* 后端补充字段：来源群组标题与内嵌 JPEG 缩略图（裸 base64）；缺失时回退到群编号与现有封面。 */
  groupTitle?: string | null;
  poster?: string | null;
};

function jobStarted(job: Job) {
  const value = (job as QueueJob).started;
  return value === true || value === 1 || value === '1' || value === 'true';
}

function jobDedupMark(job: Job) {
  const raw = job as QueueJob;
  const values = [raw.dedupMark, raw.dedup_mark];
  return values.some(value => value === true || value === 1 || value === '1' || value === 'true');
}

function jobGroupTitle(job: Job) {
  const value = (job as QueueJob).groupTitle;
  return typeof value === 'string' ? value.trim() : '';
}

/** 内嵌 JPEG 缩略图：接受裸 base64（JPEG 以 /9j/ 开头）或 data URL；其它值回退到现有封面。 */
function posterSrcOf(job: Job) {
  const raw = (job as QueueJob).poster;
  if (typeof raw !== 'string') return '';
  const value = raw.trim();
  if (!value) return '';
  if (/^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(value)) {
    return value.replace(/\s+/g, '');
  }
  const compact = value.replace(/\s+/g, '');
  if (compact.length > 32 && /^\/9j\/[A-Za-z0-9+/=]+$/.test(compact)) {
    return `data:image/jpeg;base64,${compact}`;
  }
  return '';
}

/** Source + transfer state are searchable alongside the existing file/path/message text. */
function queueJobText(job: Job, display: string) {
  const origin = normalizeOrigin(job.origin);
  const started = jobStarted(job);
  const dedup = jobDedupMark(job);
  return `${queueSearchText(job, display)} ${origin} ${originLabel(origin)} ${originMeta(origin).description} ${jobGroupTitle(job)} ${started ? '已起传' : '未起传'} ${dedup ? '疑似重复 dedup' : ''}`;
}

/**
 * 后端没有给出 reason 时，用准备阶段说明补齐等待信息；不推断具体调度实现。
 * 订阅项仍需授权、位置、额度与磁盘空间复核；其它来源只提示开始前的核对项。
 */
function queueDispatchNote(origin: QueueOrigin, display: string, started: boolean, reason: string) {
  if (reason || display !== 'waiting') return '';
  if (origin === 'subscription') {
    return started
      ? ''
      : '准备下载：尚未起传，等待有效订阅授权、可用位置、额度与目标卷空间复核通过。';
  }
  const who = origin === 'manual' ? '手动任务' : origin === 'history' ? '历史批量任务' : origin === 'bot' ? 'Bot 任务' : '旧记录';
  return `准备下载：${who}开始前会核对授权、可用位置、额度与目标卷空间。`;
}

export type QueueCardsProps = {
  /** 父级当前下载任务行（原样传入，组件自行隐藏 cancelled / removed）。 */
  jobs: Job[];
  /** 父级选择集合；组件只保留当前筛选与搜索结果内的 id。 */
  selected: Set<number>;
  select: (ids: Set<number>) => void;
  /** busy && !running || acting !== null：所有修改、删除、打开文件夹都要锁定。 */
  locked: boolean;
  /** 任务执行中：仅允许暂停与取消，其余操作保持锁定；后台下载模式下恒为 false。 */
  running: boolean;
  /** 批量与就近操作都传入明确的 id 列表；父级仍会按真实 state 过滤，返回的 changed 可能小于 ids。 */
  act: (action: MutateAction, ids?: number[]) => void;
  /** 只负责调用删除；删除方式已在组件对话框选定。连文件删除的原生二次确认由后端 remove_completed 弹出。 */
  remove: (id: number, file: boolean) => void;
  /** 当前运行中的进度更新（at = 任务 id）。 */
  progress: Update[];
  /** 本次运行已校验的回执（at = 任务 id）。 */
  receipts: Update[];
  /** 当前时间（秒），用于冷却剩余时长。 */
  now: number;
};

type MenuState = {ids: Set<number>; x: number; y: number; trigger: HTMLElement | null; anchorId: number};
type DeleteState = {job: Job; trigger: HTMLElement | null};

type QueueLayout = 'grid' | 'list';
const LAYOUT_KEY = 'tg-queue-layout-v1';

/** 仅记住布局偏好：以状态列表（list）为主视图；存储不可用或异常值一律回落到列表。 */
function readQueueLayout(): QueueLayout {
  try {
    return localStorage.getItem(LAYOUT_KEY) === 'grid' ? 'grid' : 'list';
  } catch {
    return 'list';
  }
}

function rememberQueueLayout(layout: QueueLayout) {
  try {
    localStorage.setItem(LAYOUT_KEY, layout);
  } catch {
    /* 无可用本地存储时仅当前会话生效 */
  }
}

function focusIfConnected(element: HTMLElement | null | undefined) {
  if (!element || !element.isConnected) return;
  try {
    element.focus({preventScroll: true});
  } catch {
    element.focus();
  }
}

function IconSearch() {
  return <svg className="qc-search-icon" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
    <circle cx="7" cy="7" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.6" />
    <path d="M10.4 10.4 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
  </svg>;
}

function IconClose({size = 13}: {size?: number}) {
  return <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
    <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
  </svg>;
}

function IconMore() {
  return <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    <circle cx="3.2" cy="8" r="1.35" fill="currentColor" />
    <circle cx="8" cy="8" r="1.35" fill="currentColor" />
    <circle cx="12.8" cy="8" r="1.35" fill="currentColor" />
  </svg>;
}

function IconLayoutGrid() {
  return <svg className="qc-layout-icon" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
    <rect x="2" y="2" width="5" height="5" rx="1.4" fill="currentColor" />
    <rect x="9" y="2" width="5" height="5" rx="1.4" fill="currentColor" />
    <rect x="2" y="9" width="5" height="5" rx="1.4" fill="currentColor" />
    <rect x="9" y="9" width="5" height="5" rx="1.4" fill="currentColor" />
  </svg>;
}

function IconLayoutList() {
  return <svg className="qc-layout-icon" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
    <circle cx="2.8" cy="4" r="1.3" fill="currentColor" />
    <rect x="5.6" y="3" width="8.4" height="2" rx="1" fill="currentColor" />
    <circle cx="2.8" cy="8" r="1.3" fill="currentColor" />
    <rect x="5.6" y="7" width="8.4" height="2" rx="1" fill="currentColor" />
    <circle cx="2.8" cy="12" r="1.3" fill="currentColor" />
    <rect x="5.6" y="11" width="8.4" height="2" rx="1" fill="currentColor" />
  </svg>;
}

function IconCheck() {
  return <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
    <path d="M3.2 8.4l3 3 6.6-7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

function IconFolder() {
  return <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    <path d="M2 4.2c0-.6.5-1.1 1.1-1.1h3l1.3 1.5h5.5c.6 0 1.1.5 1.1 1.1v6.1c0 .6-.5 1.1-1.1 1.1H3.1c-.6 0-1.1-.5-1.1-1.1V4.2z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
  </svg>;
}

function IconOpen() {
  return <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
    <path d="M9.4 2.4h4.2v4.2M13.6 2.4 7.4 8.6M12 9.4v3.1a1 1 0 0 1-1 1H3.4a1 1 0 0 1-1-1V4.8a1 1 0 0 1 1-1h3.1" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

function IconTrash() {
  return <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
    <path d="M4 6h12M8 6V4.4h4V6M6 6l.8 9.2c.05.6.55 1.05 1.15 1.05h4.1c.6 0 1.1-.45 1.15-1.05L14 6M8.6 9v4.2M11.4 9v4.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

function ActionIcon({action}: {action: MutateAction}) {
  switch (action) {
    case 'pause':
      return <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
        <rect x="4.2" y="3.2" width="2.6" height="9.6" rx="1.1" fill="currentColor" />
        <rect x="9.2" y="3.2" width="2.6" height="9.6" rx="1.1" fill="currentColor" />
      </svg>;
    case 'resume':
      return <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
        <path d="M4.8 3.1v9.8L13 8Z" fill="currentColor" />
      </svg>;
    case 'retry':
      return <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
        <path d="M12.4 8a4.4 4.4 0 1 1-1.35-3.18M12.6 2.8v2.9h-2.9" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      </svg>;
    case 'raise':
      return <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
        <path d="M8 12.6V3.8M4.4 7.4 8 3.8l3.6 3.6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>;
    default:
      return <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
        <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      </svg>;
  }
}

function IconTray() {
  return <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true">
    <path d="M4 13.5 6.2 6.2A1.8 1.8 0 0 1 7.9 5h8.2a1.8 1.8 0 0 1 1.7 1.2L20 13.5v4.3a1.7 1.7 0 0 1-1.7 1.7H5.7A1.7 1.7 0 0 1 4 17.8v-4.3zM4 13.5h4.2l1 1.8h5.6l1-1.8H20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

/**
 * 桌面下载中心任务卡与状态列表（QD1 / T4a S4）。
 * - 以状态列表为主视图：状态标签计数、来源筛选、搜索、右键/Shift+F10 菜单、就近操作、打开文件夹与删除方式选择都在此组件内完成。
 * - 选择、全选、批量操作只作用于当前来源 + 状态标签 + 搜索结果；筛选、来源或搜索变化会立即把隐藏任务移出选择，runAction 还会按当前结果 id 再收口一次。
 * - 卡片展示缩略图（优先内嵌 poster，缺失回退现有封面）、文件名、路径、来源与群组（groupTitle 缺省回退群编号）、起传与疑似重复标记、进度/速率、失败原因及操作。
 * - cancelled / removed 不显示、不计数、不可选；迟到进度不能把暂停/失败/完成的任务显示成下载中。
 * - 删除对话框只选择“仅删记录（默认）”或“同时删本地文件”；后端 remove_completed 负责原生二次确认与文件归属核验。
 * - job.id 是 tasks.rowid（与 queue_rows、media_action、open_message 一致），只有 completed 卡片提供“打开文件夹”。
 * - 接口保持兼容：running 仍按父级传入处理（后台下载模式下恒为 false，任务始终可操作）。
 */
export default function QueueCards({jobs, selected, select, locked, running, act, remove, progress, receipts, now}: QueueCardsProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const allRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDialogElement>(null);
  const deleteRef = useRef<HTMLDialogElement>(null);
  const tabRefs = useRef<Partial<Record<QueueTab, HTMLButtonElement | null>>>({});
  const openingRef = useRef<'folder' | 'open' | null>(null);
  const mountedRef = useRef(true);
  const baseId = useId();

  const [tab, setTab] = useState<QueueTab>('all');
  const [originFilter, setOriginFilter] = useState<QueueOriginFilter>('all');
  const [query, setQuery] = useState('');
  const [layout, setLayout] = useState<QueueLayout>(readQueueLayout);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [deleting, setDeleting] = useState<DeleteState | null>(null);
  const [opening, setOpening] = useState<{id: number; kind: 'folder' | 'open'} | null>(null);
  const [localError, setLocalError] = useState('');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const progressById = useMemo(() => {
    const map = new Map<number, Update>();
    for (const item of progress) map.set(item.at, item);
    return map;
  }, [progress]);

  const receiptById = useMemo(() => {
    const map = new Map<number, Update>();
    for (const item of receipts) map.set(item.at, item);
    return map;
  }, [receipts]);

  const visible = useMemo(() => jobs.filter(job => !isQueueJobHidden(job.state)), [jobs]);
  const tabScoped = useMemo(
    () => originFilter === 'all' ? jobs : jobs.filter(job => normalizeOrigin(job.origin) === originFilter),
    [jobs, originFilter],
  );
  const tabCounts = useMemo(() => countQueueTabs(tabScoped), [tabScoped]);
  const tokens = useMemo(() => queueSearchTokens(query), [query]);

  // 状态标签 + 搜索先取基础范围，来源计数基于该范围，再与来源筛选做 AND。
  const baseResults = useMemo(() => visible.filter(job => {
    if (!matchesQueueTab(job.state, tab)) return false;
    if (tokens.length === 0) return true;
    const display = displayStateOf(job, progressById.has(job.id), receiptById.has(job.id));
    return matchesQueueTokens(queueJobText(job, display), tokens);
  }), [visible, tab, tokens, progressById, receiptById]);

  const originCounts = useMemo(() => {
    const counts: OriginCounts = {all: baseResults.length, manual: 0, history: 0, subscription: 0, bot: 0, legacy: 0};
    for (const job of baseResults) counts[normalizeOrigin(job.origin)]++;
    return counts;
  }, [baseResults]);

  const results = useMemo(
    () => originFilter === 'all' ? baseResults : baseResults.filter(job => normalizeOrigin(job.origin) === originFilter),
    [baseResults, originFilter],
  );

  const resultIds = useMemo(() => results.map(job => job.id), [results]);
  const selectedResults = useMemo(() => results.filter(job => selected.has(job.id)), [results, selected]);
  const selectedCount = selectedResults.length;
  const allSelected = results.length > 0 && selectedCount === results.length;
  const someSelected = selectedCount > 0 && !allSelected;
  const nothingToFilter = visible.length === 0;
  const noMatches = !nothingToFilter && results.length === 0;
  const removeLocked = locked || running;
  const activeTab = QUEUE_TABS.find(item => item.key === tab) ?? QUEUE_TABS[0];
  const activeOrigin = originFilter === 'all' ? null : originMeta(originFilter);

  // 选择只保留在当前结果里：切换状态标签、输入搜索或任务列表刷新时，隐藏任务立即从选择中移除。
  useEffect(() => {
    if (selected.size === 0) return;
    const allowed = new Set(resultIds);
    let dropped = false;
    const next = new Set<number>();
    selected.forEach(id => {
      if (allowed.has(id)) next.add(id);
      else dropped = true;
    });
    if (dropped) select(next);
  }, [selected, resultIds, select]);

  useEffect(() => {
    if (allRef.current) allRef.current.indeterminate = someSelected;
  }, [someSelected]);

  // 过滤或刷新后即使其他选中项还在，菜单也不能转移到另一个锚点。
  useLayoutEffect(() => {
    if (menu && !resultIds.includes(menu.anchorId)) setMenu(null);
  }, [menu, resultIds]);
  useEffect(() => {
    if (deleting && !visible.some(job => job.id === deleting.job.id)) setDeleting(null);
  }, [deleting, visible]);

  // 右键 / Shift+F10 菜单：原生模态 dialog，坐标限制在视口内；关闭后焦点回到触发控件。
  useLayoutEffect(() => {
    const box = menuRef.current;
    if (!menu || !box) return;
    if (!box.open) {
      try {
        box.showModal();
      } catch {
        box.setAttribute('open', '');
      }
    }
    const place = () => {
      const width = box.offsetWidth || 232;
      const height = box.offsetHeight || 200;
      const left = Math.max(6, Math.min(menu.x, window.innerWidth - width - 6));
      const top = Math.max(6, Math.min(menu.y, window.innerHeight - height - 6));
      box.style.left = `${left}px`;
      box.style.top = `${top}px`;
    };
    place();
    window.addEventListener('resize', place);
    box.querySelector<HTMLButtonElement>('button:enabled')?.focus({preventScroll: true});
    return () => {
      window.removeEventListener('resize', place);
      if (box.open) {
        try {
          box.close();
        } catch {
          box.removeAttribute('open');
        }
      }
      focusIfConnected(menu.trigger);
    };
  }, [menu]);

  // 删除方式对话框：默认聚焦“仅删除记录”；锁定背景滚动，关闭后焦点回到触发按钮。
  useLayoutEffect(() => {
    const box = deleteRef.current;
    if (!deleting || !box) return;
    if (!box.open) {
      try {
        box.showModal();
      } catch {
        box.setAttribute('open', '');
      }
    }
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const preferred = box.querySelector<HTMLButtonElement>('[data-qc-default]:enabled') ?? box.querySelector<HTMLButtonElement>('button:enabled');
    preferred?.focus({preventScroll: true});
    return () => {
      document.body.style.overflow = previousOverflow;
      if (box.open) {
        try {
          box.close();
        } catch {
          box.removeAttribute('open');
        }
      }
      focusIfConnected(deleting.trigger);
    };
  }, [deleting]);

  function clearSelection() {
    select(new Set<number>());
  }

  function selectAll(checked: boolean) {
    select(checked ? new Set(resultIds) : new Set<number>());
  }

  function toggleOne(id: number, checked: boolean) {
    const next = new Set(selectedResults.map(job => job.id));
    if (checked) next.add(id);
    else next.delete(id);
    select(next);
  }

  function resetFilters() {
    setTab('all');
    setOriginFilter('all');
    setQuery('');
  }

  // 布局切换只改 ul.qc-list[data-layout]：筛选、选择、卡片 DOM 与封面播放都原地保留。
  function chooseLayout(next: QueueLayout) {
    if (next === layout) return;
    setLayout(next);
    rememberQueueLayout(next);
  }

  function runAction(action: MutateAction, ids: number[], event?: ReactMouseEvent<HTMLButtonElement>) {
    if (ids.length === 0 || locked) return;
    if (running && !RUNNING_ACTIONS.has(action)) return;
    // 严格限定批操作：只提交当前状态 + 来源 + 搜索结果内、且被明确点选/菜单命中的 id。
    const allowed = new Set(resultIds);
    const scoped = Array.from(new Set(ids.filter(id => allowed.has(id))));
    if (scoped.length === 0) return;
    const button = event?.currentTarget;
    const fromKeyboard = event?.detail === 0;
    act(action, scoped);
    if (fromKeyboard && button) {
      // 键盘触发的就近操作把焦点留在卡片复选框上，状态刷新后不会掉到页面主体。
      button.closest<HTMLElement>('.qc-card')?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.focus({preventScroll: true});
    }
  }

  function openMenuForJob(job: Job, trigger: HTMLElement | null, x: number, y: number) {
    const currentSelection = selectedResults.map(item => item.id);
    const ids = selected.has(job.id) && currentSelection.length > 0 ? currentSelection : [job.id];
    if (!selected.has(job.id)) select(new Set([job.id]));
    setMenu({ids: new Set(ids), x, y, trigger, anchorId: job.id});
  }

  function openDelete(job: Job, trigger: HTMLElement | null) {
    if (removeLocked) return;
    setDeleting({job, trigger});
  }

  function chooseRemove(file: boolean) {
    if (!deleting || removeLocked) return;
    const {job} = deleting;
    setDeleting(null);
    remove(job.id, file);
  }

  async function openCompleted(job: Job, kind: 'folder' | 'open') {
    if (openingRef.current || removeLocked) return;
    if (job.state !== 'completed' && !receiptById.has(job.id)) return;
    openingRef.current = kind;
    setOpening({id: job.id, kind});
    setLocalError('');
    try {
      // job.id 为 tasks.rowid；media_action 只对已完成并存在回执的任务定位文件夹或打开文件。
      await desktop.mediaAction(job.id, kind);
    } catch (error) {
      if (mountedRef.current) {
        setLocalError(kind === 'open'
          ? `无法打开任务 #${job.id} 的文件：${String(error)}`
          : `无法打开任务 #${job.id} 的文件夹：${String(error)}`);
      }
    } finally {
      openingRef.current = null;
      if (mountedRef.current) setOpening(null);
    }
  }

  async function openMessage(job: Job) {
    setLocalError('');
    try {
      await desktop.openMessage(job.id);
    } catch (error) {
      if (mountedRef.current) setLocalError(`无法打开任务 #${job.id} 的原消息：${String(error)}`);
    }
  }

  function onTabKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const at = QUEUE_TABS.findIndex(item => item.key === tab);
    let next: number;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = QUEUE_TABS.length - 1;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (at - 1 + QUEUE_TABS.length) % QUEUE_TABS.length;
    else next = (at + 1) % QUEUE_TABS.length;
    const key = QUEUE_TABS[next].key;
    setTab(key);
    tabRefs.current[key]?.focus();
  }

  function onSearchKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape' && query) {
      event.preventDefault();
      event.stopPropagation();
      setQuery('');
    }
  }

  function onRootKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (target.closest?.('dialog')) return;
    const key = event.key;
    const typing = (target instanceof HTMLInputElement && target.type !== 'checkbox') || target instanceof HTMLTextAreaElement || target.isContentEditable;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && key.toLowerCase() === 'a') {
      if (typing || results.length === 0) return;
      event.preventDefault();
      select(new Set(resultIds));
      return;
    }
    if (key === 'Escape') {
      if (typing || selected.size === 0) return;
      event.preventDefault();
      clearSelection();
      return;
    }
    if (typing) return;
    const card = target.closest<HTMLElement>('.qc-card');
    if (!card) return;
    if (key === 'ContextMenu' || (event.shiftKey && key === 'F10')) {
      event.preventDefault();
      const id = Number(card.dataset.id);
      const job = results.find(item => item.id === id);
      const trigger = card.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (!job || !trigger) return;
      const rect = trigger.getBoundingClientRect();
      openMenuForJob(job, trigger, rect.left, rect.bottom + 4);
      return;
    }
    if (!(target instanceof HTMLInputElement) || target.type !== 'checkbox') return;
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key)) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const cards = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('.qc-card') ?? []);
    const index = cards.indexOf(card);
    if (index < 0) return;
    let next: HTMLElement | undefined;
    if (key === 'Home') next = cards[0];
    else if (key === 'End') next = cards[cards.length - 1];
    else if (key === 'ArrowUp' || key === 'ArrowLeft') next = cards[index - 1];
    else next = cards[index + 1];
    next?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.focus();
  }

  function onMenuKeyDown(event: ReactKeyboardEvent<HTMLDialogElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      setMenu(null);
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'));
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = items.length - 1;
    else if (at < 0) next = event.key === 'ArrowUp' ? items.length - 1 : 0;
    else next = (at + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
    items[next]?.focus();
  }

  const menuJobs = menu ? results.filter(job => menu.ids.has(job.id)) : [];
  const menuStates = menuJobs.map(job => ({
    job,
    display: displayStateOf(job, progressById.has(job.id), receiptById.has(job.id)),
  }));
  const menuSingle = menuStates.length === 1 ? menuStates[0] : null;
  const menuBusy = locked || running;
  const deleteJob = deleting ? jobs.find(job => job.id === deleting.job.id) ?? deleting.job : null;

  return <div className="queue-cards" ref={rootRef} onKeyDown={onRootKeyDown}>
    {nothingToFilter ? <div className="queue-empty qc-empty">
      <span className="qc-empty-icon" aria-hidden="true"><IconTray /></span>
      <p className="qc-empty-title">暂无下载任务</p>
      <p className="qc-empty-text">提交的下载任务会保存在这里，重启后仍可继续。</p>
    </div> : <>
      <div className="qc-toolbar">
        <div className="qc-tabs" role="tablist" aria-label="按状态筛选任务" onKeyDown={onTabKeyDown}>
          {QUEUE_TABS.map(item => <button
            key={item.key}
            ref={element => { tabRefs.current[item.key] = element; }}
            type="button"
            role="tab"
            id={`${baseId}-tab-${item.key}`}
            aria-selected={tab === item.key}
            aria-controls={`${baseId}-panel`}
            tabIndex={tab === item.key ? 0 : -1}
            className="qc-tab"
            data-tone={item.tone}
            data-has={tabCounts[item.key] > 0 ? 'true' : 'false'}
            onClick={() => setTab(item.key)}>
            <span className="qc-tab-dot" aria-hidden="true" />
            <span className="qc-tab-label">{item.label}</span>
            <span className="qc-tab-count">{tabCounts[item.key]}</span>
          </button>)}
        </div>
        <div className="qc-search">
          <IconSearch />
          <input
            type="search"
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={onSearchKeyDown}
            placeholder="搜索文件名、路径、#编号、群组或原因"
            aria-label="搜索下载任务"
            autoComplete="off"
            spellCheck={false}
          />
          {query && <button type="button" className="qc-search-clear" aria-label="清空搜索" title="清空搜索" onClick={() => setQuery('')}>
            <IconClose />
          </button>}
        </div>
        <div className="qc-layout" role="group" aria-label="下载布局" title="切换下载任务显示方式">
          <button
            type="button"
            className="qc-layout-btn"
            aria-label="下载网格视图"
            aria-pressed={layout === 'grid'}
            title="卡片视图：封面缩略图与状态概览"
            onClick={() => chooseLayout('grid')}>
            <IconLayoutGrid /><span>网格</span>
          </button>
          <button
            type="button"
            className="qc-layout-btn"
            aria-label="下载列表视图"
            aria-pressed={layout === 'list'}
            title="状态列表：紧凑横排，便于逐条核对进度与操作"
            onClick={() => chooseLayout('list')}>
            <IconLayoutList /><span>列表</span>
          </button>
        </div>
      </div>

      <QueueSourceFilter value={originFilter} counts={originCounts} onChange={setOriginFilter} />

      <div className="qc-batchbar">
        <label className="queue-check qc-check-all" title="全选当前来源、状态标签与搜索结果中的任务">
          <input
            ref={allRef}
            type="checkbox"
            checked={allSelected}
            disabled={results.length === 0}
            onChange={event => selectAll(event.target.checked)}
            aria-label="全选当前结果"
          />
          <span>全选当前结果</span>
        </label>
        <span className="queue-selected qc-selected" data-active={selectedCount > 0 ? 'true' : 'false'}>已选 {selectedCount} 项</span>
        <span className="qc-result" role="status">当前结果 {results.length} 项</span>
        {selectedCount > 0 && <button type="button" className="qc-clear" onClick={clearSelection}>清除选择</button>}
        <div className="queue-batch qc-batch" role="group" aria-label="批量操作所选任务" title="批量操作只提交当前来源、状态与搜索筛选内已勾选且符合状态的任务">
          {ACTIONS.map(action => {
            const targets = selectedResults.filter(job => allowsQueueAction(action.key, job));
            const count = targets.length;
            const blockedByRun = running && !RUNNING_ACTIONS.has(action.key);
            const disabled = locked || blockedByRun || count === 0;
            const title = blockedByRun
              ? `${action.title}（执行中仅支持暂停或取消）`
              : locked
                ? '其他下载操作进行中，请稍候'
                : count === 0
                  ? `${action.title}（先勾选当前结果中可${action.label}的任务）`
                  : action.title;
            return <button
              key={action.key}
              type="button"
              className={`qc-btn qc-batch-btn${action.tone === 'danger' ? ' qc-btn-danger' : ''}`}
              title={title}
              disabled={disabled}
              onClick={event => runAction(action.key, targets.map(job => job.id), event)}>
              {action.label}{count > 0 && <span className="qc-count"> · {count}</span>}
            </button>;
          })}
        </div>
      </div>

      {localError && <div className="queue-error qc-local-error" role="alert">
        <span>{localError}</span>
        <button type="button" className="qc-error-close" onClick={() => setLocalError('')}>关闭</button>
      </div>}

      <div id={`${baseId}-panel`} role="tabpanel" aria-labelledby={`${baseId}-tab-${tab}`} className="qc-panel">
        {noMatches ? <div className="queue-empty qc-empty qc-empty-filter">
          <span className="qc-empty-icon" aria-hidden="true"><IconSearch /></span>
          <p className="qc-empty-title">{query.trim() ? '没有匹配的任务' : activeOrigin ? '没有符合来源与状态的任务' : `“${activeTab.label}”下暂无任务`}</p>
          <p className="qc-empty-text">
            {query.trim()
              ? `没有找到同时匹配“${query.trim()}”${[
                tab !== 'all' ? `且属于“${activeTab.label}”` : '',
                activeOrigin ? `且来源为“${activeOrigin.label}”` : '',
              ].filter(Boolean).join('')}的任务；全部可见任务共 ${visible.length} 项。`
              : activeOrigin
                ? `“${activeTab.label}”下没有来源为“${activeOrigin.label}”的任务；全部可见任务共 ${visible.length} 项。`
                : `其他状态中还有 ${visible.length} 项任务。`}
          </p>
          {(tab !== 'all' || originFilter !== 'all' || query) && <button type="button" className="qc-btn" onClick={resetFilters}>查看全部任务</button>}
        </div> : <ul className="queue-list qc-list" data-layout={layout} aria-label="本机下载任务">
          {results.map((job, index) => {
            const active = progressById.get(job.id);
            const receipt = receiptById.get(job.id);
            const display = displayStateOf(job, Boolean(active), Boolean(receipt));
            const stateClass = stateClassOf(display);
            const checked = selected.has(job.id);
            const reason = job.reason?.trim() ?? '';
            const reasonTone = display === 'failed' ? 'danger' : display === 'skipped' || display === 'paused' ? 'warn' : display === 'cooldown' ? 'info' : 'neutral';
            const origin = normalizeOrigin(job.origin);
            const originInfo = originMeta(origin);
            const started = jobStarted(job);
            const dedupMark = jobDedupMark(job);
            const showStarted = started || display !== 'completed';
            const dispatchNote = queueDispatchNote(origin, display, started, reason);
            const channel = messageChannelOf(job.peer);
            const posterSrc = posterSrcOf(job);
            const groupTitle = jobGroupTitle(job);
            const failureReason = reason || (display === 'failed' ? '下载失败，未返回具体原因。可重试或取消。' : '');
            const downloading = display === 'downloading';
            const cooldown = display === 'cooldown';
            const waiting = Boolean(active && typeof active.seconds === 'number' && active.seconds > 0);
            const showProgress = downloading || (cooldown && waiting);
            const total = active && active.total > 0 ? active.total : 0;
            const value = active ? Math.max(0, Math.min(active.bytes ?? 0, total)) : 0;
            const pct = total > 0 && active && active.bytes !== null ? Math.min(100, Math.round(value / total * 100)) : 0;
            const indeterminate = !active || waiting || active.bytes === null || total <= 0;
            const progressText = waiting && active
              ? `重试等待 ${active.seconds} 秒`
              : active && active.bytes !== null && total > 0
                ? `${formatBytes(value)} / ${formatBytes(total)} · ${pct}%`
                : '等待进度…';
            const speedText = waiting
              ? ''
              : active && total>0 && active.bytes===total ? '传输完成 · 正在校验'
              : active && active.bps
                ? `${formatBytes(active.bps)}/s · ${typeof active.eta === 'number' && active.eta >= 0 ? `剩余 ${formatSpan(active.eta)}` : '估算剩余时间'}`
                : '正在估算速度与剩余时间';
            const quick = (QUICK_ACTIONS[display] ?? []).filter(action => allowsQueueAction(action, job));
            const completed = display === 'completed';
            const bytesExact = Number.isFinite(job.bytes) ? `${job.bytes.toLocaleString()} 字节` : '';
            const cooldownText = display === 'cooldown'
              ? job.available > now
                ? `重试等待至 ${formatAvailableAt(job.available)} · 还剩 ${formatSpan(job.available - now)}`
                : job.available > 0
                  ? `重试等待至 ${formatAvailableAt(job.available)} · 即将开始`
                  : '正在等待重试'
              : '';
            return <li
              key={job.id}
              data-id={job.id}
              data-state={display}
              className={`queue-row qc-card queue-row-${stateClass}${checked ? ' is-selected' : ''}`}
              style={{animationDelay: `${Math.min(index, 8) * 22}ms`}}
              onContextMenu={event => {
                event.preventDefault();
                const trigger = event.currentTarget.querySelector<HTMLInputElement>('input[type="checkbox"]');
                openMenuForJob(job, trigger, event.clientX, event.clientY);
              }}>
              <div className={`qc-media-wrap${posterSrc ? ' has-poster' : ''}`} onClick={event => event.stopPropagation()}>
                {posterSrc && <img
                  className="qc-poster"
                  src={posterSrc}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  draggable={false}
                  onError={event => {
                    const image = event.currentTarget;
                    image.hidden = true;
                    image.closest('.qc-media-wrap')?.classList.remove('has-poster');
                  }}
                />}
                <QueueMedia job={job} display={display} />
                <div className="qc-top">
                  <label className="queue-check qc-check" title={`选择任务 #${job.id}`}>
                    <input type="checkbox" checked={checked} onChange={event => toggleOne(job.id, event.target.checked)} aria-label={`选择任务 #${job.id}`} />
                    <span className="qc-box" aria-hidden="true"><IconCheck /></span>
                  </label>
                  <span className={`queue-state qc-state queue-state-${stateClass}`}>{stateLabelOf(display)}</span>
                  <button
                    type="button"
                    className="qc-more"
                    aria-label={`任务 #${job.id} 的更多操作`}
                    aria-haspopup="dialog"
                    title="更多操作（右键或 Shift+F10）"
                    onClick={event => {
                      const trigger = event.currentTarget;
                      const rect = trigger.getBoundingClientRect();
                      openMenuForJob(job, trigger, rect.right - 232, rect.bottom + 4);
                    }}>
                    <IconMore />
                  </button>
                </div>
              </div>
              <div className="qc-body">
                <b className="qc-name" title={job.path}>{fileNameOf(job.path)}</b>
                <p className="queue-path qc-path" title={job.path}>{job.path}</p>
                <div className="qc-sourcebar">
                  <span className="qc-origin" data-origin={origin} title={originInfo.description}>
                    <span className="qc-origin-dot" aria-hidden="true" />
                    <span className="qc-origin-key">来源</span>
                    <span className="qc-origin-name">{originInfo.label}</span>
                  </span>
                  {showStarted && <span
                    className={`qc-flag ${started ? 'qc-flag-started' : 'qc-flag-unstarted'}`}
                    data-started={started ? 'true' : 'false'}
                    title={started ? '已开始过传输；之后重试或恢复仍保留起传标记' : '尚未开始传输；授权撤销、暂停、低空间或冷却会阻止起传'}>
                    {started ? '已起传' : '未起传'}
                  </span>}
                  {dedupMark && <span className="qc-flag qc-flag-dedup" title="多特征疑似重复：只标记提示，不代表正文相同，也不会自动合并或删除文件">疑似重复</span>}
                </div>
                {showProgress && <div className="qc-progress">
                  <progress
                    max={indeterminate ? 1 : total}
                    value={indeterminate ? undefined : value}
                    className={indeterminate ? 'is-indeterminate' : undefined}
                    aria-label={`任务 #${job.id} ${cooldown ? '等待' : '下载'}进度`}
                  />
                  <div className="qc-progress-line">
                    <span className="qc-progress-text" title={active && !indeterminate ? `${value.toLocaleString()} / ${total.toLocaleString()} 字节` : undefined}>{progressText}</span>
                    <span className="qc-progress-speed">{speedText}</span>
                  </div>
                </div>}
                {failureReason && <p className="queue-reason qc-reason" data-tone={reasonTone}>{failureReason}</p>}
                {!failureReason && dispatchNote && <p className="qc-dispatch" title={dispatchNote}><span className="qc-dispatch-text">{dispatchNote}</span></p>}
                {display === 'skipped' && <p className="queue-hint qc-skipped-hint">{job.reason === '远端已删除' ? '远端已删除，无法重试。可取消此任务，已有本地文件不受影响。' : SKIPPED_HINT}</p>}
                {receipt && <p className="queue-row-receipt qc-receipt">
                  <IconCheck /> 本次运行已校验{receipt.sha256 ? ` · SHA-256 ${receipt.sha256.slice(0, 12)}…` : ''}
                </p>}
                <p className="queue-meta qc-meta">
                  <span className="queue-id qc-id">#{job.id}</span>
                  {bytesExact && <span className="qc-size" title={bytesExact} aria-label={`大小 ${formatBytes(job.bytes)}`}>{formatBytes(job.bytes)}</span>}
                  <span className="qc-peer" title={`来源群组 ${groupTitle ? `${groupTitle} · ${job.peer}` : job.peer}`}>{groupTitle ? `群组 ${groupTitle}` : `群组 ${job.peer}`}</span>
                  <span className="qc-message" title={`消息 #${job.message}`}>消息 #{job.message}</span>
                  {job.attempt > 0 && <span className="queue-attempt qc-attempt" title={`已尝试 ${job.attempt} 次`}>尝试 {job.attempt} 次</span>}
                  {cooldownText && <span className="queue-available qc-available">{cooldownText}</span>}
                </p>
              </div>
              <div className="qc-actions">
                <div className="qc-actions-primary">
                  {quick.map(key => {
                    const meta = actionMeta(key);
                    const blockedByRun = running && !RUNNING_ACTIONS.has(key);
                    const disabled = locked || blockedByRun;
                    const title = blockedByRun
                      ? `${meta.title}（执行中仅支持暂停或取消）`
                      : locked
                        ? '其他下载操作进行中，请稍候'
                        : meta.title;
                    return <button
                      key={key}
                      type="button"
                      className={`qc-btn qc-quick qc-quick-${key}${meta.tone === 'danger' ? ' qc-btn-danger' : ''}`}
                      title={title}
                      disabled={disabled}
                      onClick={event => runAction(key, [job.id], event)}>
                      <ActionIcon action={key} />{meta.label}
                    </button>;
                  })}
                  {completed && <>
                    <button
                      type="button"
                      className="qc-btn qc-open"
                      disabled={locked || running || opening !== null}
                      aria-busy={(opening?.id === job.id && opening.kind === 'open') || undefined}
                      title={running ? '下载进行中，结束后可打开文件' : locked ? '其他下载操作进行中，请稍候' : '用系统默认程序打开此文件'}
                      onClick={() => void openCompleted(job, 'open')}>
                      <IconOpen /> {opening?.id === job.id && opening.kind === 'open' ? '打开中…' : '打开文件'}
                    </button>
                    <button
                      type="button"
                      className="qc-btn qc-folder"
                      disabled={locked || running || opening !== null}
                      aria-busy={(opening?.id === job.id && opening.kind === 'folder') || undefined}
                      title={running ? '下载进行中，结束后可打开文件夹' : locked ? '其他下载操作进行中，请稍候' : '在系统资源管理器中显示此文件'}
                      onClick={() => void openCompleted(job, 'folder')}>
                      <IconFolder /> {opening?.id === job.id && opening.kind === 'folder' ? '打开中…' : '打开文件夹'}
                    </button>
                    <button
                      type="button"
                      className="qc-btn qc-btn-danger qc-remove"
                      disabled={removeLocked}
                      title={running ? '下载进行中，结束后可删除' : locked ? '其他下载操作进行中，请稍候' : '选择仅删除记录或同时删除本地文件'}
                      onClick={event => openDelete(job, event.currentTarget)}>
                      <IconTrash /> 删除…
                    </button>
                  </>}
                </div>
                {channel !== null && <button
                  type="button"
                  className="qc-link-btn"
                  title="通过系统浏览器打开 Telegram 消息链接"
                  onClick={() => void openMessage(job)}>打开原消息 ↗</button>}
              </div>
            </li>;
          })}
        </ul>}
      </div>

      {results.length > 0 && <p className="qc-hints">
        <kbd>↑</kbd><kbd>↓</kbd> 切换任务
        <span aria-hidden="true"> · </span><kbd>空格</kbd> 勾选
        <span aria-hidden="true"> · </span><kbd>Ctrl</kbd>+<kbd>A</kbd> 全选当前结果
        <span aria-hidden="true"> · </span><kbd>Esc</kbd> 清空选择
        <span aria-hidden="true"> · </span><kbd>Shift</kbd>+<kbd>F10</kbd> 或右键 打开操作
      </p>}
    </>}

    {menu && <dialog
      ref={menuRef}
      className="task-popup qc-menu"
      aria-label="任务操作"
      onCancel={event => { event.preventDefault(); setMenu(null); }}
      onClick={event => { if (event.target === menuRef.current) setMenu(null); }}
      onKeyDown={onMenuKeyDown}>
      <div className="qc-menu-inner">
        <strong className="qc-menu-title">已选 {menuJobs.length} 项</strong>
        {menuSingle?.display === 'completed' && <>
          <button
            type="button"
            className="qc-menu-item"
            disabled={menuBusy || opening !== null}
            title={opening?.id === menuSingle.job.id && opening.kind === 'open' ? '正在打开文件…' : '用系统默认程序打开此文件'}
            onClick={() => { const job = menuSingle.job; setMenu(null); void openCompleted(job, 'open'); }}>
            <span>打开文件</span><span className="qc-menu-hint">{opening?.id === menuSingle.job.id && opening.kind === 'open' ? '打开中…' : '默认程序'}</span>
          </button>
          <button
            type="button"
            className="qc-menu-item"
            disabled={menuBusy || opening !== null}
            title={opening?.id === menuSingle.job.id && opening.kind === 'folder' ? '正在打开文件夹…' : '在系统资源管理器中显示此文件'}
            onClick={() => { const job = menuSingle.job; setMenu(null); void openCompleted(job, 'folder'); }}>
            <span>打开文件夹</span><span className="qc-menu-hint">{opening?.id === menuSingle.job.id && opening.kind === 'folder' ? '打开中…' : '资源管理器'}</span>
          </button>
          <button
            type="button"
            className="qc-menu-item qc-menu-danger"
            disabled={menuBusy}
            title="选择仅删除记录或同时删除本地文件"
            onClick={event => {
              const job = menuSingle.job;
              const trigger = menu.trigger ?? event.currentTarget;
              setMenu(null);
              openDelete(job, trigger);
            }}>
            <span>删除已完成任务…</span><span className="qc-menu-hint">选择删除方式</span>
          </button>
        </>}
        {ACTIONS.map(action => {
          const targets = menuJobs.filter(job => allowsQueueAction(action.key, job));
          const count = targets.length;
          const blockedByRun = running && !RUNNING_ACTIONS.has(action.key);
          const disabled = locked || blockedByRun || count === 0;
          const title = blockedByRun
            ? `${action.title}（执行中仅支持暂停或取消）`
            : locked
              ? '其他下载操作进行中，请稍候'
              : action.title;
          return <button
            key={action.key}
            type="button"
            className={`qc-menu-item${action.tone === 'danger' ? ' qc-menu-danger' : ''}`}
            title={title}
            disabled={disabled}
            onClick={() => { setMenu(null); runAction(action.key, targets.map(job => job.id)); }}>
            <span>{action.label}</span><span className="qc-menu-count">{count}</span>
          </button>;
        })}
        <button type="button" className="qc-menu-close" onClick={() => setMenu(null)}>
          <span>关闭菜单</span><span className="qc-menu-hint">Esc</span>
        </button>
      </div>
    </dialog>}

    {deleting && deleteJob && <dialog
      ref={deleteRef}
      className="qc-dialog"
      aria-labelledby={`${baseId}-delete-title`}
      aria-describedby={`${baseId}-delete-desc`}
      onCancel={event => { event.preventDefault(); setDeleting(null); }}
      onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); setDeleting(null); } }}
      onClick={event => { if (event.target === deleteRef.current) setDeleting(null); }}>
      <div className="qc-dialog-inner">
        <header className="qc-dialog-head">
          <span className="qc-dialog-icon" aria-hidden="true"><IconTrash /></span>
          <div className="qc-dialog-headtext">
            <p className="qc-dialog-kicker">已完成任务 #{deleteJob.id}</p>
            <h3 id={`${baseId}-delete-title`} className="qc-dialog-title">删除这个已完成任务？</h3>
          </div>
          <button type="button" className="qc-icon-btn qc-dialog-x" aria-label="关闭删除对话框" title="取消（Esc）" onClick={() => setDeleting(null)}>
            <IconClose size={15} />
          </button>
        </header>
        <div className="qc-dialog-body" id={`${baseId}-delete-desc`}>
          <p className="qc-dialog-file" title={deleteJob.path}>{fileNameOf(deleteJob.path)}</p>
          <p className="qc-dialog-meta">{formatBytes(deleteJob.bytes)} · 会话 {deleteJob.peer} · 消息 {deleteJob.message}</p>
          <p className="qc-dialog-path" title={deleteJob.path}>{deleteJob.path}</p>
          <div className="qc-choices" role="group" aria-label="选择删除方式">
            <button
              type="button"
              className="qc-choice qc-choice-default"
              data-qc-default
              disabled={removeLocked}
              onClick={() => chooseRemove(false)}>
              <span className="qc-choice-head">
                <span className="qc-choice-title">仅删除记录</span>
                <span className="qc-choice-badge">默认 · 保留文件</span>
              </span>
              <span className="qc-choice-desc">从下载列表和回执中移除这条任务，磁盘上的文件保持不变。</span>
            </button>
            <button
              type="button"
              className="qc-choice qc-choice-danger"
              disabled={removeLocked}
              onClick={() => chooseRemove(true)}>
              <span className="qc-choice-head">
                <span className="qc-choice-title">同时删除本地文件</span>
                <span className="qc-choice-badge qc-choice-badge-danger">不可恢复</span>
              </span>
              <span className="qc-choice-desc">永久删除磁盘上的文件，不移入回收站；仍被共享引用的文件会被系统拒绝。成功后任务移出下载列表。</span>
            </button>
          </div>
          <p className="qc-dialog-note">选择后系统会再弹出确认窗口完成最终确认，并核验文件归属与大小；取消则不改动记录或文件。</p>
          {removeLocked && <p className="qc-dialog-note qc-dialog-block" role="status">{running ? '下载正在进行，结束后才能删除任务。' : '其他下载操作进行中，请稍候…'}</p>}
        </div>
        <footer className="qc-dialog-foot">
          <button type="button" className="qc-btn qc-dialog-cancel" onClick={() => setDeleting(null)}>取消</button>
        </footer>
      </div>
    </dialog>}
  </div>;
}
