import type {Row} from './desktop';

/* Pure display/filter model for CandidateGrid. Kept free of React so the same
   rules can be reasoned about (and tested) independently of the view. */

export type Kind = 'video'|'image'|'gif'|'audio'|'file';
export type Layout = 'grid'|'list';
export type SortKey = 'default'|'newest'|'oldest'|'size'|'smallest'|'longest'|'sharpest'|'reverse';
export type TimeRange = 'all'|'24h'|'7d'|'30d'|'year'|'custom';
export type Quality = 'any'|'480'|'720'|'1080'|'1440'|'2160';
export type Orientation = 'any'|'landscape'|'portrait'|'square';
export type Shape = 'landscape'|'portrait'|'square'|'unknown';
export type StatusFilter = 'any'|'local'|'remote'|'watched'|'watching'|'unwatched';
export const catalogStatuses = {
  all:'全部状态', undownloaded:'未下载', downloading:'下载中', downloaded:'已下载',
  favorite:'已收藏', similar:'疑似重复', unavailable:'远端不可用', missing:'本地文件缺失',
} as const;
export type CatalogStatusFilter = keyof typeof catalogStatuses;
export type SourceFilter = 'any'|'multi'|'single';

export type CandidateFilter = {
  kind: 'all'|Kind;
  query: string;
  time: TimeRange;
  from: string;
  to: string;
  quality: Quality;
  orientation: Orientation;
  status: StatusFilter;
  source: SourceFilter;
  minSize: string;
  maxSize: string;
  minDur: string;
  maxDur: string;
};

export type ViewState = {layout: Layout; cols: number; pure: boolean; sort: SortKey; filter: CandidateFilter};
export type Position = {key: string; offset: number};
export type Dim = {w: number; h: number};

export const MIN_COLS = 3;
export const MAX_COLS = 8;
export const DEFAULT_COLS = 5;
export const MAX_SELECTION = 1000;
const MIB = 1048576;

export const defaultFilter: CandidateFilter = {
  kind: 'all', query: '', time: 'all', from: '', to: '', quality: 'any', orientation: 'any',
  status: 'any', source: 'any', minSize: '', maxSize: '', minDur: '', maxDur: '',
};
export const defaultView: ViewState = {layout: 'grid', cols: DEFAULT_COLS, pure: false, sort: 'default', filter: defaultFilter};

export const kinds: Kind[] = ['video', 'image', 'file', 'audio', 'gif'];
export const kindLabels: Record<Kind, string> = {video: '视频', image: '图片', gif: 'GIF', audio: '音频', file: '文件'};

export const sortOptions: {value: SortKey; label: string}[] = [
  {value: 'default', label: '原始顺序'},
  {value: 'newest', label: '最新发布'},
  {value: 'oldest', label: '最早发布'},
  {value: 'size', label: '大文件优先'},
  {value: 'smallest', label: '小文件优先'},
  {value: 'longest', label: '时长最长'},
  {value: 'sharpest', label: '画质最高'},
  {value: 'reverse', label: '反向排列'},
];
export const timeOptions: {value: TimeRange; label: string}[] = [
  {value: 'all', label: '全部时间'},
  {value: '24h', label: '最近 24 小时'},
  {value: '7d', label: '最近 7 天'},
  {value: '30d', label: '最近 30 天'},
  {value: 'year', label: '最近一年'},
  {value: 'custom', label: '自定义日期'},
];
export const qualityOptions: {value: Quality; label: string}[] = [
  {value: 'any', label: '不限画质'},
  {value: '480', label: '≥ 480p'},
  {value: '720', label: '≥ 720p'},
  {value: '1080', label: '≥ 1080p'},
  {value: '1440', label: '≥ 1440p (2K)'},
  {value: '2160', label: '≥ 2160p (4K)'},
];
export const orientationOptions: {value: Orientation; label: string}[] = [
  {value: 'any', label: '不限方向'},
  {value: 'landscape', label: '横屏'},
  {value: 'portrait', label: '竖屏'},
  {value: 'square', label: '方形'},
];
export const statusOptions: {value: StatusFilter; label: string}[] = [
  {value: 'any', label: '全部状态'},
  {value: 'local', label: '已下载'},
  {value: 'remote', label: '未下载'},
  {value: 'watched', label: '已看完'},
  {value: 'watching', label: '观看中'},
  {value: 'unwatched', label: '未观看'},
];
export const sourceOptions: {value: SourceFilter; label: string}[] = [
  {value: 'any', label: '不限来源'},
  {value: 'multi', label: '仅多源（≥2 个版本）'},
  {value: 'single', label: '仅单源'},
];

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'bmp', 'avif', 'heic', 'heif', 'tif', 'tiff', 'jfif']);
const VIDEO_EXT = new Set(['mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v', 'flv', 'wmv', 'mpg', 'mpeg', 'ts', '3gp']);
const AUDIO_EXT = new Set(['mp3', 'ogg', 'oga', 'opus', 'flac', 'wav', 'm4a', 'aac', 'wma', 'amr']);

