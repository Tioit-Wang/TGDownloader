import {useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject} from 'react';
import {desktop, type Group, type MediaAction, type MediaCategory, type MediaFilter, type MediaGroup, type MediaRow, type MediaSort, type Row} from './desktop';
import {MediaContext} from './mediaContext';
import {collectionStoreFor} from './CollectionStore';
import {cache} from './Cover';
import {playerRowOf as localRow} from './libraryMedia';
import DuplicatePanel from './DuplicatePanel';
import {releaseVideoElement, startLocalVideoCover, type ThumbEntry, type CoverJob} from './localVideoCover';
import {formatBytes} from './queue';
import './MediaLibrary.css';

const PAGE_SIZE = 60;
const LOAD_AHEAD_PX = 480;
const FOREGROUND_CHECK_MS = 15000;
const GAP = 12;
const MIN_CARD = 150;
const GRID_PAD_X = 3;
const META_H = 122;
const LIST_GAP = 8;
const LIST_CARD_H = 74;
const LIST_THUMB_H = 60;
const LIST_THUMB_W = 96;
const LAYOUT_STORAGE_KEY = 'tg-library-layout-v1';
const PURE_STORAGE_KEY = 'tg-library-pure-v1';
const PURE_META_H = 52;
const MAX_SELECTION = 1000;
const MENU_MARGIN = 8;
const BATCH_FAVORITE_CONCURRENCY = 6;
const OVERSCAN_ROWS = 2;
const THUMB_CACHE_LIMIT = 240;
const VIDEO_COVER_CACHE_LIMIT = 96;
const VIDEO_COVER_CONCURRENCY = 2;
const VIDEO_LOAD_TIMEOUT_MS = 20000;

const IMAGE_FORMATS = new Set(['jpg', 'png', 'webp']);
const VIDEO_FORMATS = new Set(['mp4', 'webm', 'mkv']);
const ALL_FORMATS = ['jpg', 'png', 'webp', 'mp4', 'webm', 'mkv'];
const CATEGORY_OPTIONS: {value: MediaCategory; label: string}[] = [
  {value: 'all', label: '全部'},
  {value: 'video', label: '视频'},
  {value: 'image', label: '图片'},
  {value: 'file', label: '文件'},
  {value: 'audio', label: '音频'},
  {value: 'gif', label: 'GIF'},
];
const SORT_OPTIONS: {value: MediaSort; label: string}[] = [
  {value: 'default', label: '默认顺序'},
  {value: 'newest', label: '最新完成'},
  {value: 'oldest', label: '最早完成'},
  {value: 'largest', label: '大文件优先'},
  {value: 'smallest', label: '小文件优先'},
];

type MediaQuery = Omit<MediaFilter, 'before' | 'cursorValue' | 'category' | 'sort'> & {category: MediaCategory; sort: MediaSort};
type Draft = {query: string; peer: string; fromDate: string; toDate: string; format: string; minMiB: string; maxMiB: string; favorites: boolean; shortest:string; longest:string};
type DraftField = keyof Draft;
type Parsed = {filter: MediaQuery} | {error: string; field?: DraftField};

const DEFAULT_QUERY: MediaQuery = {query: '', peer: '', from: 0, to: 0, format: '', min: 0, max: 0, favorites: false,minMs:0,maxMs:0, category: 'all', sort: 'default'};
const EMPTY_DRAFT: Draft = {query: '', peer: '', fromDate: '', toDate: '', format: '', minMiB: '', maxMiB: '', favorites: false,shortest:'',longest:''};

const icon = {
  viewBox: '0 0 24 24',
  width: 16,
  height: 16,
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
  focusable: false,
};

function CheckIcon() {
  return <svg {...icon}><path d="M5 12.5l4.2 4.2L19 7" /></svg>;
}
function StarIcon({filled}: {filled: boolean}) {
  return <svg {...icon} fill={filled ? 'currentColor' : 'none'} strokeWidth={filled ? 1.2 : 1.8}>
    <path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8L3.6 9.7l5.8-.8L12 3.6z" />
  </svg>;
}
function OpenIcon() {
  return <svg {...icon}><path d="M14 4h6v6" /><path d="M20 4l-9 9" /><path d="M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5" /></svg>;
}
function FolderIcon() {
  return <svg {...icon}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" /></svg>;
}
function MessageIcon() {
  return <svg {...icon}><path d="M21 11.5a8.5 8.5 0 0 1-9 8.5 9 9 0 0 1-3.9-.9L3 21l1.9-4.1A8.5 8.5 0 0 1 3 11.5 8.5 8.5 0 0 1 12 3a8.5 8.5 0 0 1 9 8.5z" /></svg>;
}
function ImageIcon() {
  return <svg {...icon}><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="M21 15l-5-5L5 21" /></svg>;
}
function VideoIcon() {
  return <svg {...icon}><rect x="2.5" y="4.5" width="19" height="15" rx="3" /><path d="M10 9l5 3-5 3V9z" /></svg>;
}
function FileIcon() {
  return <svg {...icon}><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /></svg>;
}

function PlayIcon() {
  return <svg {...icon} fill="currentColor" stroke="none"><path d="M7.5 4.8v14.4L19.5 12 7.5 4.8z" /></svg>;
}
function CloseIcon() {
  return <svg {...icon}><path d="M6 6l12 12" /><path d="M18 6L6 18" /></svg>;
}
function PrevIcon() {
  return <svg {...icon}><path d="M14.5 6l-6 6 6 6" /></svg>;
}
function NextIcon() {
  return <svg {...icon}><path d="M9.5 6l6 6-6 6" /></svg>;
}
function AlertIcon() {
  return <svg {...icon}><path d="M12 4l8.5 15h-17L12 4z" /><path d="M12 10v4" /><path d="M12 16.5v.5" /></svg>;
}