function positive(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0;
}

export function positiveNumber(n: unknown, fallback = 0): number {
  return positive(n) ? n : fallback;
}

export function baseName(path: string | undefined): string {
  if (!path) return '';
  const clean = path.split(/[\\/]/).filter(Boolean);
  return clean[clean.length - 1] ?? '';
}

export function extOf(row: Row): string {
  const name = baseName(row.path) || row.title || '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function kindOf(row: Row): Kind {
  const raw = typeof row.kind === 'string' ? row.kind.trim().toLowerCase() : '';
  if (raw) {
    if (raw === 'gif' || raw === 'animation' || raw.includes('gif')) return 'gif';
    if (raw.startsWith('video') || raw === 'video') return 'video';
    if (raw.startsWith('image') || raw === 'image' || raw === 'photo' || raw === 'picture') return 'image';
    if (raw.startsWith('audio') || raw === 'audio' || raw === 'voice' || raw === 'music') return 'audio';
    if (raw === 'file' || raw === 'document' || raw.startsWith('application')) return 'file';
  }
  const ext = extOf(row);
  if (ext === 'gif') return 'gif';
  if (IMAGE_EXT.has(ext)) return 'image';
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  return 'file';
}

export function extensions(row: Row): string {
  const ext = extOf(row);
  return ext ? ext.toUpperCase().slice(0, 5) : kindLabels[kindOf(row)];
}

export function titleOf(row: Row): string {
  const caption = row.caption?.trim();
  if (caption) return caption;
  const name = row.name?.trim() || baseName(row.path);
  if (name) return name;
  const title = row.title?.trim();
  if (title) return title;
  return row.message_id !== undefined ? `媒体 #${row.message_id}` : '未命名媒体';
}

export function rowsAtIndices(rows: Row[], indices: number[]): Row[] {
  return indices.map(index => {
    if (!Number.isInteger(index) || index < 0 || index >= rows.length) throw new Error('所选媒体已失效，请重新预览');
    const row = rows[index];
    if (!row || row.reason) throw new Error('所选媒体已失效，请重新预览');
    return row;
  });
}

export function keyOf(row: Row): string {
  return JSON.stringify([row.peer, row.message_id, row.media_id, row.path, row.size]);
}

// A reading position follows the message slot through a replacement. Selection
// and enqueue still use keyOf, which must not silently select a new version.
export function readingKey(row: Row): string {
  return row.catalog ? JSON.stringify([row.peer, row.message_id, row.catalog.item]) : keyOf(row);
}

function dimFrom(w: number | undefined, h: number | undefined): Dim | undefined {
  return positive(w) && positive(h) ? {w, h} : undefined;
}

export function primaryDim(row: Row): Dim | undefined {
  const own = dimFrom(row.width, row.height);
  if (own) return own;
  const list = row.variants ?? [];
  if (!list.length) return undefined;
  const match = list.find(v => row.media_id !== undefined && v.media_id === row.media_id) ?? list[0];
  return dimFrom(match.width, match.height);
}

export function dimsOf(row: Row): Dim | undefined {
  const own = dimFrom(row.width, row.height) ?? dimFrom(row.variants?.[0]?.width, row.variants?.[0]?.height);
  if (own) return own;
  for (const v of row.variants ?? []) {
    const d = dimFrom(v.width, v.height);
    if (d) return d;
  }
  return undefined;
}

export function shortSide(d: Dim | undefined): number {
  return d && d.w > 0 && d.h > 0 ? Math.min(d.w, d.h) : 0;
}

export function bestShort(row: Row): number {
  let best = 0;
  const own = dimFrom(row.width, row.height);
  if (own) best = shortSide(own);
  for (const v of row.variants ?? []) {
    const d = dimFrom(v.width, v.height);
    if (d) best = Math.max(best, shortSide(d));
  }
  return best;
}

export function shapeOf(d: Dim | undefined): Shape {
  if (!d) return 'unknown';
  if (d.w > d.h) return 'landscape';
  if (d.w < d.h) return 'portrait';
  return 'square';
}

export function qualityText(short: number): string {
  if (short >= 2160) return '4K';
  if (short >= 1440) return '2K';
  if (short >= 1080) return '1080p';
  if (short >= 720) return '720p';
  if (short >= 480) return '480p';
  return short > 0 ? `${short}p` : '';
}

export function durationText(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function durationSummary(seconds: number): string {
  if (seconds >= 3600) return `${Number((seconds / 3600).toFixed(1))} 小时`;
  if (seconds >= 60) return `${Number((seconds / 60).toFixed(1))} 分钟`;
  return `${Number(seconds.toFixed(1))} 秒`;
}

export function dateText(seconds: number | undefined, mode: 'short' | 'full' = 'short'): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return '';
  const d = new Date(seconds * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  const y = d.getFullYear();
  const m = pad(d.getMonth() + 1);
  const day = pad(d.getDate());
  if (mode === 'full') return `${y}-${m}-${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${y}-${m}-${day}`;
}

export function parseDay(value: string, endOfDay: boolean): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return undefined;
  const date = endOfDay
    ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59)
    : new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0);
  const ms = date.getTime();
  return Number.isNaN(ms) ? undefined : Math.floor(ms / 1000);
}