function formatOf(format: string) {
  return format.trim().toLowerCase();
}
function normalizeLayout(raw: string | null): string {
  if (raw === 'list') return 'list';
  const value = Number(raw);
  if (Number.isInteger(value) && value >= 3 && value <= 8) return String(value);
  return '5';
}
function validMediaRow(row: MediaRow | null | undefined): row is MediaRow {
  return row !== null && row !== undefined && typeof row.id === 'number' && Number.isSafeInteger(row.id) && row.id > 0;
}
function dedupeRows(rows: MediaRow[]): MediaRow[] {
  const seen = new Set<number>();
  const result: MediaRow[] = [];
  for (const row of rows) {
    if (!validMediaRow(row) || seen.has(row.id)) continue;
    seen.add(row.id);
    result.push(row);
  }
  return result;
}
function cursorValueOf(row: MediaRow, sort: MediaSort): number | undefined {
  if (sort === 'oldest' || sort === 'newest') return row.finished;
  if (sort === 'largest' || sort === 'smallest') return row.bytes;
  return undefined;
}
function validCursorValue(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
function makeMediaFilter(query: MediaQuery, before: number, cursorValue?: number): MediaFilter {
  const filter: MediaFilter = {...query, before};
  if (cursorValue !== undefined) filter.cursorValue = cursorValue;
  return filter;
}
function compareBySort(a: MediaRow, b: MediaRow, sort: MediaSort): number {
  if (sort === 'oldest') return a.finished - b.finished || a.id - b.id;
  if (sort === 'newest') return b.finished - a.finished || b.id - a.id;
  if (sort === 'largest') return b.bytes - a.bytes || b.id - a.id;
  if (sort === 'smallest') return a.bytes - b.bytes || a.id - b.id;
  return 0;
}
function kindOf(format: string): 'image' | 'video' | 'other' {
  const value = formatOf(format);
  if (IMAGE_FORMATS.has(value)) return 'image';
  if (VIDEO_FORMATS.has(value)) return 'video';
  return 'other';
}
function formatLabel(format: string) {
  const value = formatOf(format);
  return value ? value.toUpperCase() : '文件';
}
function canLocateRow(row: MediaRow) {
  const peerNumber = Number(row.peer);
  return /^-?\d+$/.test(row.peer) && Number.isSafeInteger(peerNumber) && peerNumber < -1000000000000 && row.message > 0;
}
function pad2(value: number) {
  return String(value).padStart(2, '0');
}
function shortDate(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '日期未知';
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return '日期未知';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}
function fullDate(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '未知时间';
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return '未知时间';
  return date.toLocaleString('zh-CN', {year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'});
}
function durationValue(row: MediaRow) {
  return row.durationMs && row.durationMs > 0 ? `${row.durationMs / 1000} 秒` : '时长未知';
}
function compactDuration(ms: number | null | undefined) {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return '未知时长';
  const seconds = ms / 1000;
  if (seconds < 60) {
    const rounded = Math.round(seconds * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} 秒`;
  }
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  return hours > 0 ? `${hours}:${pad2(minutes)}:${pad2(rest)}` : `${minutes}:${pad2(rest)}`;
}
function videoErrorMessage(code: number | undefined) {
  if (code === 2) return '读取视频数据失败，文件可能已被移动、删除，或本地视频协议暂时不可用。';
  if (code === 3) return '视频解码失败，文件可能损坏，或编码方式不受系统播放组件支持。';
  if (code === 4) return '系统播放组件不支持此视频的格式或编码（例如部分 MKV、HEVC 或 AV1）。';
  return '内置播放器无法读取此视频。';
}
function hasActiveFilter(query: MediaQuery) {
  return Boolean(
    query.query || query.peer || query.from || query.to || query.format || query.min || query.max
    || query.favorites || query.minMs || query.maxMs || query.category !== 'all',
  );
}
function parseDateSeconds(raw: string, endOfDay: boolean): number | null {
  if (raw === '') return 0;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = endOfDay ? new Date(year, month - 1, day, 23, 59, 59) : new Date(year, month - 1, day, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return Math.floor(date.getTime() / 1000);
}
function parseMiB(raw: string, roundUp: boolean): number | null {
  const text = raw.trim();
  if (text === '') return 0;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return null;
  if (value === 0) return 0;
  let bytes = roundUp ? Math.ceil(value * 1048576) : Math.floor(value * 1048576);
  if (bytes <= 0) bytes = 1;
  return Number.isSafeInteger(bytes) ? bytes : null;
}
function parseDraft(draft: Draft): Parsed {
  const peer = draft.peer.trim();
  if (peer !== '' && !/^-?\d{1,24}$/.test(peer)) return {error: '来源会话 ID 只能填写数字（可为负数），留空表示不限。', field: 'peer'};
  const format = draft.format.trim().toLowerCase();
  if (format !== '' && !ALL_FORMATS.includes(format)) return {error: '请选择支持的媒体格式。', field: 'format'};
  const from = parseDateSeconds(draft.fromDate, false);
  if (from === null) return {error: '完成日期起始格式无效。', field: 'fromDate'};
  const to = parseDateSeconds(draft.toDate, true);
  if (to === null) return {error: '完成日期结束格式无效。', field: 'toDate'};
  if (from > 0 && to > 0 && from > to) return {error: '完成日期的起始日不能晚于结束日。', field: 'toDate'};
  const min = parseMiB(draft.minMiB, true);
  if (min === null) return {error: '最小大小需为非负数字（单位 MiB），留空或 0 表示不限。', field: 'minMiB'};
  const max = parseMiB(draft.maxMiB, false);
  if (max === null) return {error: '最大大小需为非负数字（单位 MiB），留空或 0 表示不限。', field: 'maxMiB'};
  if (min > 0 && max > 0 && min > max) return {error: '最小大小不能大于最大大小。', field: 'maxMiB'};
  const ms=(s:string)=>/^\d+(\.\d{1,3})?$/.test(s||'0')?Math.round(Number(s)*1000):NaN;
  const minMs=ms(draft.shortest), maxMs=ms(draft.longest);
  if(!Number.isSafeInteger(minMs)||!Number.isSafeInteger(maxMs)||(maxMs>0&&minMs>maxMs))return {error:'请检查时长范围，单位为秒，最多三位小数。'};
  return {filter: {query: draft.query.trim(), peer, from, to, format, min, max, minMs,maxMs,favorites: draft.favorites, category: 'all', sort: 'default'}};
}
type MediaMenuEntry =
  | {kind: 'item'; id: string; label: string; icon?: ReactNode; hint?: string; disabled?: boolean; pressed?: boolean; check?: boolean; onSelect: () => void}
  | {kind: 'heading'; id: string; label: string}
  | {kind: 'sep'; id: string};

const clampMenu = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));

/** 本地库动态右键菜单：定位、键盘遍历、Esc/外部点击/滚动关闭并恢复焦点。 */
function MediaContextMenu({x, y, label, entries, onClose}: {x: number; y: number; label: string; entries: MediaMenuEntry[]; onClose: () => void}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{left: number; top: number} | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const previousRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    previousRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const left = clampMenu(x, MENU_MARGIN, window.innerWidth - width - MENU_MARGIN);
    let top = y;
    if (top + height > window.innerHeight - MENU_MARGIN) top = Math.max(MENU_MARGIN, y - height);
    top = clampMenu(top, MENU_MARGIN, window.innerHeight - height - MENU_MARGIN);
    setPos({left, top});
    element.focus({preventScroll: true});
    return () => {
      const previous = previousRef.current;
      const active = document.activeElement;
      if (previous && previous.isConnected && previous !== element && (!active || active === document.body || element.contains(active))) {
        previous.focus({preventScroll: true});
      }
    };
  }, [x, y, entries.length]);

  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) closeRef.current();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
      }
    };
    const onScroll = (event: Event) => {
      if (ref.current && event.target instanceof Node && ref.current.contains(event.target)) return;
      closeRef.current();
    };
    const onLeave = () => closeRef.current();
    window.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onLeave);
    window.addEventListener('blur', onLeave);
    return () => {
      window.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onLeave);
      window.removeEventListener('blur', onLeave);
    };
  }, []);

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const root = ref.current;
    if (!root) return;
    const items = Array.from(root.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'));
    if (!items.length) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      items[current < 0 || current === items.length - 1 ? 0 : current + 1].focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      items[current <= 0 ? items.length - 1 : current - 1].focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      items[0].focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      items[items.length - 1].focus();
    } else if (event.key === 'Tab') {
      event.preventDefault();
      closeRef.current();
    }
  }

  return <div
    ref={ref}
    className="media-menu"
    role="menu"
    aria-label={label}
    tabIndex={-1}
    style={pos ? {left: pos.left, top: pos.top} : {left: 0, top: 0, opacity: 0}}
    onKeyDown={onKeyDown}
    onContextMenu={event => event.preventDefault()}
  >
    {entries.map(entry => {
      if (entry.kind === 'sep') return <div key={entry.id} className="media-menu-sep" role="separator" />;
      if (entry.kind === 'heading') return <div key={entry.id} className="media-menu-head" role="presentation">{entry.label}</div>;
      return <button
        key={entry.id}
        type="button"
        role="menuitem"
        className="media-menu-item"
        disabled={entry.disabled}
        onClick={() => { closeRef.current(); entry.onSelect(); }}
      >
        <span className={entry.check ? 'media-menu-icon is-check' : entry.pressed ? 'media-menu-icon is-pressed' : 'media-menu-icon'} aria-hidden="true">{entry.check ? <CheckIcon /> : entry.icon}</span>
        <span className="media-menu-label">{entry.label}</span>
        {entry.hint && <span className="media-menu-hint">{entry.hint}</span>}
      </button>;
    })}
  </div>;
}

type CardProps = {
  row: MediaRow;
  thumb: ThumbEntry | undefined;
  pending: boolean;
  canPlayVideo: boolean;
  canGlobalPreview: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  loadThumb: (id: number, force?: boolean) => void;
  onThumbError: (id: number) => void;
  onCoverVisibility: (id: number, visible: boolean) => void;
  onRetryCover: (id: number) => void;
  onFavorite: (row: MediaRow) => void;
  onAction: (row: MediaRow, action: Extract<MediaAction, 'open' | 'folder'>) => void;
  onLocate: (row: MediaRow) => void;
  onPlay: (row: MediaRow) => void;
  selected: boolean;
  selectDisabled: boolean;
  onSelect: (row: MediaRow, checked: boolean) => void;
  onSelectClick: (event: ReactMouseEvent<HTMLInputElement>, row: MediaRow) => void;
  onRangeSelect: (row: MediaRow) => void;
  onToggleSelect: (row: MediaRow) => void;
  onMenu: (x: number, y: number, row: MediaRow, selected: boolean) => void;
};

function MediaCard({row, thumb, pending, canPlayVideo, canGlobalPreview, scrollRef, loadThumb, onThumbError, onCoverVisibility, onRetryCover, onFavorite, onAction, onLocate, onPlay, selected, selectDisabled, onSelect, onSelectClick, onRangeSelect, onToggleSelect, onMenu}: CardProps) {
  const thumbRef = useRef<HTMLDivElement>(null);
  const kind = kindOf(row.format);
  const label = formatLabel(row.format);
  const thumbStatus = thumb?.status;
  const isImage = kind === 'image';
  const isVideo = kind === 'video';
  const previewable = (isImage && canGlobalPreview) || (isVideo && (canGlobalPreview || canPlayVideo));
  const videoCoverEnabled = isVideo && canPlayVideo;
  const videoReady = videoCoverEnabled && thumbStatus === 'ready';
  const videoLoading = videoCoverEnabled && thumbStatus === 'loading';

  useEffect(() => {
    if (!isImage) return;
    if (thumbStatus === 'loading' || thumbStatus === 'ready' || thumbStatus === 'error') return;
    const node = thumbRef.current;
    if (!node) return;
    if (typeof IntersectionObserver === 'undefined') {
      loadThumb(row.id);
      return;
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          observer.disconnect();
          loadThumb(row.id);
          break;
        }
      }
    }, {root: scrollRef.current ?? null, rootMargin: '96px 0px', threshold: 0.01});
    observer.observe(node);
    return () => observer.disconnect();
  }, [isImage, thumbStatus, row.id, loadThumb, scrollRef]);

  // 视频封面只在卡片进入可见区域时请求；离开、卸载或目录切换时由父级取消并释放。
  useEffect(() => {
    if (!videoCoverEnabled) return;
    const node = thumbRef.current;
    if (!node) return;
    if (typeof IntersectionObserver === 'undefined') {
      onCoverVisibility(row.id, true);
      return () => onCoverVisibility(row.id, false);
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) onCoverVisibility(row.id, entry.isIntersecting);
    }, {root: scrollRef.current ?? null, rootMargin: '0px', threshold: 0.01});
    observer.observe(node);
    return () => {
      observer.disconnect();
      onCoverVisibility(row.id, false);
    };
  }, [videoCoverEnabled, row.id, row.media_id, row.bytes, row.finished, onCoverVisibility, scrollRef]);

  const canLocate = canLocateRow(row);

  let thumbBody: ReactNode;
  if (isVideo) {
    if (videoReady && thumb && thumb.status === 'ready') {
      thumbBody = <img className="media-thumb-img" src={thumb.src} alt="" decoding="async" draggable={false} />;
    } else if (videoCoverEnabled && thumb && thumb.status === 'error') {
      thumbBody = <div className="media-video-fallback media-video-cover-error" title={thumb.message}>
        <VideoIcon />
        <span className="media-video-format">{label}</span>
        <span className="media-video-kind">{durationValue(row)} · 封面不可用</span>
        <button type="button" className="media-thumb-retry media-video-retry" aria-label={`重新读取 ${row.name || '未命名视频'} 的封面`} onClick={() => onRetryCover(row.id)}>重试封面</button>
      </div>;
    } else {
      thumbBody = <div className="media-video-fallback" aria-hidden="true">
        <VideoIcon />
        <span className="media-video-format">{label}</span>
        <span className="media-video-kind">{durationValue(row)}</span>
      </div>;
    }
  } else if (isImage) {
    if (!thumb) {
      thumbBody = <div className="media-thumb-pending" aria-hidden="true"><ImageIcon /></div>;
    } else if (thumb.status === 'loading') {
      thumbBody = <div className="media-thumb-loading" aria-hidden="true" />;
    } else if (thumb.status === 'ready') {
      thumbBody = <img className="media-thumb-img" src={thumb.src} alt="" decoding="async" draggable={false} onError={() => onThumbError(row.id)} />;
    } else {
      thumbBody = <div className="media-thumb-error" title={thumb.message}>
        <ImageIcon />
        <span>缩略图不可用</span>
        <button type="button" className="media-thumb-retry" onClick={() => loadThumb(row.id, true)}>重试</button>
      </div>;
    }
  } else {
    thumbBody = <div className="media-video-fallback media-other-fallback" aria-hidden="true">
      <FileIcon />
      <span className="media-video-format">{label}</span>
      <span className="media-video-kind">文件</span>
    </div>;
  }

  const shownDate = shortDate(row.finished);
  const fullFinished = fullDate(row.finished);
  const displayName = row.name || '未命名文件';

  function handleCardClick(event: ReactMouseEvent<HTMLLIElement>) {
    const target = event.target as Element | null;
    if (target?.closest('button, input, label, .media-pick, .media-actions')) return;
    if (event.shiftKey) {
      event.preventDefault();
      onRangeSelect(row);
      return;
    }
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      onToggleSelect(row);
      return;
    }
    if (pending) return;
    if (previewable) onPlay(row);
    else onAction(row, 'open');
  }
  function handleCardKeyDown(event: ReactKeyboardEvent<HTMLLIElement>) {
    const target = event.target as HTMLElement | null;
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault();
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      onMenu(rect.left + 48, rect.top + 40, row, selected);
      return;
    }
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key.toLowerCase();
    if (key === 'x') {
      event.preventDefault();
      onToggleSelect(row);
    } else if (key === 'f') {
      event.preventDefault();
      if (!pending) onFavorite(row);
    }
  }
  return <li className="media-card" data-id={row.id} data-selected={selected ? 'true' : undefined} onClick={handleCardClick} onContextMenu={event => { event.preventDefault(); event.stopPropagation(); onMenu(event.clientX, event.clientY, row, selected); }} onKeyDown={handleCardKeyDown}>
    <div className={`media-thumb media-thumb-${kind}${videoLoading ? ' is-loading' : ''}${previewable ? ' media-thumb-open' : ''}`} ref={thumbRef}>
      {thumbBody}
      <label className="media-pick" title="选择（Shift 连选；Ctrl/⌘ 单击切换选择）">
        <input type="checkbox" className="media-pick-input" checked={selected} disabled={selectDisabled} aria-label={`${selected ? '取消选择' : '选择'} ${displayName}`} onChange={event => onSelect(row, event.target.checked)} onClick={event => onSelectClick(event, row)} />
        <span className="media-pick-box" aria-hidden="true"><CheckIcon /></span>
      </label>
      {(kind !== 'video' || videoReady) && <span className="media-format-chip" aria-hidden="true">{label}</span>}
      {isVideo && (videoReady || (row.durationMs !== null && row.durationMs !== undefined && row.durationMs > 0)) && <span className="media-duration-chip" aria-hidden="true">{compactDuration(row.durationMs)}</span>}
      {isVideo && canPlayVideo && <button type="button" className="media-play-overlay" disabled={pending} aria-label={`内置播放 ${displayName}`} title="使用内置播放器播放" onClick={() => onPlay(row)}>
        <PlayIcon />
      </button>}
      {isImage && canGlobalPreview && <button type="button" className="media-play-overlay media-preview-overlay" disabled={pending} aria-label={`在全局播放器查看 ${displayName}`} title="在全局播放器中查看（本地图片）" onClick={() => onPlay(row)}>
        <ImageIcon />
      </button>}
      <button type="button" className="media-star" aria-pressed={row.favorite} aria-label={`${row.favorite ? '取消收藏' : '收藏'} ${displayName}`} title={row.favorite ? '取消收藏' : '收藏'} disabled={pending} onClick={() => onFavorite(row)}>
        <StarIcon filled={row.favorite} />
      </button>
    </div>
    <div className="media-body">
      <p className="media-name" title={row.name}>{displayName}</p>
      <div className="media-meta">
        <span className="media-size">{formatBytes(row.bytes)}</span>
        <span className="media-date" title={`完成于 ${fullFinished}`}>{shownDate}</span>
      </div>
      <p className="media-source" title={`来源会话 ${row.peer} · 消息 ${row.message}`}>会话 {row.peer} · 消息 #{row.message}</p>
      <div className="media-actions">
        {isVideo && canPlayVideo ? <button type="button" className="media-open" disabled={pending} title="使用内置播放器播放" aria-label={`播放 ${displayName}`} onClick={() => onPlay(row)}>
          <PlayIcon /><span>播放</span>
        </button> : isImage && canGlobalPreview ? <button type="button" className="media-open" disabled={pending} title="在全局播放器中查看" aria-label={`查看 ${displayName}`} onClick={() => onPlay(row)}>
          <ImageIcon /><span>查看</span>
        </button> : <button type="button" className="media-open" disabled={pending} title="用系统默认程序打开" aria-label={`用系统默认程序打开 ${displayName}`} onClick={() => onAction(row, 'open')}>
          <OpenIcon /><span>打开</span>
        </button>}
        <button type="button" className="media-icon-btn" disabled={pending} title="打开所在文件夹" aria-label={`打开 ${displayName} 所在文件夹`} onClick={() => onAction(row, 'folder')}>
          <FolderIcon />
        </button>
        {canLocate && <button type="button" className="media-icon-btn" disabled={pending} title="通过系统浏览器打开 Telegram 原消息" aria-label={`定位 ${displayName} 的原消息`} onClick={() => onLocate(row)}>
          <MessageIcon />
        </button>}
      </div>
    </div>
  </li>;
}

function LoadingGrid() {
  return <>
    <p className="media-state-text" role="status">正在加载媒体…</p>
    <ul className="media-grid media-skeleton-grid" aria-hidden="true">
      {Array.from({length: 4}, (_, index) => <li key={index} className="media-card media-skeleton-card">
        <div className="media-skeleton-thumb" />
        <div className="media-skeleton-body">
          <span className="media-skeleton-line" />
          <span className="media-skeleton-line short" />
          <span className="media-skeleton-line" />
          <span className="media-skeleton-line short" />
        </div>
      </li>)}
    </ul>
  </>;
}

type PlayerDialogProps = {
  row: MediaRow;
  cover: ThumbEntry | undefined;
  videos: MediaRow[];
  onNavigate: (id: number) => void;
  onClose: () => void;
};

/** 原生 dialog 内置播放器：关闭、切换或卸载时暂停并释放视频元素；错误只在用户点击后调用系统播放器。 */
function VideoPlayerDialog({row, cover, videos, onNavigate, onClose}: PlayerDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const timerRef = useRef<number | null>(null);
  const activeSourceRef = useRef(false);
  const systemReqRef = useRef(0);
  const systemBusyRef = useRef(false);
  const mountedRef = useRef(true);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [videoError, setVideoError] = useState('');
  const [knownDurationMs, setKnownDurationMs] = useState(0);
  const [systemBusy, setSystemBusy] = useState(false);
  const [systemNote, setSystemNote] = useState('');
  const [systemError, setSystemError] = useState('');

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const loadSource = useCallback(() => {
    const video = videoRef.current;
    clearTimer();
    activeSourceRef.current = false;
    releaseVideoElement(video);
    setStatus('loading');
    setVideoError('');
    setKnownDurationMs(0);
    if (!video) {
      setStatus('error');
      setVideoError('内置播放器不可用。');
      return;
    }
    if (!desktop.available()) {
      setStatus('error');
      setVideoError('内置播放仅支持桌面端，浏览器版不提供本地视频访问。');
      return;
    }
    try {
      activeSourceRef.current = true;
      video.src = desktop.videoUrl(row.id);
      video.load();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (!activeSourceRef.current) return;
        activeSourceRef.current = false;
        releaseVideoElement(video);
        setStatus('error');
        setVideoError('读取视频超时，请重试或改用系统播放器。');
      }, VIDEO_LOAD_TIMEOUT_MS);
    } catch {
      activeSourceRef.current = false;
      setStatus('error');
      setVideoError('无法生成视频地址，请重试或改用系统播放器。');
    }
  }, [row.id, clearTimer]);

  useEffect(() => {
    mountedRef.current = true;
    const dialog = dialogRef.current;
    let previousOverflow = '';
    if (dialog) {
      if (!dialog.open) {
        try { dialog.showModal(); } catch { dialog.setAttribute('open', ''); }
      }
      previousOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    return () => {
      mountedRef.current = false;
      systemReqRef.current++;
      clearTimer();
      activeSourceRef.current = false;
      releaseVideoElement(videoRef.current);
      if (dialog) document.body.style.overflow = previousOverflow;
    };
  }, [clearTimer]);

  useEffect(() => {
    systemReqRef.current++;
    systemBusyRef.current = false;
    setSystemBusy(false);
    setSystemNote('');
    setSystemError('');
    const currentVideo = videoRef.current;
    loadSource();
    return () => {
      activeSourceRef.current = false;
      clearTimer();
      releaseVideoElement(currentVideo);
    };
  }, [loadSource, clearTimer]);

  function handleMetadata() {
    if (!activeSourceRef.current) return;
    const video = videoRef.current;
    clearTimer();
    setStatus('ready');
    setVideoError('');
    if (video) {
      const duration = video.duration;
      if (Number.isFinite(duration) && duration > 0) setKnownDurationMs(Math.round(duration * 1000));
    }
  }

  function handlePlaying() {
    if (!activeSourceRef.current) return;
    clearTimer();
    setStatus('ready');
    setVideoError('');
  }

  function handleVideoError() {
    const video = videoRef.current;
    if (!video || !activeSourceRef.current) return;
    const code = video.error?.code;
    activeSourceRef.current = false;
    clearTimer();
    releaseVideoElement(video);
    setStatus('error');
    setVideoError(videoErrorMessage(code));
  }

  async function openWithSystem() {
    if (systemBusyRef.current) return;
    systemBusyRef.current = true;
    const requestId = ++systemReqRef.current;
    setSystemBusy(true);
    setSystemNote('');
    setSystemError('');
    try {
      const result = await desktop.mediaAction(row.id, 'open');
      if (!mountedRef.current || requestId !== systemReqRef.current) return;
      const message = typeof result === 'string' ? result.trim() : '';
      if (message) setSystemError(message);
      else setSystemNote('已交给系统默认程序打开；若未出现，请检查系统文件关联或任务栏提示。');
    } catch (reason) {
      if (mountedRef.current && requestId === systemReqRef.current) setSystemError(String(reason));
    } finally {
      if (requestId === systemReqRef.current) {
        systemBusyRef.current = false;
        if (mountedRef.current) setSystemBusy(false);
      }
    }
  }

  function closeDialog() {
    const dialog = dialogRef.current;
    if (dialog?.open) dialog.close();
    else onClose();
  }

  const index = videos.findIndex(item => item.id === row.id);
  const prev = index > 0 ? videos[index - 1] : null;
  const next = index >= 0 && index < videos.length - 1 ? videos[index + 1] : null;
  const position = index >= 0 ? `${index + 1} / ${videos.length}` : '';
  const title = row.name || '未命名视频';
  const durationText = row.durationMs && row.durationMs > 0 ? durationValue(row) : knownDurationMs > 0 ? compactDuration(knownDurationMs) : '时长未知';
  const canUseSystem = desktop.available();

  return <dialog ref={dialogRef} className="media-player" aria-labelledby="media-player-title" onClose={onClose} onClick={event => { if (event.target === dialogRef.current) closeDialog(); }}>
    <div className="media-player-inner">
      <header className="media-player-head">
        <div className="media-player-info">
          <p className="media-player-kicker">内置播放{position ? ` · 第 ${position} 个视频` : ''}</p>
          <h2 className="media-player-title" id="media-player-title" title={title}>{title}</h2>
          <p className="media-player-meta">
            <span>{formatLabel(row.format)}</span>
            <span>{formatBytes(row.bytes)}</span>
            <span>{durationText}</span>
            <span>完成于 {shortDate(row.finished)}</span>
            <span>会话 {row.peer} · 消息 #{row.message}</span>
          </p>
        </div>
        <div className="media-player-tools">
          <button type="button" className="mp-icon-btn" disabled={!prev} aria-label="上一个视频" title={prev ? `上一个视频：${prev.name || '未命名视频'}` : '已是第一个视频'} onClick={() => { if (prev) onNavigate(prev.id); }}>
            <PrevIcon />
          </button>
          <button type="button" className="mp-icon-btn" disabled={!next} aria-label="下一个视频" title={next ? `下一个视频：${next.name || '未命名视频'}` : '已是最后一个视频'} onClick={() => { if (next) onNavigate(next.id); }}>
            <NextIcon />
          </button>
          {canUseSystem && <button type="button" className="mp-system-btn" disabled={systemBusy} title="改用系统默认播放器打开此文件" aria-label={`用系统播放器打开 ${title}`} onClick={() => void openWithSystem()}>
            <OpenIcon /><span>{systemBusy ? '正在打开…' : '系统播放器'}</span>
          </button>}
          <button type="button" className="mp-icon-btn mp-close" autoFocus aria-label="关闭播放器" title="关闭播放器（Esc）" onClick={closeDialog}>
            <CloseIcon />
          </button>
        </div>
      </header>
      <div className="media-player-stage">
        <video ref={videoRef} className="media-player-video" crossOrigin="anonymous" controls playsInline preload="metadata" poster={cover?.status === 'ready' ? cover.src : undefined} hidden={status === 'error'} aria-label={`${title} 内置播放器`} onLoadedMetadata={handleMetadata} onPlaying={handlePlaying} onError={handleVideoError} />
        {status === 'loading' && <div className="media-player-loading" role="status">
          <span className="media-player-spinner" aria-hidden="true" />
          <span>正在读取视频…</span>
        </div>}
        {status === 'error' && <div className="media-player-error">
          <div className="media-player-error-copy" role="alert">
            <span className="media-player-error-icon" aria-hidden="true"><AlertIcon /></span>
            <p className="media-player-error-title">无法内置播放此视频</p>
            <p className="media-player-error-text">{videoError || '内置播放器无法读取此视频。'} 文件：{title}</p>
          </div>
          <div className="media-player-error-actions">
            <button type="button" className="mp-primary" disabled={systemBusy || !canUseSystem} title={canUseSystem ? '用系统默认播放器打开此文件' : '系统播放器仅在桌面端可用'} onClick={() => void openWithSystem()}>
              <OpenIcon /><span>{systemBusy ? '正在打开…' : '用系统播放器打开'}</span>
            </button>
            <button type="button" onClick={loadSource}>重试内置播放</button>
            <button type="button" onClick={closeDialog}>关闭</button>
          </div>
          <p className="media-player-error-note">不会自动调用外部播放器；只有点击“用系统播放器打开”时才会交给系统默认程序。</p>
        </div>}
      </div>
      <footer className="media-player-foot">
        {systemError ? <p className="media-player-feedback" role="alert">系统打开失败：{systemError}</p>
          : systemNote ? <p className="media-player-note" role="status">{systemNote}</p>
            : <p className="media-player-hint">视频通过本机只读协议按需读取，不复制或上传。拖动进度和播放依赖协议分段读取；格式或编码不受支持时请改用系统播放器。</p>}
      </footer>
    </div>
  </dialog>;
}

type FirstMode = 'reset' | 'quiet' | 'manual';
type GroupMode = 'initial' | 'quiet' | 'manual';

function copyWorkspace(scope: string | undefined, path: string) {
  if (!scope || !path) return;
  try {
    const parts: unknown = JSON.parse(scope);
    if (Array.isArray(parts) && parts.length === 2 && typeof parts[0] === 'string' && /^[1-9]\d*$/.test(parts[0]) && parts[1] === path) {
      return {account: parts[0], root: path};
    }
  } catch { /* A non-workspace scope cannot authorize a local copy. */ }
}

/** 媒体库：面板显隐由父级视图控制，始终可挂载但不影响同页的下载与队列组件。按目录重置，只通过 desktop 适配器读取索引和操作媒体。 */
export default function MediaLibrary({path, groups, autoOpen=true, onLatest}: {path: string; groups?: Group[]; autoOpen?: boolean; onLatest?:(row:MediaRow)=>void}) {
  const [scope, setScope] = useState<'all' | 'group'>('all');
  const [groupPeer, setGroupPeer] = useState('');
  const [mediaGroups, setMediaGroups] = useState<MediaGroup[]>([]);
  const [groupsLoading, setGroupsLoading] = useState(false);
  const [groupsError, setGroupsError] = useState('');
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [applied, setApplied] = useState<MediaQuery>(DEFAULT_QUERY);
  const [filterError, setFilterError] = useState('');
  const [filterField, setFilterField] = useState<DraftField | undefined>(undefined);
  const [rows, setRows] = useState<MediaRow[]>([]);
  const [playId, setPlayId] = useState<number | null>(null);
  const [duplicate, setDuplicate] = useState<{row?: MediaRow; workspace: string; path: string} | null>(null);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');
  const media = useContext(MediaContext);
  const collection = media?.scope ? collectionStoreFor(media.scope) : undefined;
  const [copy, setCopy] = useState<{row: MediaRow; state: 'saving' | 'failed' | 'saved'}>();
  const copyLock = useRef<symbol | null>(null);
  const readPage = useCallback(async (filter: MediaFilter) => {
    if (!collection) return desktop.mediaPage(filter);
    await collection.load();
    const workspaceScope = collection.scope;
    const favoriteKeys = filter.favorites ? collection.favoriteKeys : undefined;
    return desktop.mediaPage({...filter, workspaceScope, favoriteKeys});
  }, [collection]);
  const [mediaLayout,setMediaLayout]=useState(()=>{
    try{return normalizeLayout(localStorage.getItem(LAYOUT_STORAGE_KEY))}catch{return '5'}
  });
  const [indexing, setIndexing] = useState(false);
  const [indexNote, setIndexNote] = useState('');
  const [actionError, setActionError] = useState('');
  const [thumbs, setThumbs] = useState<Map<number, ThumbEntry>>(() => new Map());
  const [pending, setPending] = useState<Set<number>>(() => new Set());
  const [viewport, setViewport] = useState({width: 0, height: 0});
  const [scrollTop, setScrollTop] = useState(0);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
  const [menu, setMenu] = useState<{x: number; y: number; id: number; bulk: boolean} | null>(null);
  const [pure, setPure] = useState(() => {
    try { return localStorage.getItem(PURE_STORAGE_KEY) === '1'; } catch { return false; }
  });

  const enabled = path !== '';
  const canPlayVideo = desktop.available();
  const canGlobalPreview = media !== null && canPlayVideo;
  const mountedRef = useRef(true);
  const pathRef = useRef(path);
  const generationRef = useRef(0);
  const rowsRef = useRef<MediaRow[]>([]);
  const moreRef = useRef(false);
  const moreSeqRef = useRef(0);
  const moreInflightRef = useRef(0);
  const moreErrorRef = useRef('');
  const firstSeqRef = useRef(0);
  const firstInflightRef = useRef(0);
  const appliedRef = useRef<MediaQuery>(DEFAULT_QUERY);
  const contentLoadedPathRef = useRef('');
  const groupsSeqRef = useRef(0);
  const groupsInflightRef = useRef(0);
  const pendingRef = useRef<Set<number>>(new Set());
  const thumbsRef = useRef<Map<number, ThumbEntry>>(new Map());
  const inflightRef = useRef<Set<number>>(new Set());
  const thumbEpochRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number | null>(null);
  const scrollTopRef = useRef(0);
  const pendingScrollTopRef = useRef<number | null>(null);
  const pendingAnchorRef = useRef<{id: number; offset: number} | null>(null);
  const metricsRef = useRef({cols: 1, stride: 1, gap: GAP, cardH: 0});
  const coverQueueRef = useRef<number[]>([]);
  const coverActiveRef = useRef<Map<number, CoverJob>>(new Map());
  const coverWantedRef = useRef<Set<number>>(new Set());
  const coverEpochRef = useRef(0);
  const pumpCoversRef = useRef<() => void>(() => {});
  const autoCheckRef = useRef<() => void>(() => {});
  const quietRefreshRef = useRef<() => void>(() => {});
  const anchorIdRef = useRef<number | null>(null);

  const commitRows = useCallback((next: MediaRow[]) => {
    if (collection?.ready) next = next.map(item => item.media_id ? {...item, favorite: collection.favorite(localRow(item, 0))} : item);
    rowsRef.current = next;
    if (mountedRef.current) setRows(next);
  }, [collection]);

  const updateMore = useCallback((value: boolean) => {
    moreRef.current = value;
    if (mountedRef.current) setMore(value);
  }, []);

  function scrollToTop() {
    const element = scrollRef.current;
    if (element) element.scrollTop = 0;
    scrollTopRef.current = 0;
    if (mountedRef.current) setScrollTop(0);
  }
  function rememberSelectionAnchor(row: MediaRow) {
    anchorIdRef.current = row.id;
  }
  function setRowChecked(row: MediaRow, checked: boolean) {
    setSelectedIds(prev => {
      if (checked) {
        if (prev.has(row.id)) return prev;
        if (prev.size >= MAX_SELECTION) return prev;
        const next = new Set(prev);
        next.add(row.id);
        return next;
      }
      if (!prev.has(row.id)) return prev;
      const next = new Set(prev);
      next.delete(row.id);
      return next;
    });
    rememberSelectionAnchor(row);
  }
  function toggleRowSelected(row: MediaRow) {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(row.id)) next.delete(row.id);
      else if (next.size < MAX_SELECTION) next.add(row.id);
      return next;
    });
    rememberSelectionAnchor(row);
  }
  /** 范围选择保留上次切换行的锚点；锚点失效时以当前行重新建立，滚动或虚拟化不影响。 */
  function selectRange(row: MediaRow) {
    const list = rowsRef.current;
    const index = list.findIndex(item => item.id === row.id);
    if (index < 0) return;
    let anchorIndex = anchorIdRef.current === null ? -1 : list.findIndex(item => item.id === anchorIdRef.current);
    if (anchorIndex < 0) {
      anchorIndex = index;
      anchorIdRef.current = row.id;
    }
    const start = Math.min(anchorIndex, index);
    const end = Math.max(anchorIndex, index);
    setSelectedIds(prev => {
      const next = new Set(prev);
      for (let i = start; i <= end; i += 1) {
        const id = list[i].id;
        if (next.has(id)) continue;
        if (next.size >= MAX_SELECTION) break;
        next.add(id);
      }
      return next;
    });
  }
  function selectAllRows() {
    const list = rowsRef.current;
    if (!list.length) return;
    const allSelected = list.every(row => selectedIds.has(row.id));
    if (allSelected) {
      clearSelection();
      return;
    }
    setSelectedIds(prev => {
      const next = new Set(prev);
      for (const row of list) {
        if (next.size >= MAX_SELECTION) break;
        next.add(row.id);
      }
      return next;
    });
    if (anchorIdRef.current === null) anchorIdRef.current = list[0].id;
  }
  function clearSelection() {
    setSelectedIds(new Set());
    anchorIdRef.current = null;
  }

  useEffect(() => {
    setSelectedIds(prev => {
      if (!prev.size) return prev;
      const live = new Set(rows.map(row => row.id));
      let changed = false;
      const next = new Set<number>();
      for (const id of prev) {
        if (live.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
    const anchor = anchorIdRef.current;
    if (anchor !== null && !rows.some(row => row.id === anchor)) anchorIdRef.current = null;
  }, [rows]);
  useEffect(() => {
    if (menu && !rows.some(row => row.id === menu.id)) setMenu(null);
  }, [menu, rows]);

  const putThumb = useCallback((id: number, entry: ThumbEntry, limit = THUMB_CACHE_LIMIT) => {
    const next = new Map(thumbsRef.current);
    if (!next.has(id) && next.size >= limit) {
      const oldest = next.keys().next().value;
      if (oldest !== undefined) next.delete(oldest);
    }
    next.delete(id);
    next.set(id, entry);
    thumbsRef.current = next;
    if (mountedRef.current) setThumbs(next);
  }, []);

  const dropThumb = useCallback((id: number) => {
    if (!thumbsRef.current.has(id)) return;
    const next = new Map(thumbsRef.current);
    next.delete(id);
    thumbsRef.current = next;
    if (mountedRef.current) setThumbs(next);
  }, []);

  const loadThumb = useCallback((id: number, force = false) => {
    const existing = thumbsRef.current.get(id);
    if (!force && existing) return;
    const inflight = inflightRef.current;
    if (inflight.has(id)) return;
    const epoch = thumbEpochRef.current;
    inflight.add(id);
    putThumb(id, {status: 'loading'});
    desktop.mediaAction(id, 'thumb').then(result => {
      if (!mountedRef.current || epoch !== thumbEpochRef.current) return;
      const src = typeof result === 'string' ? result.trim() : '';
      if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(src)) putThumb(id, {status: 'ready', src});
      else putThumb(id, {status: 'error', message: '缩略图不可用'});
    }).catch(reason => {
      if (!mountedRef.current || epoch !== thumbEpochRef.current) return;
      putThumb(id, {status: 'error', message: String(reason)});
    }).finally(() => {
      inflight.delete(id);
    });
  }, [putThumb]);

  const onThumbError = useCallback((id: number) => {
    if (!mountedRef.current) return;
    putThumb(id, {status: 'error', message: '缩略图不可用'});
  }, [putThumb]);

  const pumpCovers = useCallback(() => {
    const active = coverActiveRef.current;
    const queue = coverQueueRef.current;
    if (!mountedRef.current || !desktop.available()) return;
    while (active.size < VIDEO_COVER_CONCURRENCY && queue.length > 0) {
      const id = queue.shift()!;
      if (!coverWantedRef.current.has(id) || active.has(id)) continue;
      const cached = thumbsRef.current.get(id);
      if (cached && cached.status !== 'loading') continue;
      if (!cached) putThumb(id, {status: 'loading'}, VIDEO_COVER_CACHE_LIMIT);
      const epoch = coverEpochRef.current;
      const row = rowsRef.current.find(item => item.id === id);
      if (!row) continue;
      const job = startLocalVideoCover(collection?.scope, localRow(row, 0), cache);
      active.set(id, job);
      void job.promise.then(entry => {
        if (active.get(id) !== job) return;
        active.delete(id);
        if (!mountedRef.current || epoch !== coverEpochRef.current) return;
        if (entry) putThumb(id, entry, VIDEO_COVER_CACHE_LIMIT);
        pumpCoversRef.current();
      });
    }
  }, [putThumb, collection]);
  pumpCoversRef.current = pumpCovers;

  const onCoverVisibility = useCallback((id: number, visible: boolean) => {
    if (!mountedRef.current || !desktop.available()) return;
    const wanted = coverWantedRef.current;
    if (visible) {
      wanted.add(id);
      const cached = thumbsRef.current.get(id);
      if (cached && cached.status !== 'loading') return;
      if (coverActiveRef.current.has(id)) return;
      if (!coverQueueRef.current.includes(id)) coverQueueRef.current.push(id);
      if (!cached) putThumb(id, {status: 'loading'}, VIDEO_COVER_CACHE_LIMIT);
      pumpCoversRef.current();
      return;
    }
    wanted.delete(id);
    const active = coverActiveRef.current.get(id);
    if (active) {
      coverActiveRef.current.delete(id);
      active.cancel();
      if (thumbsRef.current.get(id)?.status === 'loading') dropThumb(id);
      pumpCoversRef.current();
      return;
    }
    if (coverQueueRef.current.includes(id)) coverQueueRef.current = coverQueueRef.current.filter(value => value !== id);
    dropThumb(id); // Revalidate authorization and file identity on re-entry.
  }, [dropThumb, putThumb]);

  const cancelCovers = useCallback(() => {
    coverEpochRef.current++;
    coverWantedRef.current = new Set();
    coverQueueRef.current = [];
    const active = coverActiveRef.current;
    coverActiveRef.current = new Map();
    for (const job of active.values()) job.cancel();
  }, []);

  const retryCover = useCallback((id: number) => {
    if (!mountedRef.current || !desktop.available()) return;
    dropThumb(id);
    onCoverVisibility(id, true);
  }, [dropThumb, onCoverVisibility]);

  /** 将后台安静刷新得到的第一页按 id 去重后合并；默认排序新记录置顶，其余排序按当前排序键插入，并尽量保持滚动锚点。 */
  function mergeQuietRows(incomingRows: MediaRow[], resultMore: boolean, sort: MediaSort) {
    const current = rowsRef.current;
    const fresh = dedupeRows(incomingRows);
    if (current.length === 0) {
      const first = fresh.slice(0, PAGE_SIZE);
      commitRows(first);
      updateMore(Boolean(resultMore) && first.length > 0);
      return;
    }
    const measured = new Map(fresh.filter(row => (row.durationMs ?? 0) > 0).map(row => [row.id, row]));
    let durationChanged = false;
    const updated = current.map(row => {
      const match = measured.get(row.id);
      if (!match || (row.durationMs ?? 0) > 0 || row.media_id !== match.media_id || row.finished !== match.finished || row.bytes !== match.bytes) return row;
      durationChanged = true;
      return {...row, durationMs: match.durationMs};
    });
    const seen = new Set(current.map(item => item.id));
    let next: MediaRow[];
    if (sort === 'default') {
      const added = fresh.filter(item => !seen.has(item.id));
      if (added.length === 0 && !durationChanged) return;
      next = [...added, ...updated];
    } else {
      next = updated;
      let changed = durationChanged;
      for (const row of fresh) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        changed = true;
        const index = next.findIndex(item => compareBySort(row, item, sort) < 0);
        if (index < 0) next.push(row);
        else next.splice(index, 0, row);
      }
      if (!changed) return;
    }
    const element = scrollRef.current;
    const {cols, stride} = metricsRef.current;
    let anchor: {id: number; offset: number} | null = null;
    if (element && element.scrollTop > 0 && cols > 0 && stride > 0) {
      const top = element.scrollTop;
      const rowIndex = Math.min(
        Math.max(0, Math.floor(top / stride)),
        Math.max(0, Math.ceil(current.length / cols) - 1),
      );
      const item = current[Math.min(current.length - 1, rowIndex * cols)];
      if (item) anchor = {id: item.id, offset: top - rowIndex * stride};
    }
    if (anchor) {
      const nextIndex = next.findIndex(item => item.id === anchor.id);
      if (nextIndex >= 0) {
        const nextRow = Math.floor(nextIndex / cols);
        pendingScrollTopRef.current = Math.max(0, nextRow * stride + anchor.offset);
      }
    }
    commitRows(next);
  }

  async function loadFirstPage(query: MediaQuery, mode: FirstMode): Promise<void> {
    if (!mountedRef.current || !desktop.available()) return;
    const dir = pathRef.current;
    if (!dir) return;
    if (mode !== 'reset') {
      if (firstInflightRef.current !== 0 || moreInflightRef.current !== 0) return;
      if (mode === 'quiet' && document.visibilityState === 'hidden') return;
    }
    if (mode !== 'reset' && collection) {
      // Foreground/manual refresh also revalidates files already visible,
      // including those beyond the first SQL page.
      for (const id of coverWantedRef.current) {
        if (coverActiveRef.current.has(id)) continue;
        dropThumb(id);
        onCoverVisibility(id, true);
      }
    }
    if (mode === 'reset') {
      generationRef.current += 1;
      moreSeqRef.current += 1;
      moreInflightRef.current = 0;
      moreErrorRef.current = '';
      cancelCovers();
      pendingScrollTopRef.current = null;
      updateMore(false);
      commitRows([]);
      scrollToTop();
      if (mountedRef.current) {
        setLoadingMore(false);
        setMoreError('');
        setError('');
        setLoading(true);
      }
      contentLoadedPathRef.current = dir;
    } else if (mode === 'manual') {
      moreErrorRef.current = '';
      if (mountedRef.current) {
        setMoreError('');
        setError('');
      }
    }
    const gen = generationRef.current;
    const token = ++firstSeqRef.current;
    firstInflightRef.current = token;
    try {
      const result = await readPage(makeMediaFilter(query, 0));
      if (!mountedRef.current || gen !== generationRef.current || dir !== pathRef.current || token !== firstInflightRef.current) return;
      const incoming = Array.isArray(result?.rows) ? dedupeRows(result.rows) : [];
      const resultMore = Boolean(result?.more) || incoming.length > PAGE_SIZE;
      if (mode === 'reset') {
        const first = incoming.slice(0, PAGE_SIZE);
        commitRows(first);
        updateMore(resultMore && first.length > 0);
      } else {
        mergeQuietRows(incoming, resultMore, query.sort);
      }
      setError('');
    } catch (reason) {
      if (mountedRef.current && gen === generationRef.current && dir === pathRef.current && token === firstInflightRef.current && mode !== 'quiet') {
        setError(String(reason));
      }
    } finally {
      if (firstInflightRef.current === token) {
        firstInflightRef.current = 0;
        if (mode === 'reset' && mountedRef.current) setLoading(false);
      }
    }
  }

  const loadMore = useCallback(async (): Promise<void> => {
    if (!mountedRef.current || !desktop.available()) return;
    const dir = pathRef.current;
    if (!dir) return;
    if (firstInflightRef.current !== 0 || moreInflightRef.current !== 0) return;
    if (!moreRef.current || moreErrorRef.current) return;
    const current = rowsRef.current;
    if (current.length === 0) return;
    const last = current[current.length - 1];
    const before = last.id;
    if (!Number.isSafeInteger(before) || before <= 0) {
      updateMore(false);
      return;
    }
    const gen = generationRef.current;
    const query = appliedRef.current;
    const sort = query.sort;
    const cursorValue = cursorValueOf(last, sort);
    if (sort !== 'default' && !validCursorValue(cursorValue)) {
      updateMore(false);
      return;
    }
    const token = ++moreSeqRef.current;
    moreInflightRef.current = token;
    if (mountedRef.current) {
      setLoadingMore(true);
      setMoreError('');
    }
    try {
      const result = await readPage(makeMediaFilter(query, before, sort === 'default' ? undefined : cursorValue));
      if (!mountedRef.current || gen !== generationRef.current || dir !== pathRef.current || token !== moreInflightRef.current) return;
      const raw = Array.isArray(result?.rows) ? result.rows : [];
      const latest = rowsRef.current;
      const seen = new Set(latest.map(item => item.id));
      const older: MediaRow[] = [];
      for (const row of raw) {
        if (!validMediaRow(row)) continue;
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        older.push(row);
      }
      if (older.length === 0) {
        updateMore(false);
        return;
      }
      const next = [...latest, ...older];
      const nextCursor = next[next.length - 1]?.id ?? 0;
      const progressed = nextCursor > 0 && nextCursor !== before;
      commitRows(next);
      const hasMore = (Boolean(result?.more) || raw.length > PAGE_SIZE) && progressed;
      updateMore(hasMore);
    } catch (reason) {
      if (mountedRef.current && gen === generationRef.current && dir === pathRef.current && token === moreInflightRef.current) {
        const message = String(reason);
        moreErrorRef.current = message;
        setMoreError(message);
      }
    } finally {
      if (moreInflightRef.current === token) {
        moreInflightRef.current = 0;
        if (mountedRef.current) setLoadingMore(false);
      }
    }
  }, [commitRows, updateMore, readPage]);
  function retryMore() {
    if (!path || loading || loadingMore) return;
    moreErrorRef.current = '';
    setMoreError('');
    void loadMore();
  }

  function retryLoad() {
    if (!path || loading) return;
    const hasRows = rowsRef.current.length > 0;
    setActionError('');
    void loadFirstPage(appliedRef.current, hasRows ? 'manual' : 'reset');
  }

  function autoCheck() {
    if (!mountedRef.current || !desktop.available() || !pathRef.current || !autoOpen) return;
    if (!moreRef.current || moreErrorRef.current) return;
    if (firstInflightRef.current !== 0 || moreInflightRef.current !== 0) return;
    if (rowsRef.current.length === 0) return;
    const element = scrollRef.current;
    if (!element || element.clientHeight <= 0) return;
    if (element.scrollHeight - element.scrollTop - element.clientHeight <= LOAD_AHEAD_PX) {
      void loadMore();
    }
  }
  autoCheckRef.current = autoCheck;

  async function fetchGroups(mode: GroupMode): Promise<void> {
    if (!mountedRef.current || !desktop.available()) return;
    const dir = pathRef.current;
    if (!dir) return;
    if (mode === 'quiet') {
      if (groupsInflightRef.current !== 0) return;
      if (document.visibilityState === 'hidden') return;
    }
    const token = ++groupsSeqRef.current;
    groupsInflightRef.current = token;
    if (mode === 'initial' && mountedRef.current) {
      setGroupsLoading(true);
      setGroupsError('');
    } else if (mode === 'manual' && mountedRef.current) {
      setGroupsError('');
    }
    try {
      const result = await desktop.mediaGroups();
      if (!mountedRef.current || dir !== pathRef.current || token !== groupsInflightRef.current) return;
      const list = Array.isArray(result)
        ? result.filter(item => item && typeof item.peer === 'string' && typeof item.count === 'number' && item.count > 0)
        : [];
      setMediaGroups(list);
      setGroupsError('');
    } catch (reason) {
      if (mountedRef.current && dir === pathRef.current && token === groupsInflightRef.current && mode !== 'quiet') {
        setGroupsError(String(reason));
      }
    } finally {
      if (groupsInflightRef.current === token) {
        groupsInflightRef.current = 0;
        if (mode === 'initial' && mountedRef.current) setGroupsLoading(false);
      }
    }
  }

  async function handleRefresh(): Promise<void> {
    if (!path || loading || refreshing || groupsLoading || loadingMore) return;
    setRefreshing(true);
    try {
      await Promise.all([
        fetchGroups('manual'),
        loadFirstPage(appliedRef.current, 'manual'),
      ]);
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }

  quietRefreshRef.current = () => {
    if (!mountedRef.current || !pathRef.current || !desktop.available()) return;
    if (document.visibilityState !== 'visible') return;
    void fetchGroups('quiet');
    void loadFirstPage(appliedRef.current, 'quiet');
  };

  function startQuery(filter: MediaQuery) {
    if (!path) return;
    setFilterError('');
    setFilterField(undefined);
    setActionError('');
    setError('');
    clearSelection();
    setMenu(null);
    appliedRef.current = filter;
    setApplied(filter);
    void loadFirstPage(filter, 'reset');
  }

  async function indexTimes() {
    setIndexing(true);
    setIndexNote('');
    try {
      const result = await desktop.indexDuration();
      if (path !== pathRef.current) return;
      setIndexNote(`新增 ${result.added} 条，未识别 ${result.unknown} 条。`);
      startQuery(appliedRef.current);
    } catch (e) {
      if (path === pathRef.current) setActionError(String(e));
    } finally {
      if (mountedRef.current) setIndexing(false);
    }
  }

  function patchDraft(patch: Partial<Draft>) {
    setDraft(previous => ({...previous, ...patch}));
    if (filterError) {
      setFilterError('');
      setFilterField(undefined);
    }
  }

  function applyScope(next: 'all' | 'group', peer: string) {
    if (!path || loading) return;
    if (next === 'group') {
      if (!peer) return;
      setScope('group');
      setGroupPeer(peer);
      setDraft(previous => ({...previous, peer}));
      startQuery({...appliedRef.current, peer});
      return;
    }
    setScope('all');
    setGroupPeer('');
    setDraft(previous => ({...previous, peer: ''}));
    startQuery({...appliedRef.current, peer: ''});
  }

  function chooseScope(next: 'all' | 'group') {
    if (next === scope) return;
    if (next === 'group') {
      const peer = mediaGroups.some(item => item.peer === groupPeer) ? groupPeer : mediaGroups[0]?.peer;
      if (peer) applyScope('group', peer);
      return;
    }
    applyScope('all', '');
  }

  function chooseCategory(category: MediaCategory) {
    if (!path || loading || appliedRef.current.category === category) return;
    startQuery({...appliedRef.current, category});
  }

  function chooseSort(sort: MediaSort) {
    if (!path || loading || appliedRef.current.sort === sort) return;
    startQuery({...appliedRef.current, sort});
  }

  function submitFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!path || loading) return;
    const parsed = parseDraft(draft);
    if ('error' in parsed) {
      setFilterError(parsed.error);
      setFilterField(parsed.field);
      return;
    }
    const filter: MediaQuery = {...parsed.filter, category: appliedRef.current.category, sort: appliedRef.current.sort, ...(scope === 'group' && groupPeer ? {peer: groupPeer} : {})};
    startQuery(filter);
  }

  function resetFilters() {
    if (!path || loading) return;
    setDraft(EMPTY_DRAFT);
    setScope('all');
    setGroupPeer('');
    startQuery(DEFAULT_QUERY);
  }

  function addPending(id: number, pendingSet: Set<number>) {
    pendingSet.add(id);
    setPending(new Set(pendingSet));
    setActionError('');
  }

  async function runAction(row: MediaRow, action: Extract<MediaAction, 'favorite' | 'unfavorite' | 'open' | 'folder'>) {
    if (!path) return;
    const pendingSet = pendingRef.current;
    if (pendingSet.has(row.id)) return;
    if (collection && row.media_id && (action === 'favorite' || action === 'unfavorite')) {
      collection.setFavorites([localRow(row, 0)], action === 'favorite');
      return;
    }
    addPending(row.id, pendingSet);
    const dir = pathRef.current;
    try {
      const result = await desktop.mediaAction(row.id, action);
      if (!mountedRef.current || dir !== pathRef.current) return;
      const message = typeof result === 'string' ? result.trim() : '';
      if (message) {
        setActionError(message);
        return;
      }
      if (action === 'favorite' || action === 'unfavorite') {
        const favorite = action === 'favorite';
        let next = rowsRef.current.map(item => item.id === row.id ? {...item, favorite} : item);
        if (appliedRef.current.favorites && !favorite) next = next.filter(item => item.id !== row.id);
        commitRows(next);
      }
    } catch (reason) {
      if (mountedRef.current && dir === pathRef.current) setActionError(String(reason));
    } finally {
      pendingSet.delete(row.id);
      if (mountedRef.current && dir === pathRef.current) setPending(new Set(pendingRef.current));
    }
  }

  /** 批量收藏：已全部收藏时全部取消，否则只收藏尚未收藏的项；单个失败不阻断其余项。 */
  async function runBatchFavorite(targets: MediaRow[]) {
    if (!path || !targets.length) return;
    const active = targets.filter(row => !pendingRef.current.has(row.id));
    if (!active.length) return;
    const allFavorite = active.every(row => row.favorite);
    const favorite = !allFavorite;
    const changes = active.filter(row => row.favorite !== favorite);
    if (!changes.length) return;
    if (collection && changes.every(row => row.media_id)) {
      collection.setFavorites(changes.map((row, index) => localRow(row, index)), favorite);
      return;
    }
    const pendingSet = pendingRef.current;
    for (const row of changes) pendingSet.add(row.id);
    setPending(new Set(pendingSet));
    setActionError('');
    const dir = pathRef.current;
    let cursor = 0;
    let failed = 0;
    let firstError = '';
    async function worker() {
      while (cursor < changes.length) {
        const row = changes[cursor++];
        try {
          const result = await desktop.mediaAction(row.id, favorite ? 'favorite' : 'unfavorite');
          if (!mountedRef.current || dir !== pathRef.current) return;
          const message = typeof result === 'string' ? result.trim() : '';
          if (message) {
            failed += 1;
            if (!firstError) firstError = message;
            continue;
          }
          let next = rowsRef.current.map(item => item.id === row.id ? {...item, favorite} : item);
          if (appliedRef.current.favorites && !favorite) next = next.filter(item => item.id !== row.id);
          commitRows(next);
        } catch (reason) {
          if (!mountedRef.current || dir !== pathRef.current) return;
          failed += 1;
          if (!firstError) firstError = String(reason);
        }
      }
    }
    try {
      const count = Math.min(BATCH_FAVORITE_CONCURRENCY, changes.length);
      await Promise.all(Array.from({length: count}, () => worker()));
    } finally {
      for (const row of changes) pendingSet.delete(row.id);
      if (mountedRef.current && dir === pathRef.current) {
        setPending(new Set(pendingRef.current));
        if (failed > 0) setActionError(`批量收藏有 ${failed} 项未能完成${firstError ? `：${firstError}` : ''}。`);
      }
    }
  }

  async function locate(row: MediaRow) {
    if (!path) return;
    const pendingSet = pendingRef.current;
    if (pendingSet.has(row.id)) return;
    addPending(row.id, pendingSet);
    const dir = pathRef.current;
    try {
      await desktop.openMessage(row.id);
    } catch (reason) {
      if (mountedRef.current && dir === pathRef.current) setActionError(String(reason));
    } finally {
      pendingSet.delete(row.id);
      if (mountedRef.current && dir === pathRef.current) setPending(new Set(pendingRef.current));
    }
  }

  function onFavorite(row: MediaRow) {
    void runAction(row, row.favorite ? 'unfavorite' : 'favorite');
  }
  function openFolderRow(row: MediaRow) {
    if (!media) { void runAction(row, 'folder'); return; }
    const index = rowsRef.current.findIndex(item => item.id === row.id);
    try { media.folder(playerRowOf(row, Math.max(0, index))); } catch (reason) { setActionError(String(reason)); }
  }
  function onAction(row: MediaRow, action: Extract<MediaAction, 'open' | 'folder'>) {
    if (action === 'folder') { openFolderRow(row); return; }
    void runAction(row, action);
  }
  function onLocate(row: MediaRow) {
    void locate(row);
  }
  function playerRowOf(row: MediaRow, index: number): Row {
    const thumb = thumbsRef.current.get(row.id);
    return localRow(row, index, thumb?.status === 'ready' ? thumb.src : undefined);
  }
  function openInGlobalPlayer(row: MediaRow) {
    if (!media || !canPlayVideo) return;
    const kind = kindOf(row.format);
    if (kind !== 'image' && kind !== 'video') return;
    const list = rowsRef.current.length > 0 ? rowsRef.current : [row];
    const globalRows = list.map((item, index) => playerRowOf(item, index));
    const target = globalRows.find(item => item.localId === row.id) ?? playerRowOf(row, list.length);
    media.open(target, globalRows.some(item => item.localId === target.localId) ? globalRows : [...globalRows, target]);
  }
  function isPreviewableRow(row: MediaRow) {
    const kind = kindOf(row.format);
    return (kind === 'image' && canGlobalPreview) || (kind === 'video' && (canGlobalPreview || canPlayVideo));
  }
  function openSelectedPreview(targets: MediaRow[]) {
    if (!media || !canPlayVideo || !targets.length) return;
    const list = targets.filter(row => {
      const kind = kindOf(row.format);
      return kind === 'image' || kind === 'video';
    });
    if (!list.length) return;
    const globalRows = list.map((item, index) => playerRowOf(item, index));
    media.open(globalRows[0], globalRows);
  }
  function onPlay(row: MediaRow) {
    const kind = kindOf(row.format);
    if (kind !== 'image' && kind !== 'video') return;
    if (canGlobalPreview) {
      openInGlobalPlayer(row);
      return;
    }
    if (!path || !canPlayVideo || kind !== 'video') return;
    setPlayId(row.id);
  }
  function captureScrollAnchor() {
    const element = scrollRef.current;
    const {cols, stride, cardH} = metricsRef.current;
    const list = rowsRef.current;
    pendingAnchorRef.current = null;
    if (element && element.scrollTop > 0 && cols > 0 && stride > 0 && cardH > 0 && list.length > 0) {
      const top = element.scrollTop;
      const totalRows = Math.ceil(list.length / cols);
      const rowIndex = Math.min(Math.max(0, Math.floor(top / stride)), Math.max(0, totalRows - 1));
      const item = list[Math.min(list.length - 1, rowIndex * cols)];
      if (item) pendingAnchorRef.current = {id: item.id, offset: Math.max(0, top - rowIndex * stride)};
    }
  }
  function chooseLayout(next: string) {
    if (next === mediaLayout) return;
    captureScrollAnchor();
    setMediaLayout(next);
    try { localStorage.setItem(LAYOUT_STORAGE_KEY, next); } catch { /* 无可用本地存储时仅当前会话生效 */ }
  }
  function togglePure() {
    captureScrollAnchor();
    setPure(previous => {
      const next = !previous;
      try { localStorage.setItem(PURE_STORAGE_KEY, next ? '1' : '0'); } catch { /* 无可用本地存储时仅当前会话生效 */ }
      return next;
    });
  }

  // 切换列数或网格/列表时按同一锚点卡片与行内偏移恢复滚动位置。
  useLayoutEffect(() => {
    const anchor = pendingAnchorRef.current;
    if (!anchor) return;
    pendingAnchorRef.current = null;
    const element = scrollRef.current;
    if (!element) return;
    const index = rowsRef.current.findIndex(item => item.id === anchor.id);
    if (index < 0) return;
    const {cols, stride, cardH} = metricsRef.current;
    if (cols <= 0 || stride <= 0) return;
    const offset = Math.min(Math.max(0, anchor.offset), Math.max(0, cardH * 0.5));
    const target = Math.floor(index / cols) * stride + offset;
    const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
    const top = Math.min(Math.max(0, target), maxTop);
    element.scrollTop = top;
    scrollTopRef.current = top;
    setScrollTop(top);
  }, [mediaLayout, pure, viewport.width, viewport.height]);

  useLayoutEffect(() => {
    const pendingTop = pendingScrollTopRef.current;
    if (pendingTop === null) return;
    pendingScrollTopRef.current = null;
    const element = scrollRef.current;
    if (!element) return;
    const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
    const top = Math.min(Math.max(0, pendingTop), maxTop);
    element.scrollTop = top;
    scrollTopRef.current = top;
    setScrollTop(top);
  }, [rows]);

  useLayoutEffect(() => {
    pathRef.current = path;
    generationRef.current += 1;
    firstSeqRef.current += 1;
    firstInflightRef.current = 0;
    moreSeqRef.current += 1;
    moreInflightRef.current = 0;
    moreErrorRef.current = '';
    contentLoadedPathRef.current = '';
    groupsSeqRef.current += 1;
    groupsInflightRef.current = 0;
    thumbEpochRef.current += 1;
    cancelCovers();
    pendingScrollTopRef.current = null;
    pendingAnchorRef.current = null;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    pendingRef.current = new Set();
    thumbsRef.current = new Map();
    inflightRef.current = new Set();
    rowsRef.current = [];
    moreRef.current = false;
    appliedRef.current = DEFAULT_QUERY;
    scrollTopRef.current = 0;
    setPlayId(null);
    setDuplicate(null);
    setMediaGroups([]);
    setGroupsLoading(false);
    setGroupsError('');
    setDraft(EMPTY_DRAFT);
    setScope('all');
    setGroupPeer('');
    setApplied(DEFAULT_QUERY);
    setFilterError('');
    setFilterField(undefined);
    setActionError('');
    setError('');
    setLoading(false);
    setLoadingMore(false);
    setMoreError('');
    setMore(false);
    setIndexNote('');
    setRefreshing(false);
    setPending(new Set());
    anchorIdRef.current = null;
    setSelectedIds(new Set());
    setMenu(null);
    setThumbs(new Map());
    copyLock.current = null;
    setCopy(undefined);
    setRows([]);
    scrollToTop();
  }, [path, cancelCovers, collection]);
  useLayoutEffect(() => {
    if (!autoOpen) setDuplicate(null);
  }, [autoOpen]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      thumbEpochRef.current += 1;
      cancelCovers();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [cancelCovers]);

  useEffect(() => {
    if (!collection) return;
    let version = collection.favoriteVersion;
    return collection.subscribe(() => {
      if (!mountedRef.current || version === collection.favoriteVersion) return;
      version = collection.favoriteVersion;
      // Invalidate in-flight cursor requests, not just visible stars: newly
      // selected resources can sort before or after any already loaded page.
      if (appliedRef.current.favorites) void loadFirstPage(appliedRef.current, 'reset');
      else if (rowsRef.current.length) commitRows(rowsRef.current);
    });
  }, [collection, commitRows]);

  useEffect(() => {
    if (!path || !autoOpen || !desktop.available()) return;
    if (contentLoadedPathRef.current !== path) {
      void fetchGroups('initial');
      void loadFirstPage(appliedRef.current, 'reset');
    } else {
      void fetchGroups('quiet');
      void loadFirstPage(appliedRef.current, 'quiet');
    }
    // 仅响应目录/视图进入变化，刷新与轮询由独立函数负责。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, autoOpen, collection]);

  useEffect(() => {
    if (!path || !autoOpen || !desktop.available()) return;
    const tick = () => {
      if (document.visibilityState !== 'visible') return;
      quietRefreshRef.current();
      autoCheckRef.current();
    };
    const timer = window.setInterval(tick, FOREGROUND_CHECK_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [path, autoOpen]);

  useEffect(() => {
    if (!path || !autoOpen) return;
    autoCheckRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, autoOpen, rows, more, loading, loadingMore, moreError, viewport.width, viewport.height]);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const measure = () => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      setViewport(previous => previous.width === width && previous.height === height ? previous : {width, height});
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [path, autoOpen]);

  function handleScroll() {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const element = scrollRef.current;
      if (!element) return;
      const top = element.scrollTop;
      scrollTopRef.current = top;
      if (mountedRef.current) setScrollTop(top);
      autoCheckRef.current();
    });
  }

  const videoRows = rows.filter(row => kindOf(row.format) === 'video');
  let playRow: MediaRow | null = null;
  if (playId !== null) {
    const found = rows.find(row => row.id === playId);
    if (found && kindOf(found.format) === 'video') playRow = found;
  }

  useEffect(() => {
    if (playId !== null && !playRow) setPlayId(null);
  }, [playId, playRow]);

  const width = Math.max(0, viewport.width - GRID_PAD_X * 2);
  const isList = mediaLayout === 'list';
  const automaticCols=width>0?Math.max(1,Math.floor((width+GAP)/(MIN_CARD+GAP))):1;
  const requestedCols=Math.min(8,Math.max(3,Number(mediaLayout)||5));
  const cols=isList?1:Math.min(requestedCols,automaticCols);
  const gap=isList?LIST_GAP:GAP;
  const cardW=isList?width:(width>0?(width-(cols-1)*GAP)/cols:MIN_CARD);
  const thumbH=isList?LIST_THUMB_H:Math.max(56,Math.round(cardW*0.625));
  const metaH = pure ? PURE_META_H : META_H;
  const cardH=isList?LIST_CARD_H:thumbH+metaH;
  const stride = cardH + gap;
  metricsRef.current = {cols, stride, gap, cardH};
  const totalRows = Math.ceil(rows.length / cols);
  const viewH = viewport.height > 0 ? viewport.height : 480;
  const maxTop = Math.max(0, totalRows * stride - gap - viewH);
  const scrollPosition = Math.min(Math.max(0, scrollTop), maxTop);
  const startRow = totalRows === 0 ? 0 : Math.max(0, Math.min(totalRows - 1, Math.floor(scrollPosition / stride) - OVERSCAN_ROWS));
  const endRow = totalRows === 0 ? 0 : Math.min(totalRows, Math.max(startRow + 1, Math.ceil((scrollPosition + viewH) / stride) + OVERSCAN_ROWS));
  const visibleRows = rows.slice(startRow * cols, Math.min(rows.length, endRow * cols));
  const topPad = startRow * stride;
  const bottomPad = Math.max(0, (totalRows - endRow) * stride);
  const gridStyle = {
    gap: `${gap}px`,
    gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
    gridAutoRows: `${cardH}px`,
    paddingTop: `${topPad}px`,
    paddingBottom: `${bottomPad}px`,
    '--thumb-h': `${thumbH}px`,
    '--thumb-w': isList ? `${LIST_THUMB_W}px` : '100%',
    '--card-h': `${cardH}px`,
  } as CSSProperties;

  const active = hasActiveFilter(applied);
  const groupMode = scope === 'group' && groupPeer !== '';
  const groupName = (peer: string) => {
    const found = groups?.find(group => group.id === peer);
    if (!found) return peer;
    return found.title || (found.username ? `@${found.username}` : peer);
  };
  const advancedCount = [
    applied.query, applied.from, applied.to, applied.format, applied.min, applied.max,
    applied.favorites ? 1 : 0, applied.minMs, applied.maxMs, !groupMode ? applied.peer : '',
  ].filter(Boolean).length;
  let summaryStatus: string;
  if (!enabled) summaryStatus = '选择目录后可用';
  else if (loading && rows.length === 0) summaryStatus = '读取中…';
  else if (error && rows.length === 0) summaryStatus = '读取失败';
  else if (refreshing) summaryStatus = `已加载 ${rows.length} 项 · 刷新中…`;
  else if (loadingMore) summaryStatus = `已加载 ${rows.length} 项 · 加载更多中…`;
  else if (rows.length === 0) summaryStatus = active ? '无匹配结果' : '暂无媒体';
  else summaryStatus = `已加载 ${rows.length} 项${more ? ' · 向下滚动继续加载' : ' · 已全部加载'}`;

  const invalid = (field: DraftField) => filterField === field ? true : undefined;
  const emptyMessage = groupMode
    ? `当前群组「${groupName(groupPeer)}」在此条件下没有媒体，可切换群组、调整筛选或重置。`
    : '当前筛选条件下没有结果，可调整条件或重置筛选。';

  const selectedRows = rows.filter(row => selectedIds.has(row.id));
  const selectedBytes = selectedRows.reduce((sum, row) => sum + row.bytes, 0);
  const allSelectedFavorite = selectedRows.length > 0 && selectedRows.every(row => row.favorite);
  const allLoadedSelected = rows.length > 0 && rows.every(row => selectedIds.has(row.id));
  const selectionFull = selectedIds.size >= MAX_SELECTION;
  const selectionBusy = selectedRows.some(row => pending.has(row.id));
  const menuRow = menu ? rows.find(row => row.id === menu.id) : undefined;
  const menuTargets: MediaRow[] = menuRow && menu
    ? (menu.bulk ? rows.filter(row => selectedIds.has(row.id)) : [menuRow])
    : [];
  if (menuRow && menu && menu.bulk && !menuTargets.some(row => row.id === menuRow.id)) menuTargets.push(menuRow);

  function openMenu(x: number, y: number, row: MediaRow, isSelected: boolean) {
    setMenu({x, y, id: row.id, bulk: isSelected});
  }
  function onSelectClick(event: ReactMouseEvent<HTMLInputElement>, row: MediaRow) {
    event.stopPropagation();
    if (event.shiftKey) {
      event.preventDefault();
      selectRange(row);
    }
  }
  const workspace = canPlayVideo && autoOpen ? copyWorkspace(collection?.scope, path) : undefined;
  async function saveCopy(row: MediaRow) {
    if (!workspace || copyLock.current || !rows.includes(row)) return;
    const token = copyLock.current = Symbol();
    setCopy({row, state: 'saving'});
    try {
      await desktop.saveCopy(workspace.account, workspace.root, row.id);
      if (!mountedRef.current || copyLock.current !== token) return;
      setCopy({row, state: 'saved'});
      quietRefreshRef.current();
    } catch {
      if (mountedRef.current && copyLock.current === token) setCopy({row, state: 'failed'});
    } finally {
      if (copyLock.current === token) copyLock.current = null;
    }
  }
  const retryCopy = copy?.state === 'failed' && rows.find(row => row.id === copy.row.id && row.peer === copy.row.peer &&
    row.message === copy.row.message && row.media_id === copy.row.media_id && row.finished === copy.row.finished && row.bytes === copy.row.bytes);

  function buildMediaMenu(targets: MediaRow[]): MediaMenuEntry[] {
    if (!targets.length) return [];
    const single = targets.length === 1;
    const first = targets[0];
    const totalBytes = targets.reduce((sum, row) => sum + row.bytes, 0);
    const busy = targets.some(row => pending.has(row.id));
    const entries: MediaMenuEntry[] = [];
    entries.push({kind: 'heading', id: 'head', label: single ? `#${first.message} · ${formatLabel(first.format)} · ${formatBytes(first.bytes)}` : `已选 ${targets.length} 项 · ${formatBytes(totalBytes)}`});
    if (single) {
      if (isPreviewableRow(first)) {
        const kind = kindOf(first.format);
        entries.push({kind: 'item', id: 'preview', icon: kind === 'image' ? <ImageIcon /> : <PlayIcon />, label: canGlobalPreview ? (kind === 'image' ? '在全局播放器中查看' : '在全局播放器中播放') : '用内置播放器播放', disabled: busy, onSelect: () => onPlay(first)});
      }
      entries.push({kind: 'item', id: 'open', icon: <OpenIcon />, label: '用系统默认程序打开', disabled: busy, onSelect: () => onAction(first, 'open')});
      if (canLocateRow(first)) entries.push({kind: 'item', id: 'locate', icon: <MessageIcon />, label: '定位 Telegram 原消息', disabled: busy, onSelect: () => onLocate(first)});
      if (onLatest && first.media_id) entries.push({kind:'item',id:'latest',icon:<MessageIcon/>,label:'在群组中查看最新版本',disabled:busy,onSelect:()=>onLatest(first)});
      entries.push({kind: 'item', id: 'folder', icon: <FolderIcon />, label: '打开所在文件夹', disabled: busy, onSelect: () => onAction(first, 'folder')});
      if (workspace && Number.isSafeInteger(first.id) && first.id > 0) {
        entries.push({kind: 'item', id: 'save-copy', label: '另存一份', disabled: busy || copy?.state === 'saving',
          icon: <svg {...icon}><rect x="8" y="8" width="13" height="13" rx="3"/><path d="M5 16a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2"/></svg>,
          onSelect: () => void saveCopy(first)});
      }
      if (canGlobalPreview && collection && kindOf(first.format) === 'video') {
        entries.push({kind: 'item', id: 'duplicates', label: '查找本地重复', disabled: busy,
          icon: <svg {...icon}><rect x="3" y="3" width="13" height="13" rx="3"/><circle cx="15" cy="15" r="5"/><path d="m19 19 3 3"/></svg>,
          onSelect: () => setDuplicate({row: first, workspace: collection.scope, path})});
      }
    } else if (canGlobalPreview) {
      const playable = targets.filter(isPreviewableRow);
      if (playable.length) entries.push({kind: 'item', id: 'preview', icon: <PlayIcon />, label: `在全局播放器中打开所选（${playable.length} 项）`, disabled: busy, onSelect: () => openSelectedPreview(playable)});
    }
    entries.push({kind: 'sep', id: 's1'});
    if (single) {
      entries.push({kind: 'item', id: 'favorite', icon: <StarIcon filled={first.favorite} />, pressed: first.favorite, label: first.favorite ? '取消收藏' : '收藏', hint: 'F', disabled: busy, onSelect: () => onFavorite(first)});
    } else {
      const allFavorite = targets.every(row => row.favorite);
      entries.push({kind: 'item', id: 'favorite', icon: <StarIcon filled={allFavorite} />, pressed: allFavorite, label: allFavorite ? '取消收藏所选' : '收藏所选', hint: `${targets.length} 项`, disabled: busy, onSelect: () => void runBatchFavorite(targets)});
    }
    entries.push({kind: 'sep', id: 's2'});
    const allTargetsSelected = targets.every(row => selectedIds.has(row.id));
    entries.push({
      kind: 'item', id: 'select', check: allTargetsSelected,
      label: allTargetsSelected ? (single ? '取消选择' : '取消选择所选') : (single ? '选择此项' : '选择所选'),
      hint: single ? 'X' : undefined,
      onSelect: () => {
        if (allTargetsSelected) {
          setSelectedIds(prev => {
            const next = new Set(prev);
            for (const row of targets) next.delete(row.id);
            return next;
          });
        } else {
          setSelectedIds(prev => {
            const next = new Set(prev);
            for (const row of targets) {
              if (next.size >= MAX_SELECTION && !next.has(row.id)) break;
              next.add(row.id);
            }
            return next;
          });
        }
        if (single) rememberSelectionAnchor(first);
      },
    });
    entries.push({
      kind: 'item', id: 'all',
      label: allLoadedSelected ? '取消全选已加载' : rows.length > MAX_SELECTION ? `全选前 ${MAX_SELECTION} 项` : `全选已加载（${rows.length} 项）`,
      hint: `${rows.length} 项`,
      disabled: rows.length === 0 || (!allLoadedSelected && selectionFull),
      onSelect: selectAllRows,
    });
    if (selectedIds.size > 0) entries.push({kind: 'item', id: 'clear', label: '清空选择', hint: `${selectedIds.size} 项`, onSelect: clearSelection});
    return entries;
  }
  const menuEntries = menuRow ? buildMediaMenu(menuTargets) : [];

  return <>
    <div className="media-library" data-pure={pure ? 'true' : undefined}>
      <header className="media-head">
        <div className="media-heading">
          <h2 className="media-title">媒体库</h2>
          <span className="media-status" role="status">{summaryStatus}</span>
          <div className="media-layout" role="group" aria-label="媒体布局">
            {[3,4,5,6,7,8].map(n=><button key={n} type="button" aria-pressed={mediaLayout===String(n)} aria-label={`${n} 列网格`} onClick={()=>chooseLayout(String(n))} title={`${n} 列`}>{n}</button>)}
            <button type="button" aria-pressed={mediaLayout==='list'} aria-label="紧凑列表" onClick={()=>chooseLayout('list')} title="紧凑列表">☰ 列表</button>
          </div>
          <button type="button" className="media-pure-toggle" aria-pressed={pure} aria-label="纯净模式" title="纯净模式：隐藏角标与次要信息，控件悬停显示" onClick={togglePure}>{pure ? '退出纯净' : '纯净模式'}</button>
        </div>
        <p className="media-hint">
          {enabled
            ? `${canPlayVideo ? '已完成下载并校验通过的本机图片和视频' : '浏览器版本地图片'} · ${path}`
            : (canPlayVideo ? '本机已完成下载的图片和视频，仅按当前账号与目录展示。' : '浏览器版不提供本地视频封面与内置播放。')}
        </p>
      </header>
      <div className="media-panel">
        {!enabled ? <div className="media-empty media-empty-disabled">
          <span className="media-empty-icon" aria-hidden="true"><ImageIcon /></span>
          <p className="media-empty-title">请先选择媒体目录</p>
          <p className="media-empty-text">在左侧选择本机可写目录后，这里会按目录显示已完成下载的图片和视频。切换目录会重置媒体库。</p>
        </div> : <>
          <div className="media-toolbar">
            <button type="button" className="soft" disabled={loading || refreshing || groupsLoading || loadingMore} onClick={() => void handleRefresh()}>{refreshing ? '正在刷新…' : '刷新媒体库'}</button>
            {media && collection && canPlayVideo && <button type="button" className="soft media-duplicates" onClick={() => setDuplicate({workspace: collection.scope, path})}>重复资源</button>}
            <button type="button" className="soft media-select-all" disabled={rows.length === 0 || loading} title="选择已加载的全部媒体（Ctrl+A）" onClick={selectAllRows}>{allLoadedSelected ? '取消全选' : rows.length > MAX_SELECTION ? `全选前 ${MAX_SELECTION} 项` : `全选（${rows.length}）`}</button>
            <div className="media-seg media-kinds" role="group" aria-label="媒体分类">
              {CATEGORY_OPTIONS.map(option => <button key={option.value} type="button" className="media-kind-tab" aria-pressed={applied.category === option.value} disabled={loading} onClick={() => chooseCategory(option.value)}>{option.label}</button>)}
            </div>
            <label className="media-sort-field">
              <span>排序</span>
              <select className="media-group-select media-sort-select" aria-label="媒体排序" value={applied.sort} disabled={loading} onChange={event => chooseSort(event.target.value as MediaSort)}>
                {SORT_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            <div className="media-seg" role="group" aria-label="媒体范围">
              <button type="button" aria-pressed={scope === 'all'} disabled={loading} onClick={() => chooseScope('all')}>全部</button>
              <button type="button" aria-pressed={scope === 'group'} disabled={loading || groupsLoading || mediaGroups.length === 0} title={mediaGroups.length === 0 ? '当前目录暂无已下载群组' : '按已下载群组查看'} onClick={() => chooseScope('group')}>分群组</button>
            </div>
            <label className="media-group-field">
              <span className="media-visually-hidden">已下载群组</span>
              <select className="media-group-select" aria-label="选择已下载群组" value={groupMode ? groupPeer : ''} disabled={groupsLoading || mediaGroups.length === 0 || loading} onChange={event => {
                const value = event.target.value;
                if (value === '') applyScope('all', '');
                else applyScope('group', value);
              }}>
                <option value="">{groupsLoading ? '正在读取群组…' : '全部群组'}</option>
                {mediaGroups.map(item => <option key={item.peer} value={item.peer}>{`${groupName(item.peer)}（${item.count} 项）`}</option>)}
              </select>
            </label>
            {!groupsLoading && !groupsError && mediaGroups.length === 0 && <span className="media-scope-note">当前目录暂无已下载群组</span>}
            {groupsError && <span className="media-scope-note media-scope-error" role="status">群组列表读取失败：{groupsError}</span>}
          </div>
          <details className="media-advanced">
            <summary>
              <span>高级筛选</span>
              {advancedCount > 0 && <span className="media-advanced-badge">已启用 {advancedCount} 项</span>}
            </summary>
            <form className="media-filters" onSubmit={submitFilters} noValidate aria-describedby={filterError ? 'media-filter-error' : undefined}>
              <label className="media-field media-field-wide">关键词
                <input type="search" value={draft.query} maxLength={200} placeholder="搜索文件名" aria-label="搜索文件名关键词" onChange={event => patchDraft({query: event.target.value})} />
              </label>
              <label className="media-field">来源会话 ID
                <input type="text" inputMode="numeric" value={draft.peer} placeholder="留空为全部" aria-label="来源会话 ID，只能填写数字" aria-invalid={invalid('peer')} disabled={groupMode} title={groupMode ? '分群组模式下由上方群组选择决定' : undefined} onChange={event => patchDraft({peer: event.target.value})} />
              </label>
              <label className="media-field">格式
                <select value={draft.format} aria-label="媒体格式" aria-invalid={invalid('format')} onChange={event => patchDraft({format: event.target.value})}>
                  <option value="">全部格式</option>
                  {ALL_FORMATS.map(value => <option key={value} value={value}>{value.toUpperCase()}</option>)}
                </select>
              </label>
              <label className="media-field">完成日期从
                <input type="date" value={draft.fromDate} aria-label="完成日期起始日" aria-invalid={invalid('fromDate')} onChange={event => patchDraft({fromDate: event.target.value})} />
              </label>
              <label className="media-field">完成日期至
                <input type="date" value={draft.toDate} aria-label="完成日期结束日" aria-invalid={invalid('toDate')} onChange={event => patchDraft({toDate: event.target.value})} />
              </label>
              <label className="media-field">最小大小（MiB）
                <input type="number" inputMode="decimal" min="0" step="any" value={draft.minMiB} placeholder="不限" aria-label="最小大小，单位 MiB" aria-invalid={invalid('minMiB')} onChange={event => patchDraft({minMiB: event.target.value})} />
              </label>
              <label className="media-field">最大大小（MiB）
                <input type="number" inputMode="decimal" min="0" step="any" value={draft.maxMiB} placeholder="不限" aria-label="最大大小，单位 MiB" aria-invalid={invalid('maxMiB')} onChange={event => patchDraft({maxMiB: event.target.value})} />
              </label>
              <label className="media-field">最短时长（秒）<input type="number" min="0" step="0.001" placeholder="不限" value={draft.shortest} onChange={e=>patchDraft({shortest:e.target.value})}/></label>
              <label className="media-field">最长时长（秒）<input type="number" min="0" step="0.001" placeholder="不限" value={draft.longest} onChange={e=>patchDraft({longest:e.target.value})}/></label>
              <label className="media-check">
                <input type="checkbox" checked={draft.favorites} onChange={event => patchDraft({favorites: event.target.checked})} />
                <span>仅看收藏</span>
              </label>
              <div className="media-filter-actions">
                <button type="submit" className="media-primary" disabled={!enabled || loading}>{loading ? '查询中…' : '应用筛选'}</button>
                <button type="button" onClick={resetFilters} disabled={!enabled || loading}>重置筛选</button>
                <button type="button" disabled={!enabled||loading||indexing} onClick={()=>void indexTimes()}>{indexing?'正在读取时长…':'补录视频时长'}</button>
                <span className="media-filter-tip" role="status">{indexNote} 浏览时自动读取视频时长，时长筛选不含未知项。</span>
                <span className="media-filter-tip">大小按 MiB 换算（1 MiB = 1,048,576 字节），留空或 0 为不限；日期按本机时区整天计算，包含起止日。</span>
              </div>
            </form>
          </details>
          {filterError && <p id="media-filter-error" className="media-banner media-banner-error" role="alert">{filterError}</p>}
          {workspace && copy && <div className={`media-banner${copy.state === 'failed' ? ' media-banner-error' : ''}`} role={copy.state === 'failed' ? 'alert' : 'status'}>
            <span><bdi>{copy.row.name}</bdi> · {copy.state === 'saving' ? '正在保存独立副本…' : copy.state === 'saved' ? '已保存独立副本，原文件和去重策略不变。' : '另存失败，请检查原文件和目录权限。'}</span>
            {retryCopy && <button type="button" disabled={pending.has(retryCopy.id)} onClick={() => void saveCopy(retryCopy)}>重试另存</button>}
            {copy.state !== 'saving' && <button type="button" className="soft" onClick={() => setCopy(undefined)}>关闭</button>}
          </div>}
          {actionError && <div className="media-banner media-banner-error" role="alert">
            <span>{actionError}</span>
            <button type="button" className="media-dismiss" aria-label="关闭错误提示" onClick={() => setActionError('')}>×</button>
          </div>}
          {error && rows.length > 0 && <div className="media-banner media-banner-error" role="alert">
            <span>刷新媒体库失败：{error} 当前显示上次结果。</span>
            <button type="button" onClick={retryLoad} disabled={loading || refreshing || loadingMore}>重试</button>
          </div>}
          <div className="media-grid-wrap">
            <div className={`media-grid-scroll${loading && rows.length > 0 ? ' is-loading' : ''}`} ref={scrollRef} tabIndex={0} role="region" aria-label="媒体网格，可滚动并使用方向键浏览" aria-busy={loading || loadingMore} onScroll={handleScroll} onKeyDown={event => {
              const target = event.target as HTMLElement | null;
              if (target?.closest('input, select, textarea')) return;
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
                event.preventDefault();
                selectAllRows();
              } else if (event.key === 'Escape' && selectedIds.size > 0 && !menu) {
                event.preventDefault();
                clearSelection();
              }
            }}>
              {loading && rows.length === 0 ? <LoadingGrid /> :
                error && rows.length === 0 ? <div className="media-empty media-empty-error" role="alert">
                  <span className="media-empty-icon" aria-hidden="true"><ImageIcon /></span>
                  <p className="media-empty-title">媒体库读取失败</p>
                  <p className="media-empty-text">{error}</p>
                  <button type="button" className="media-primary" disabled={loading} onClick={retryLoad}>重试</button>
                </div> :
                rows.length === 0 ? <div className="media-empty">
                  <span className="media-empty-icon" aria-hidden="true"><ImageIcon /></span>
                  <p className="media-empty-title">{active ? '没有匹配的媒体' : '这个目录还没有已下载的媒体'}</p>
                  <p className="media-empty-text">{active ? emptyMessage : '已完成下载并通过校验的图片和视频会显示在这里；可以切换目录，或先到工作台下载媒体。'}</p>
                  {active && <button type="button" onClick={resetFilters} disabled={loading}>重置筛选</button>}
                </div> :
                <ul className={`media-grid${isList ? ' media-grid-list' : ''}`} data-layout={isList ? 'list' : 'grid'} style={gridStyle} aria-label={`已加载 ${rows.length} 项媒体`}>
                  {visibleRows.map(row => <MediaCard key={row.id} row={row} thumb={thumbs.get(row.id)} pending={pending.has(row.id)} canPlayVideo={canPlayVideo} canGlobalPreview={canGlobalPreview} scrollRef={scrollRef} loadThumb={loadThumb} onThumbError={onThumbError} onCoverVisibility={onCoverVisibility} onRetryCover={retryCover} onFavorite={onFavorite} onAction={onAction} onLocate={onLocate} onPlay={onPlay} selected={selectedIds.has(row.id)} selectDisabled={!selectedIds.has(row.id) && selectionFull} onSelect={setRowChecked} onSelectClick={onSelectClick} onRangeSelect={selectRange} onToggleSelect={toggleRowSelected} onMenu={openMenu} />)}
                </ul>}
            </div>
          </div>
          {selectedRows.length > 0 && <div className="media-selection" role="region" aria-label="已选媒体操作">
            <b>已选 {selectedRows.length} 项 · {formatBytes(selectedBytes)}</b>
            <button type="button" className="media-sel-fav" aria-pressed={allSelectedFavorite} disabled={selectionBusy || loading} title={allSelectedFavorite ? '取消收藏所选' : '收藏所选'} onClick={() => void runBatchFavorite(selectedRows)}>
              <StarIcon filled={allSelectedFavorite} /><span>{selectionBusy ? '处理中…' : allSelectedFavorite ? '取消收藏' : '收藏'}</span>
            </button>
            <button type="button" className="media-sel-clear" disabled={selectionBusy} onClick={clearSelection}>清空</button>
          </div>}
          {rows.length > 0 && <div className="media-more">
            {moreError ? <div className="media-banner media-banner-error media-more-error" role="alert">
              <span>加载更多失败：{moreError} 已加载内容已保留。</span>
              <button type="button" onClick={retryMore} disabled={loadingMore || loading}>重试加载更多</button>
            </div>
              : loadingMore
                ? <p className="media-more-text" role="status"><span className="media-more-spinner" aria-hidden="true" />正在加载更多…</p>
                : more
                  ? <p className="media-more-text">已加载 {rows.length} 项 · 继续向下滚动自动加载更多</p>
                  : <p className="media-more-text">已加载全部 {rows.length} 项</p>}
          </div>}
        </>}
      </div>
      {menu && menuRow && <MediaContextMenu x={menu.x} y={menu.y} label={`${menuRow.name || '未命名文件'} 的操作菜单`} entries={menuEntries} onClose={() => setMenu(null)} />}
    </div>
    {duplicate && media && duplicate.workspace === collection?.scope && duplicate.path === path && autoOpen && canPlayVideo &&
      <DuplicatePanel key={duplicate.row?.id ?? 'batch'} row={duplicate.row} scope={duplicate.workspace} onClose={() => setDuplicate(null)}
        groupName={groupName} onChanged={() => {startQuery(appliedRef.current); void fetchGroups('manual');}}
        onPlay={(target, playlist) => {
          const items = playlist.map((item, index) => localRow(item, index));
          media.open(items.find(item => item.localId === target.id)!, items);
        }} />}
    {playRow && <VideoPlayerDialog row={playRow} cover={thumbs.get(playRow.id)} videos={videoRows} onNavigate={id => setPlayId(id)} onClose={() => setPlayId(null)} />}
  </>;
}