export function parseAmount(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export type CandidateItem = {
  row: Row;
  index: number;
  key: string;
  kind: Kind;
  previewable: boolean;
  hoverable: boolean;
  title: string;
  ext: string;
  size: number;
  date?: number;
  duration?: number;
  dim?: Dim;
  best: number;
  variants: number;
  hay: string;
  favorite: boolean;
  progress: number;
  local: boolean;
};

export function createItem(row: Row, index: number, key: string, flags: {favorite: boolean; progress: number; local: boolean}): CandidateItem {
  const kind = kindOf(row);
  const title = titleOf(row);
  const ext = extensions(row);
  const dim = dimsOf(row);
  const size = positive(row.size) ? row.size : positive(row.variants?.[0]?.size) ? row.variants![0].size : 0;
  const duration = positive(row.duration) ? row.duration : undefined;
  const date = positive(row.date) ? row.date : undefined;
  const progress = Number.isFinite(flags.progress) ? Math.max(0, Math.min(1, flags.progress)) : 0;
  const hay = [row.name, row.caption, row.title, row.path, baseName(row.path), ext, kindLabels[kind], String(row.message_id ?? '')]
    .filter(Boolean).join(' ').toLowerCase();
  return {
    row, index, key, kind,
    previewable: kind === 'video' || kind === 'image' || kind === 'gif',
    hoverable: kind === 'video' || kind === 'gif',
    title, ext, size, date, duration, dim,
    best: bestShort(row),
    variants: row.variants?.length ?? 0,
    hay,
    favorite: flags.favorite,
    progress,
    local: flags.local,
  };
}

export function matchesFilter(item: CandidateItem, filter: CandidateFilter, now: number): boolean {
  if (filter.kind !== 'all' && item.kind !== filter.kind) return false;
  const terms = filter.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  for (const term of terms) {
    if (/^#\d+$/.test(term) ? Number(term.slice(1)) !== item.row.message_id : !item.hay.includes(term)) return false;
  }
  if (filter.time !== 'all') {
    if (filter.time === 'custom') {
      let from = parseDay(filter.from, false);
      let to = parseDay(filter.to, true);
      if (from !== undefined && to !== undefined && from > to) [from, to] = [to, from];
      if (from !== undefined || to !== undefined) {
        if (item.date === undefined) return false;
        if (from !== undefined && item.date < from) return false;
        if (to !== undefined && item.date > to) return false;
      }
    } else {
      const span = filter.time === '24h' ? 86400 : filter.time === '7d' ? 7 * 86400 : filter.time === '30d' ? 30 * 86400 : 365 * 86400;
      if (item.date === undefined || item.date < now - span) return false;
    }
  }
  if (filter.quality !== 'any' && item.best < Number(filter.quality)) return false;
  if (filter.orientation !== 'any' && shapeOf(item.dim) !== filter.orientation) return false;
  if (filter.status !== 'any') {
    const p = item.progress;
    if (filter.status === 'local' && !item.local) return false;
    if (filter.status === 'remote' && (item.local || item.row.catalog?.local === 'missing')) return false;
    if (filter.status === 'watched' && !(p >= 0.95)) return false;
    if (filter.status === 'watching' && !(p > 0 && p < 0.95)) return false;
    if (filter.status === 'unwatched' && p > 0) return false;
  }
  if (filter.source === 'multi' && item.variants < 2) return false;
  if (filter.source === 'single' && item.variants > 1) return false;
  const minSize = parseAmount(filter.minSize);
  const maxSize = parseAmount(filter.maxSize);
  if (minSize !== undefined && item.size < minSize * MIB) return false;
  if (maxSize !== undefined && item.size > maxSize * MIB) return false;
  const minDur = parseAmount(filter.minDur);
  const maxDur = parseAmount(filter.maxDur);
  if (minDur !== undefined && (item.duration === undefined || item.duration < minDur)) return false;
  if (maxDur !== undefined && (item.duration === undefined || item.duration > maxDur)) return false;
  return true;
}

export function sortItems(items: CandidateItem[], sort: SortKey): CandidateItem[] {
  const copy = items.slice();
  const byIndex = (a: CandidateItem, b: CandidateItem) => a.index - b.index;
  switch (sort) {
    case 'reverse': return copy.reverse();
    case 'size': return copy.sort((a, b) => b.size - a.size || byIndex(a, b));
    case 'smallest': return copy.sort((a, b) => a.size - b.size || byIndex(a, b));
    case 'newest': return copy.sort((a, b) => (b.date ?? -1) - (a.date ?? -1) || byIndex(a, b));
    case 'oldest': return copy.sort((a, b) => (a.date ?? Number.MAX_SAFE_INTEGER) - (b.date ?? Number.MAX_SAFE_INTEGER) || byIndex(a, b));
    case 'longest': return copy.sort((a, b) => (b.duration ?? -1) - (a.duration ?? -1) || byIndex(a, b));
    case 'sharpest': return copy.sort((a, b) => b.best - a.best || byIndex(a, b));
    default: return copy;
  }
}

export type GroupPlayback = {
  root?: string; next?: number|null; filter: CandidateFilter; sort: SortKey; now: number;
};

export function isCandidate(row: Row): boolean {
  return !row.reason && !!(row.path || row.media_id || row.kind || row.imageUrl || row.variants?.length);
}

// Existing rows are already sorted and admitted. Never re-filter them against changing
// watch progress, nor replace their objects (including the current player's localId).
export function extendPlayback(rows: Row[], page: Row[], session: GroupPlayback, progress: (row: Row) => number): Row[] {
  const decorate = (row: Row, index: number) => createItem(row, index, keyOf(row), {
    favorite: false, local: !!row.localId || !!row.variants?.some(v => v.localId), progress: progress(row),
  });
  const added = page.filter(isCandidate).map((row, i) => decorate(row, rows.length + i))
    .filter(item => matchesFilter(item, session.filter, session.now));
  if (!added.length) return rows;
  if (session.sort === 'reverse') return [...added.reverse().map(item => item.row), ...rows];
  if (session.sort === 'default') return [...rows, ...added.map(item => item.row)];
  return sortItems([...rows.map(decorate), ...added], session.sort).map(item => item.row);
}

/* ---- persistence (per scope; scopes are group/query keys shared with GroupFeed) ---- */

const VIEW_KEY = 'tg-candidate-view-v1:';
const POS_KEY = 'tg-candidate-pos-v1:';
const SORT_VALUES = sortOptions.map(o => o.value) as string[];
const TIME_VALUES = timeOptions.map(o => o.value) as string[];
const QUALITY_VALUES = qualityOptions.map(o => o.value) as string[];
const ORIENTATION_VALUES = orientationOptions.map(o => o.value) as string[];
const STATUS_VALUES = statusOptions.map(o => o.value) as string[];
const SOURCE_VALUES = sourceOptions.map(o => o.value) as string[];
const KIND_VALUES = ['all', ...kinds];

function pick<T extends string>(value: unknown, allowed: readonly string[], fallback: T): T {
  return typeof value === 'string' && allowed.includes(value) ? value as T : fallback;
}
function text(value: unknown, max = 120): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}
function amount(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const n = parseAmount(String(value));
  return n === undefined ? '' : String(n);
}
function day(value: unknown): string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '';
}

export function cleanFilter(raw: unknown): CandidateFilter {
  const o = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  return {
    kind: pick<'all'|Kind>(o.kind, KIND_VALUES, 'all'),
    query: text(o.query, 120),
    time: pick<TimeRange>(o.time, TIME_VALUES, 'all'),
    from: day(o.from),
    to: day(o.to),
    quality: pick<Quality>(o.quality, QUALITY_VALUES, 'any'),
    orientation: pick<Orientation>(o.orientation, ORIENTATION_VALUES, 'any'),
    status: pick<StatusFilter>(o.status, STATUS_VALUES, 'any'),
    source: pick<SourceFilter>(o.source, SOURCE_VALUES, 'any'),
    minSize: amount(o.minSize),
    maxSize: amount(o.maxSize),
    minDur: amount(o.minDur),
    maxDur: amount(o.maxDur),
  };
}

export function cleanView(raw: unknown): ViewState {
  const o = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const cols = typeof o.cols === 'number' && Number.isFinite(o.cols) ? Math.round(o.cols) : DEFAULT_COLS;
  return {
    layout: o.layout === 'list' ? 'list' : 'grid',
    cols: Math.max(MIN_COLS, Math.min(MAX_COLS, cols)),
    pure: o.pure === true,
    sort: pick<SortKey>(o.sort, SORT_VALUES, 'default'),
    filter: cleanFilter(o.filter),
  };
}

export function loadView(scope: string): ViewState {
  try {
    const raw = localStorage.getItem(VIEW_KEY + scope);
    return raw ? cleanView(JSON.parse(raw)) : { ...defaultView, filter: { ...defaultFilter } };
  } catch {
    return { ...defaultView, filter: { ...defaultFilter } };
  }
}

export function saveView(scope: string, view: ViewState): void {
  try {
    localStorage.setItem(VIEW_KEY + scope, JSON.stringify(view));
  } catch { /* storage may be unavailable; view still works for this session */ }
}

export function loadPosition(scope: string): Position | undefined {
  try {
    const raw = localStorage.getItem(POS_KEY + scope);
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return undefined;
    const o = parsed as Record<string, unknown>;
    if (typeof o.key !== 'string' || !o.key || typeof o.offset !== 'number' || !Number.isFinite(o.offset)) return undefined;
    return { key: o.key, offset: o.offset };
  } catch {
    return undefined;
  }
}

export function savePosition(scope: string, position: Position | null): void {
  try {
    if (!position || !position.key) localStorage.removeItem(POS_KEY + scope);
    else localStorage.setItem(POS_KEY + scope, JSON.stringify(position));
  } catch { /* ignore */ }
}

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export function filterChips(filter: CandidateFilter): {id: string; label: string; patch: Partial<CandidateFilter>}[] {
  const chips: {id: string; label: string; patch: Partial<CandidateFilter>}[] = [];
  const query = filter.query.trim();
  if (query) chips.push({id: 'query', label: `搜索「${truncate(query, 18)}」`, patch: {query: ''}});
  if (filter.time !== 'all') {
    if (filter.time === 'custom') {
      const from = filter.from || '最早';
      const to = filter.to || '最新';
      chips.push({id: 'time', label: `日期 ${from} ~ ${to}`, patch: {time: 'all', from: '', to: ''}});
    } else {
      const label = timeOptions.find(o => o.value === filter.time)?.label ?? filter.time;
      chips.push({id: 'time', label: `时间 ${label}`, patch: {time: 'all'}});
    }
  }
  if (filter.quality !== 'any') {
    chips.push({id: 'quality', label: `画质 ${qualityOptions.find(o => o.value === filter.quality)?.label ?? filter.quality}`, patch: {quality: 'any'}});
  }
  if (filter.orientation !== 'any') {
    chips.push({id: 'orientation', label: `方向 ${orientationOptions.find(o => o.value === filter.orientation)?.label ?? filter.orientation}`, patch: {orientation: 'any'}});
  }
  if (filter.status !== 'any') {
    chips.push({id: 'status', label: `状态 ${statusOptions.find(o => o.value === filter.status)?.label ?? filter.status}`, patch: {status: 'any'}});
  }
  if (filter.source !== 'any') {
    chips.push({id: 'source', label: filter.source === 'multi' ? '仅多源' : '仅单源', patch: {source: 'any'}});
  }
  const minSize = parseAmount(filter.minSize);
  const maxSize = parseAmount(filter.maxSize);
  if (minSize !== undefined || maxSize !== undefined) {
    const label = minSize !== undefined && maxSize !== undefined ? `大小 ${minSize}–${maxSize} MiB`
      : minSize !== undefined ? `大小 ≥ ${minSize} MiB` : `大小 ≤ ${maxSize} MiB`;
    chips.push({id: 'size', label, patch: {minSize: '', maxSize: ''}});
  }
  const minDur = parseAmount(filter.minDur);
  const maxDur = parseAmount(filter.maxDur);
  if (minDur !== undefined || maxDur !== undefined) {
    const label = minDur !== undefined && maxDur !== undefined ? `时长 ${durationSummary(minDur)}–${durationSummary(maxDur)}`
      : minDur !== undefined ? `时长 ≥ ${durationSummary(minDur)}` : `时长 ≤ ${durationSummary(maxDur ?? 0)}`;
    chips.push({id: 'duration', label, patch: {minDur: '', maxDur: ''}});
  }
  return chips;
}

export function isDefaultFilter(filter: CandidateFilter): boolean {
  return filter.kind === 'all' && filterChips(filter).length === 0;
}

export function extraFilterCount(filter: CandidateFilter): number {
  let count = 0;
  if (filter.source !== 'any') count++;
  if (parseAmount(filter.minSize) !== undefined || parseAmount(filter.maxSize) !== undefined) count++;
  if (parseAmount(filter.minDur) !== undefined || parseAmount(filter.maxDur) !== undefined) count++;
  if (filter.time === 'custom') count++;
  return count;
}

/* Labels and validation for the unified time-range control. Filtering itself
   stays in matchesFilter so presets and custom dates keep the same semantics. */
export function timeRangeLabel(filter: Pick<CandidateFilter, 'time' | 'from' | 'to'>): string {
  if (filter.time === 'all') return '全部时间';
  if (filter.time === 'custom') {
    const short = (day: string) => /^\d{4}-\d{2}-\d{2}$/.test(day) ? `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}` : '…';
    if (filter.from && filter.to) return filter.from === filter.to ? short(filter.from) : `${short(filter.from)}–${short(filter.to)}`;
    return '自定义日期';
  }
  return timeOptions.find(o => o.value === filter.time)?.label ?? '全部时间';
}

export function timeRangeTitle(filter: Pick<CandidateFilter, 'time' | 'from' | 'to'>): string {
  if (filter.time === 'all') return '时间范围：全部时间';
  if (filter.time === 'custom') {
    if (filter.from || filter.to) return `时间范围：${filter.from || '最早'} 至 ${filter.to || '最新'}`;
    return '时间范围：自定义日期';
  }
  return `时间范围：${timeRangeLabel(filter)}`;
}

export function customRangeError(from: string, to: string): string {
  if (!from || !to) return '请选择完整的日期范围';
  const start = parseDay(from, false);
  const end = parseDay(to, false);
  if (start === undefined || end === undefined) return '请选择有效的日期';
  return start > end ? '开始日期不能晚于结束日期' : '';
}
