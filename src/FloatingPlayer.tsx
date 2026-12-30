/*
 * 全局非模态浮动播放器（软件内）：浮动 / 迷你 / 全屏，视频流式播放、图片缩放、混合列表、快捷键与切源。
 * 设计契约与交互说明见 FloatingPlayer.css 顶部注释与 docs 报告；仅依赖 desktop / serialized / queue / Cover / quality / mediaContext 的公开契约。
 */
import {useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode} from 'react';
import {useLayoutEffect} from 'react';
import {nativePlayer, type PlayerEvent} from './nativePlayer';
import {attemptId,monitor,trace} from './mediaTrace';
import {streamMeter} from './streamMeter';
import {bufferedSpans, startSignal, type BufferedSpan, type PlaybackSignal} from './playbackSignal';
import {WatchClock} from './watchClock';
import {createPortal, flushSync} from 'react-dom';
import {desktop, type Row} from './desktop';
import {serialized} from './browseCache';
import {formatBytes} from './queue';
import {useMedia} from './mediaContext';
import {playVariant, selectPlayback, manualPlayback} from './quality';
import {localSource,openLocal,releasePlayback,remoteBlocked} from './catalogPlayback';
import Cover from './Cover';
import {
  clamp,
  clampMini,
  defaultMini,
  defaultRect,
  fitRect,
  miniSize,
  moveMini,
  moveRect,
  placeList,
  resizeRect,
  type Rect,
  type ResizeDir,
  type Viewport,
} from './FloatingPlayerLayout';
import './FloatingPlayer.css';

export type FloatingPlayerProps = {opening?: PlaybackSignal; rows: Row[]; initial: Row; proxy: string; close: () => void};

type VariantInfo = {media_id: string; size: number; width: number; height: number; codec?: string; localId?: number | null};
type PlayerRow = Row & {
  localId?: number | null;
  imageUrl?: string | null;
  variants?: VariantInfo[] | null;
  width?: number | null;
  height?: number | null;
  date?: number | null;
  duration?: number | null;
  kind?: string | null;
};
type MediaKind = 'video' | 'image' | 'audio' | 'other';
type MediaInfo = {kind: MediaKind; note?: string};
type Phase = 'idle' | 'opening' | 'ready' | 'error';
type PlayMode = 'single' | 'order' | 'repeat-one' | 'loop' | 'shuffle';
type OpenMenu = 'quality' | 'speed' | 'mode' | null;
type Mode = 'float' | 'mini' | 'full';
type Session = {
  rect: Rect | null;
  mini: {x: number; y: number} | null;
  rate: number;
  volume: number;
  muted: boolean;
  mode: PlayMode;
  list: boolean;
};

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const SLIDESHOW_MS = 4200;
const OPEN_TIMEOUT_MS = 30000;
const MAX_ZOOM = 8;
const MODES: {id: PlayMode; label: string; hint: string}[] = [
  {id: 'single', label: '单播', hint: '只播放当前项，结束后停止'},
  {id: 'order', label: '顺序', hint: '依次播放，到末尾停止'},
  {id: 'repeat-one', label: '单循环', hint: '当前项循环播放'},
  {id: 'loop', label: '列表循环', hint: '依次播放，到末尾后从头继续'},
  {id: 'shuffle', label: '随机', hint: '随机切换到列表中的其它项'},
];
const MODE_LABEL: Record<PlayMode, string> = {single: '单播', order: '顺序', 'repeat-one': '单循环', loop: '列表循环', shuffle: '随机'};
const KIND_LABEL: Record<MediaKind, string> = {video: '视频', image: '图片', audio: '音频', other: '文件'};
const STREAM_EXT = new Set(['mp4', 'webm', 'mkv', 'mov']);
const VIDEO_EXT = new Set(['mp4', 'webm', 'mkv', 'm4v', 'mov', 'avi', 'ts', 'flv', 'wmv', 'mpg', 'mpeg', '3gp', 'ogv', 'm2ts']);
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif', 'heic', 'heif', 'tif', 'tiff']);
const AUDIO_EXT = new Set(['mp3', 'm4a', 'ogg', 'oga', 'wav', 'flac', 'aac', 'opus', 'wma']);

/* 会话内保留的偏好（模块级，不写入持久存储）：关闭后重新打开仍沿用窗口位置、音量、倍速、模式与列表开关。 */
const session: Session = {rect: null, mini: null, rate: 1, volume: 0.8, muted: false, mode: 'order', list: true};

function clamp01(value: number) {
  return Number.isFinite(value) ? clamp(value, 0, 1) : 0;
}
function sameSpans(a: BufferedSpan[], b: BufferedSpan[]) {
  return a.length === b.length && a.every((span, i) => span.start === b[i].start && span.end === b[i].end);
}
function errorText(reason: unknown) {
  if (typeof reason === 'string') return reason;
  if (reason instanceof Error) return reason.message;
  try {
    return String(reason ?? '未知错误');
  } catch {
    return '未知错误';
  }
}
function fmtTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
function keyOf(row: PlayerRow) {
  if (row.localId !== undefined && row.localId !== null) return `local:${row.localId}`;
  return `${row.peer ?? ''}|${row.message_id ?? ''}|${row.media_id ?? ''}|${row.path ?? ''}`;
}
function extOf(row: PlayerRow) {
  const raw = String(row.path || row.title || '').trim().split(/[?#]/)[0];
  const match = /\.([a-z0-9]{2,5})$/i.exec(raw);
  return match ? match[1].toLowerCase() : '';
}
function titleOf(row: PlayerRow) {
  const raw = String(row.title || row.caption || row.path || '').trim();
  if (raw) return raw;
  return row.message_id !== undefined && row.message_id !== null ? `媒体 #${row.message_id}` : '未命名媒体';
}
function durationOfRow(row: PlayerRow) {
  const value = Number(row.duration);
  return Number.isFinite(value) && value > 0 ? value : 0;
}
function mediaSizeLabel(row: PlayerRow) {
  const parts: string[] = [];
  const w = Number(row.width), h = Number(row.height);
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) parts.push(`${Math.round(w)}×${Math.round(h)}`);
  const ext = extOf(row);
  if (ext) parts.push(ext.toUpperCase());
  if (row.variants && row.variants.length > 1) parts.push(`${row.variants.length} 个版本`);
  if ((row.localId !== undefined && row.localId !== null) || !!(row.variants && row.variants.some(item => item.localId !== undefined && item.localId !== null))) parts.push('本地');
  return parts.join(' · ');
}

/* 媒体类型判定：先看显式 kind，再看扩展名，最后按可用线索推断。 */
function classify(row: PlayerRow, localAvailable?: boolean): MediaInfo {
  const k = String(row.kind || '').toLowerCase();
  const ext = extOf(row);
  const local = localAvailable ?? ((row.localId !== undefined && row.localId !== null) || !!(row.variants && row.variants.some(item => item.localId !== undefined && item.localId !== null)));
  if (/image|photo|gif|sticker/.test(k)) return {kind: 'image'};
  if (/audio|voice|music/.test(k)) {
    return local ? {kind: 'audio'} : {kind: 'other', note: '音频仅支持本地文件在线播放，可下载后使用系统播放器收听。'};
  }
  if (/video|round|animation/.test(k)) {
    if (!local && VIDEO_EXT.has(ext) && !STREAM_EXT.has(ext)) {
      return {kind: 'other', note: `暂不支持 ${ext.toUpperCase()} 在线播放。支持 MP4 / WebM / MKV 及兼容编码的 MOV。`};
    }
    return {kind: 'video'};
  }
  const hasVariants = !!(row.variants && row.variants.length);
  if (IMAGE_EXT.has(ext)) return {kind: 'image'};
  if (AUDIO_EXT.has(ext)) {
    return local ? {kind: 'audio'} : {kind: 'other', note: '音频仅支持本地文件在线播放，可下载后使用系统播放器收听。'};
  }
  if (VIDEO_EXT.has(ext) || hasVariants) {
    if (!local && VIDEO_EXT.has(ext) && !STREAM_EXT.has(ext)) {
      return {kind: 'other', note: `暂不支持 ${ext.toUpperCase()} 在线播放。支持 MP4 / WebM / MKV 及兼容编码的 MOV。`};
    }
    return {kind: 'video'};
  }
  if (local) return {kind: 'video'};
  if (row.imageUrl) return {kind: 'image'};
  return {kind: 'other', note: '此项目暂不支持在播放器内预览，可下载后查看。'};
}

function qualityLabel(variant?: VariantInfo) {
  if (!variant) return '主源';
  const w = Number(variant.width) || 0;
  const h = Number(variant.height) || 0;
  const short = Math.min(w, h);
  return short > 0 ? `${Math.round(short)}p` : '未知画质';
}
function variantDetail(variant: VariantInfo) {
  const parts: string[] = [];
  const w = Number(variant.width) || 0;
  const h = Number(variant.height) || 0;
  if (w > 0 && h > 0) parts.push(`${Math.round(w)}×${Math.round(h)}`);
  if (variant.codec) parts.push(String(variant.codec).toUpperCase());
  if (Number.isFinite(variant.size) && variant.size > 0) parts.push(formatBytes(variant.size));
  return parts.join(' · ') || '大小未知';
}

function isTextEntry(target: EventTarget | null) {
  if (!(target instanceof Element)) return false;
  return !!target.closest('input:not([type="range"]):not([type="checkbox"]):not([type="radio"]), textarea, select, [contenteditable=""], [contenteditable="true"]');
}
function isSpaceOwned(target: EventTarget | null) {
  if (!(target instanceof Element)) return false;
  return !!target.closest('button, a[href], summary, input[type="checkbox"], input[type="radio"], [role="button"], [role="menuitemradio"]');
}

/* 线性图标：24 网格、1.8 描边、currentColor。 */
function Icon({name, size = 18}: {name: string; size?: number}) {
  let body: ReactNode;
  switch (name) {
    case 'play':
      body = <path d="M8 5.2v13.6L19 12z" fill="currentColor" stroke="none" />;
      break;
    case 'pause':
      body = (
        <>
          <rect x="6.6" y="5" width="3.8" height="14" rx="1.3" fill="currentColor" stroke="none" />
          <rect x="13.6" y="5" width="3.8" height="14" rx="1.3" fill="currentColor" stroke="none" />
        </>
      );
      break;
    case 'prev':
      body = (
        <>
          <path d="M19 6.2v11.6L10 12z" fill="currentColor" stroke="none" />
          <path d="M6.2 6v12" strokeWidth="2.2" />
        </>
      );
      break;
    case 'next':
      body = (
        <>
          <path d="M5 6.2v11.6L14 12z" fill="currentColor" stroke="none" />
          <path d="M17.8 6v12" strokeWidth="2.2" />
        </>
      );
      break;
    case 'vol':
      body = (
        <>
          <path d="M4 9.5v5h3.2L12 18.5v-13L7.2 9.5z" />
          <path d="M15.4 9.2a4 4 0 0 1 0 5.6" />
          <path d="M17.9 6.8a7.4 7.4 0 0 1 0 10.4" />
        </>
      );
      break;
    case 'vol-low':
      body = (
        <>
          <path d="M4 9.5v5h3.2L12 18.5v-13L7.2 9.5z" />
          <path d="M15.4 9.2a4 4 0 0 1 0 5.6" />
        </>
      );
      break;
    case 'mute':
      body = (
        <>
          <path d="M4 9.5v5h3.2L12 18.5v-13L7.2 9.5z" />
          <path d="M15.5 9.5l5 5M20.5 9.5l-5 5" />
        </>
      );
      break;
    case 'star':
      body = <path d="M12 3.8l2.55 5.2 5.7.8-4.15 4.05.98 5.7L12 16.85 6.92 19.55l.98-5.7L3.75 9.8l5.7-.8z" />;
      break;
    case 'star-on':
      body = <path d="M12 3.8l2.55 5.2 5.7.8-4.15 4.05.98 5.7L12 16.85 6.92 19.55l.98-5.7L3.75 9.8l5.7-.8z" fill="currentColor" />;
      break;
    case 'download':
      body = (
        <>
          <path d="M12 4v10.5" />
          <path d="M7.6 10.6L12 15l4.4-4.4" />
          <path d="M5 19.5h14" />
        </>
      );
      break;
    case 'list':
      body = (
        <>
          <path d="M8.5 6.5h11M8.5 12h11M8.5 17.5h11" />
          <circle cx="4.6" cy="6.5" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="4.6" cy="12" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="4.6" cy="17.5" r="1.1" fill="currentColor" stroke="none" />
        </>
      );
      break;
    case 'mini':
      body = (
        <>
          <rect x="3" y="4.5" width="18" height="15" rx="3" />
          <rect x="12" y="11" width="6.5" height="5" rx="1.3" fill="currentColor" stroke="none" />
        </>
      );
      break;
    case 'expand':
      body = (
        <>
          <rect x="3" y="4.5" width="18" height="15" rx="3" />
          <path d="M9 15l6-6M10.2 9H15v4.8" />
        </>
      );
      break;
    case 'full':
      body = <path d="M4.5 9.5V4.5h5M19.5 9.5V4.5h-5M4.5 14.5v5h5M19.5 14.5v5h-5" />;
      break;
    case 'compress':
      body = <path d="M9.5 4.5v5h-5M14.5 4.5v5h5M9.5 19.5v-5h-5M14.5 19.5v-5h5" />;
      break;
    case 'close':
      body = <path d="M6.2 6.2l11.6 11.6M17.8 6.2L6.2 17.8" />;
      break;
    case 'chevron':
      body = <path d="M6.5 9.2l5.5 5.6 5.5-5.6" />;
      break;
    case 'check':
      body = <path d="M5 12.6l4.4 4.4L19 7.4" />;
      break;
    case 'zoom-in':
      body = (
        <>
          <circle cx="10.6" cy="10.6" r="6.4" />
          <path d="M10.6 7.8v5.6M7.8 10.6h5.6" />
          <path d="M15.4 15.4L20 20" />
        </>
      );
      break;
    case 'zoom-out':
      body = (
        <>
          <circle cx="10.6" cy="10.6" r="6.4" />
          <path d="M7.8 10.6h5.6" />
          <path d="M15.4 15.4L20 20" />
        </>
      );
      break;
    case 'fit':
      body = (
        <>
          <path d="M4.5 9V4.5h5M19.5 9V4.5h-5M4.5 15v4.5h5M19.5 15v4.5h-5" />
          <rect x="8.6" y="8.6" width="6.8" height="6.8" rx="1.2" />
        </>
      );
      break;
    case 'mode-single':
      body = (
        <>
          <path d="M7 5.5v13l9-6.5z" fill="currentColor" stroke="none" />
          <path d="M18.6 6v12" strokeWidth="2.2" />
        </>
      );
      break;
    case 'mode-order':
      body = <path d="M4 12h15M13.6 6.5L19.2 12l-5.6 5.5" />;
      break;
    case 'mode-repeat-one':
      body = (
        <>
          <path d="M17 3.6L20 6.6l-3 3" />
          <path d="M4 11V9.6a3 3 0 0 1 3-3h13" />
          <path d="M7 20.4l-3-3 3-3" />
          <path d="M20 13v1.4a3 3 0 0 1-3 3H4" />
          <path d="M12 9.6l1.6-1v6.2" strokeWidth="1.9" />
        </>
      );
      break;
    case 'mode-loop':
      body = (
        <>
          <path d="M17 3.6L20 6.6l-3 3" />
          <path d="M4 11V9.6a3 3 0 0 1 3-3h13" />
          <path d="M7 20.4l-3-3 3-3" />
          <path d="M20 13v1.4a3 3 0 0 1-3 3H4" />
        </>
      );
      break;
    case 'mode-shuffle':
      body = (
        <>
          <path d="M4 7h3.2c2 0 3.3 1 4.3 2.6" />
          <path d="M12.8 14.4c1 1.6 2.3 2.6 4.3 2.6H20" />
          <path d="M17 14l3 3-3 3" />
          <path d="M4 17h3.2c1 0 1.9-.3 2.6-.8" />
          <path d="M12.2 7.8c1-.5 1.9-.8 2.9-.8H20" />
          <path d="M17 4l3 3-3 3" />
        </>
      );
      break;
    case 'video':
      body = (
        <>
          <rect x="3" y="4.8" width="18" height="14.4" rx="3" />
          <path d="M10.2 9.2l4.8 2.8-4.8 2.8z" fill="currentColor" stroke="none" />
        </>
      );
      break;
    case 'image':
      body = (
        <>
          <rect x="3" y="4.5" width="18" height="15" rx="3" />
          <circle cx="8.6" cy="9.6" r="1.5" />
          <path d="M4 17l4.8-4 3.4 2.6L15.6 12l4.4 4.4" />
        </>
      );
      break;
    case 'audio':
      body = (
        <>
          <path d="M9 17.6V6l10-2v11.6" />
          <circle cx="6.4" cy="17.6" r="2.6" />
          <circle cx="16.4" cy="15.6" r="2.6" />
        </>
      );
      break;
    case 'file':
      body = (
        <>
          <path d="M6 3.8h7.4L18 8.4v11.8H6z" />
          <path d="M13.2 3.8v4.8H18" />
        </>
      );
      break;
    case 'alert':
      body = (
        <>
          <path d="M12 4.2L2.9 19.4h18.2z" />
          <path d="M12 10v4.6" />
          <circle cx="12" cy="17" r="0.95" fill="currentColor" stroke="none" />
        </>
      );
      break;
    case 'refresh':
      body = (
        <>
          <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
          <path d="M19.6 4.6v4.2h-4.2" />
        </>
      );
      break;
    default:
      body = <circle cx="12" cy="12" r="8" />;
  }
  return (
    <svg className="fp-icon" viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {body}
    </svg>
  );
}

function kindIcon(kind: MediaKind) {
  return kind === 'video' ? 'video' : kind === 'image' ? 'image' : kind === 'audio' ? 'audio' : 'file';
}

function videoErrorCopy(code: number | undefined, audio: boolean) {
  const what = audio ? '音频' : '视频';
  if (code === 2) return {title: `读取${what}失败`, text: '读取数据中途断开。文件可能已移动、删除，或网络与代理暂时不可用。'};
  if (code === 3) return {title: `${what}解码失败`, text: '解码失败。文件可能已损坏，或编码方式不受系统播放组件支持。'};
  if (code === 4) return {title: `不支持此${what}格式`, text: '系统播放组件不支持此格式或编码（例如部分 MKV、HEVC 或 AV1），可下载后用系统播放器打开。'};
  return {title: `无法播放此${what}`, text: '内置播放器无法读取当前媒体，请重试或下载后观看。'};
}

export default function FloatingPlayer(props: FloatingPlayerProps) {
  const {scope} = useMedia();
  const owner = useRef(scope);
  const valid = owner.current === scope;
  useLayoutEffect(() => { if (!valid) props.close(); }, [valid, props.close]);
  return valid ? <Playback {...props}/> : null;
}

function Playback({rows, initial, proxy, close, opening}: FloatingPlayerProps) {
  const signal = useRef<PlaybackSignal | undefined>(undefined);
  const pendingSignal = useRef(opening);
  const [sourceRev, setSourceRev] = useState(0);
  function prepareSignal() {
    const next = startSignal();
    pendingSignal.current?.end();
    pendingSignal.current = next;
  }
  function connectSignal() {
    if (!signal.current || signal.current.ended) {
      const pending = pendingSignal.current;
      signal.current = pending && !pending.ended ? pending : startSignal();
      pendingSignal.current = undefined;
    }
    return signal.current;
  }
  const watch = useRef(new WatchClock());
  const bridge = useRef<ReturnType<typeof nativePlayer> | null>(null);
  const [outside, setOutside] = useState(false);
  /* 原生播放（mpv 独立窗口）：遮罩期间暂停本地 <video> 但不拆源，流授权保留到结束。 */
  const [native, setNativeState] = useState(false);
  const [nativeReturning, setNativeReturningState] = useState(false);
  const nativeRef = useRef(false);
  const nativeReturningRef = useRef(false);
  const nativeSessionRef = useRef<string | null>(null);
  const nativeTokenRef = useRef(0);
  const nativeResumeRef = useRef(false);
  const independent = useRef(false);
  const remoteEvent = useRef<(e:PlayerEvent)=>void>(()=>{});
  const media = useMedia();
  const mediaRef = useRef(media);
  mediaRef.current = media;

  const list = rows as unknown as PlayerRow[];
  const rowsRef = useRef(list);
  rowsRef.current = list;
  const initialRow = initial as unknown as PlayerRow;

  /* ---------- 当前项：按稳定 key 跟随 rows 的追加/刷新 ---------- */
  const [currentKey, setCurrentKey] = useState(() => keyOf(initialRow));
  const lastIndexRef = useRef(0);
  const index = useMemo(() => {
    if (!list.length) return -1;
    let found = list.findIndex(item => keyOf(item) === currentKey);
    if (found < 0) found = list.findIndex(item => keyOf(item) === keyOf(initialRow));
    if (found < 0) found = Math.min(Math.max(lastIndexRef.current, 0), list.length - 1);
    return found;
  }, [list, currentKey, initialRow]);
  const row: PlayerRow = index >= 0 ? list[index] : initialRow;
  const activeKey = keyOf(row);
  if (index >= 0) lastIndexRef.current = index;
  const keyFound = index >= 0 && keyOf(row) === currentKey;

  const [qualityRev,setQualityRev]=useState(0);
  // Network measurements inform the next open, not a mid-play source change.
  const variant=useMemo<VariantInfo|undefined>(()=>playVariant(row as Row),[row,qualityRev]);
  // 本地优待：当前版本（或行本身）有本地文件时直接走 tgdvideo 协议，不占用远程流槽位。
  const sameDocument = !variant || (variant.media_id === row.media_id && variant.size === row.size);
  const catalogSource = localSource(row,variant?.media_id);
  const localId = row.catalog ? (catalogSource ? 0 : null) : variant?.localId ?? (sameDocument ? row.localId : undefined) ?? null;
  const info = classify(row, localId !== null);
  const kind = info.kind;
  const isTimeMedia = kind === 'video' || kind === 'audio';
  const title = titleOf(row);
  const total = Math.max(1, list.length);
  const variantId = variant?.media_id ?? '';
  const variantCount = row.variants?.length ?? 0;
  let manual = false;
  try {
    manual = !!manualPlayback();
  } catch {
    manual = false;
  }

  /* ---------- UI 状态 ---------- */
  const [mode, setMode] = useState<Mode>('float');
  const modeRef = useRef<Mode>('float');
  modeRef.current = mode;
  const [listOpen, setListOpenState] = useState(session.list);
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [feedback, setFeedback] = useState('');
  const [vp, setVp] = useState<Viewport>(() => ({w: window.innerWidth, h: window.innerHeight}));
  const [rect, setRectState] = useState<Rect>(() => {
    const view = {w: window.innerWidth, h: window.innerHeight};
    return session.rect ? fitRect(session.rect, view, session.list) : defaultRect(view, session.list);
  });
  const [mini, setMiniState] = useState(() => {
    const view = {w: window.innerWidth, h: window.innerHeight};
    return session.mini ? clampMini(session.mini, view) : defaultMini(view);
  });
  const [dragging, setDragging] = useState(false);
  const [snap, setSnap] = useState<{x: 0 | 1 | 2; y: 0 | 1 | 2}>({x: 0, y: 0});
  const [idle, setIdle] = useState(false);

  const [phase, setPhaseState] = useState<Phase>('idle');
  const [buffering, setBuffering] = useState(false);
  const [paused, setPausedState] = useState(true);
  const [time, setTimeState] = useState(0);
  const [duration, setDurationState] = useState(0);
  const [spans, setSpans] = useState<BufferedSpan[]>([]);
  const [scrub, setScrub] = useState<number | null>(null);
  const [error, setError] = useState<{title: string; text: string} | null>(null);
  const [attempt, setAttempt] = useState(0);

  const [, setFavRev] = useState(0); // toggle 后触发重渲染以重新读取 favorite getter
  const [favHint, setFavHint] = useState<{key: string; value: boolean} | null>(null);
  const [downloadBusy, setDownloadBusy] = useState(false);
  const [imgState, setImgState] = useState<'loading' | 'ready' | 'error'>('ready');
  const [imgNonce, setImgNonce] = useState(0);
  const [view, setView] = useState({z: 1, x: 0, y: 0});
  const [panning, setPanning] = useState(false);
  const [slideTick, setSlideTick] = useState(0);
  const [speed, setSpeedState] = useState(session.rate);
  const [volume, setVolumeState] = useState(session.volume);
  const [muted, setMutedState] = useState(session.muted);
  const [playMode, setPlayModeState] = useState<PlayMode>(session.mode);

  /* ---------- 镜像 ref：事件与异步任务始终读取最新值 ---------- */
  const phaseRef = useRef<Phase>('idle');
  // 初始意图：视频/音频打开即尝试播放（pausedRef=false），图片/其他为静止；early-return 依赖此初值。
  const pausedRef = useRef(kind !== 'video' && kind !== 'audio');
  const timeRef = useRef(0);
  const durationRef = useRef(0);
  const kindRef = useRef<MediaKind>(kind);
  const rowRef = useRef<PlayerRow>(row);
  const indexRef = useRef(index);
  const variantRef = useRef<VariantInfo | undefined>(variant);
  const localIdRef = useRef<number | null>(localId);
  const volumeRef = useRef(session.volume);
  const mutedRef = useRef(session.muted);
  const rateRef = useRef(session.rate);
  const modePlayRef = useRef<PlayMode>(session.mode);
  rowRef.current = row;
  kindRef.current = kind;
  indexRef.current = index;
  variantRef.current = variant;
  localIdRef.current = localId;

  const genRef = useRef(0);
  const streamIdRef = useRef<number | null>(null);
  const [networkRate,setNetworkRate]=useState('');
  const [resolved,setResolved]=useState(false);
  const [connecting,setConnecting]=useState(false);
  const networkNote=[buffering?'缓冲中':phase==='opening'?(resolved?'加载视频':connecting?'正在连接视频':'准备播放'):'',networkRate].filter(Boolean).join(' · ');
  const detachedRef = useRef(true);
  const pendingRef = useRef<{at: number | null; play: boolean} | null>(null);
  const pendingSeekRef = useRef(0);
  const resumeNoteRef = useRef(false);
  const wantPlayRef = useRef(false);
  const timerRef = useRef<number | undefined>(undefined);
  const feedbackTimerRef = useRef<number | undefined>(undefined);
  const lastRecordRef = useRef(0);
  const historyRef = useRef<number[]>([]);
  const suppressClickRef = useRef(false);
  const pointerSeekRef = useRef(false);
  const scrubRef = useRef<number | null>(null);
  const downloadBusyRef = useRef(false);
  const askedMoreRef = useRef(-1);

  const videoRef = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const winRef = useRef<HTMLElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const naturalRef = useRef({w: 0, h: 0});
  const itemsRef = useRef<HTMLOListElement>(null);
  const activeItemRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const restoreFocusRef = useRef<Element | null>(null);

  /* ---------- 状态镜像 setter ---------- */
  const setPhase = (next: Phase) => {
    phaseRef.current = next;
    setPhaseState(next);
  };
  const setPaused = (next: boolean) => {
    pausedRef.current = next;
    setPausedState(next);
  };
  const setTime = (next: number) => {
    timeRef.current = next;
    setTimeState(next);
  };
  const setDuration = (next: number) => {
    durationRef.current = next;
    setDurationState(next);
  };

  /* ---------- mediaContext 的薄封装：上下文异常不应中断播放 ---------- */
  function saveProgress(target: PlayerRow, seconds: number, dur: number) {
    if (!watch.current.eligible(keyOf(target))) return;
    if (!target || !Number.isFinite(seconds) || seconds < 0) return;
    try {
      mediaRef.current.record(target as Row, Math.max(0, seconds), Number.isFinite(dur) && dur > 0 ? dur : 0);
    } catch {
      /* 上下文不可用时忽略 */
    }
  }
  function resumeFor(target: PlayerRow) {
    try {
      const pos = mediaRef.current.position(target as Row);
      return Number.isFinite(pos) && pos > 0 ? pos : 0;
    } catch {
      return 0;
    }
  }
  /* mediaContext 契约：favorite(row) 是只读 getter；toggle(row) 才是收藏开关（播放 / 暂停 / 切项不得调用 toggle）。 */
  function readFavorite(target: PlayerRow) {
    try {
      return !!mediaRef.current.favorite(target as Row);
    } catch {
      return false;
    }
  }
  function manualFlag() {
    try {
      return !!manualPlayback();
    } catch {
      return false;
    }
  }

  function flash(text: string) {
    setFeedback(text);
    if (feedbackTimerRef.current !== undefined) window.clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = window.setTimeout(() => {
      feedbackTimerRef.current = undefined;
      setFeedback('');
    }, 1700);
  }

  /* ---------- 原生播放（mpv 独立窗口） ---------- */
  function setNative(next: boolean) {
    nativeRef.current = next;
    setNativeState(next);
  }
  function setNativeReturning(next: boolean) {
    nativeReturningRef.current = next;
    setNativeReturningState(next);
  }
  function nativeSourceId(): number | null {
    const id = streamIdRef.current ?? localIdRef.current;
    return typeof id === 'number' && Number.isInteger(id) && id > 0 ? id : null;
  }
  /* 强制结束原生播放（关闭 / 切源 / 卸载）：立即作废会话，晚到的 mpv_play 结果不再生效。 */
  function stopNative() {
    const session = nativeSessionRef.current;
    nativeTokenRef.current++;
    nativeSessionRef.current = null;
    if (session) {
      try {
        void desktop.mpvStop(session).catch(() => {});
      } catch {
        /* 忽略 */
      }
    }
    if (nativeRef.current) setNative(false);
    if (nativeReturningRef.current) setNativeReturning(false);
  }
  /* 返回原播放器：请求 mpv 关闭窗口，继续等待 mpv_play resolve 以取得最后进度。 */
  function returnNative() {
    const session = nativeSessionRef.current;
    if (!session || nativeReturningRef.current) return;
    setNativeReturning(true);
    const fail = () => {
      if (nativeSessionRef.current !== session) return;
      setNativeReturning(false);
      flash('无法结束原生播放，请稍后重试');
    };
    try {
      void desktop.mpvStop(session).catch(fail);
    } catch {
      fail();
    }
  }
  function restoreNativeProgress(pos: number) {
    const el = videoRef.current;
    const dur = durationRef.current;
    let target = Math.max(0, pos);
    if (dur > 0) target = Math.min(target, Math.max(0, dur - 0.05));
    setPaused(true);
    setBuffering(false);
    setTime(target);
    if (el && el.getAttribute('src') && !detachedRef.current) {
      try {
        el.currentTime = target;
      } catch {
        /* 忽略 */
      }
      try {
        el.pause();
      } catch {
        /* 忽略 */
      }
    }
    if (kindRef.current === 'video' || kindRef.current === 'audio') saveProgress(rowRef.current, target, dur);
    flash(`已返回原播放器 · ${fmtTime(target)}`);
  }
  async function startNative() {
    if (nativeRef.current) return;
    if (kindRef.current !== 'video' || phaseRef.current !== 'ready' || independent.current || outside) return;
    const id = nativeSourceId();
    if (id === null) {
      flash('当前没有可用的播放源');
      return;
    }
    const el = videoRef.current;
    const wasPlaying = !!el && !el.paused && !pausedRef.current;
    let start = timeRef.current;
    try {
      if (el && Number.isFinite(el.currentTime)) start = el.currentTime;
    } catch {
      /* 忽略 */
    }
    if (!Number.isFinite(start) || start < 0) start = 0;
    const session = crypto.randomUUID();
    const token = ++nativeTokenRef.current;
    nativeSessionRef.current = session;
    nativeResumeRef.current = wasPlaying;
    setNative(true);
    setNativeReturning(false);
    setOpenMenu(null);
    setBuffering(false);
    setPaused(true);
    signal.current?.end();
    watch.current.break();
    // 只暂停本地 <video> 避免双播；不调用拆源逻辑，流授权保留到原生播放结束。
    if (el) {
      try {
        el.pause();
      } catch {
        /* 忽略 */
      }
    }
    let result: number;
    try {
      result = await desktop.mpvPlay({
        id,
        session,
        start,
        volume: clamp01(volumeRef.current),
        muted: mutedRef.current,
        speed: rateRef.current,
      });
    } catch (reason) {
      if (nativeTokenRef.current !== token || nativeSessionRef.current !== session) return;
      nativeSessionRef.current = null;
      setNative(false);
      setNativeReturning(false);
      flash('原生播放失败：' + errorText(reason));
      if (nativeResumeRef.current) startPlayback();
      nativeResumeRef.current = false;
      return;
    }
    if (nativeTokenRef.current !== token || nativeSessionRef.current !== session) return;
    nativeSessionRef.current = null;
    setNative(false);
    setNativeReturning(false);
    const pos = typeof result === 'number' && Number.isFinite(result) && result >= 0 ? result : start;
    restoreNativeProgress(pos);
    nativeResumeRef.current = false;
  }

  /* ---------- 窗口几何 ---------- */
  const toggleList = (next?: boolean) => {
    const value = next ?? !listOpen;
    session.list = value;
    setListOpenState(value);
  };
  function changeMode(next: Mode) {
    setOpenMenu(null);
    if (next === 'full') {
      if (mode === 'full') return;
      setIdle(false);
      setMode('full');
      return;
    }
    if (next === 'mini') {
      setMiniState(pos => clampMini(pos, vp));
      setMode('mini');
      setIdle(false);
      return;
    }
    setRectState(current => fitRect(current, vp, listOpen));
    setMode('float');
  }

  function startPointerSession(onMove: (ev: PointerEvent) => void, onEnd: () => void) {
    const move = (ev: PointerEvent) => onMove(ev);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      onEnd();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  function onHeadPointerDown(e: ReactPointerEvent<HTMLElement>) {
    if (e.button !== 0 || mode === 'full') return;
    const target = e.target as Element | null;
    if (target && target.closest('button, a, input, select, [role="button"], [role="menu"]')) return;
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    let moved = false;
    suppressClickRef.current = false;
    if (mode === 'mini') {
      const origin = {x: mini.x, y: mini.y};
      startPointerSession(
        ev => {
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
          if (!moved) {
            moved = true;
            setDragging(true);
          }
          setMiniState(moveMini(origin, dx, dy, vp));
        },
        () => {
          setDragging(false);
          suppressClickRef.current = moved;
          setMiniState(current => {
            const settled = clampMini(current, vp);
            session.mini = settled;
            return settled;
          });
        },
      );
      return;
    }
    const origin = rect;
    startPointerSession(
      ev => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return;
        if (!moved) {
          moved = true;
          setDragging(true);
        }
        const result = moveRect(origin, dx, dy, vp, listOpen);
        setSnap({x: result.snapX, y: result.snapY});
        setRectState(result.rect);
      },
      () => {
        setDragging(false);
        setSnap({x: 0, y: 0});
        setRectState(current => {
          const settled = fitRect(current, vp, listOpen);
          session.rect = settled;
          return settled;
        });
      },
    );
  }

  function onResizePointerDown(e: ReactPointerEvent<HTMLElement>, dir: ResizeDir) {
    if (mode !== 'float' || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const origin = rect;
    setDragging(true);
    startPointerSession(
      ev => {
        setRectState(resizeRect(origin, dir, ev.clientX - startX, ev.clientY - startY, vp));
      },
      () => {
        setDragging(false);
        setRectState(current => {
          const settled = fitRect(current, vp, listOpen);
          session.rect = settled;
          return settled;
        });
      },
    );
  }

  function onHeadClick(e: ReactMouseEvent<HTMLElement>) {
    if (mode !== 'mini') return;
    const target = e.target as Element | null;
    if (target && target.closest('button')) return;
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    changeMode('float');
  }

  function onHeadDoubleClick(e: ReactMouseEvent<HTMLElement>) {
    const target = e.target as Element | null;
    if (target && target.closest('button')) return;
    if (mode === 'float') changeMode('full');
    else if (mode === 'full') changeMode('float');
    else changeMode('float');
  }

  /* ---------- 媒体源生命周期 ---------- */
  function detachVideoElement(el = videoRef.current) {
    signal.current?.end();
    watch.current.break();
    bridge.current?.send({reset:true});
    if (!el) return;
    try {
      el.pause();
    } catch {
      /* 元素可能已被移除 */
    }
    try {
      el.removeAttribute('src');
      el.load();
    } catch {
      /* 忽略 */
    }
  }
  function releaseStream(id: number | null) {
    if (id === null || id === undefined) return;
    try {
      releasePlayback(id);
    } catch {
      /* 忽略 */
    }
  }
  function applyElementPrefs(el: HTMLVideoElement) {
    try {
      el.volume = clamp01(volumeRef.current);
      el.muted = mutedRef.current;
      el.playbackRate = rateRef.current;
    } catch {
      /* 忽略 */
    }
  }
  /* 拆源：暂停、断开读取并释放流占用（暂停断读 / 切换 / 关闭）。 */
  function teardownSource(recordIt: boolean) {
    stopNative();
    pendingSignal.current?.end();
    const el = videoRef.current;
    const target = rowRef.current;
    const k = kindRef.current;
    if (recordIt && el && el.getAttribute('src')) {
      let t = timeRef.current;
      try {
        if (Number.isFinite(el.currentTime)) t = el.currentTime;
      } catch {
        /* 忽略 */
      }
      saveProgress(target, t, durationRef.current);
    }
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    genRef.current++;
    detachVideoElement();
    setSpans([]);
    const id = streamIdRef.current;
    streamIdRef.current = null;
    releaseStream(id);
    detachedRef.current = true;
    void k;
  }
  function failLoad(gen: number, titleText: string, text: string) {
    if (gen !== genRef.current) return;
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    genRef.current++;
    detachVideoElement();
    setSpans([]);
    const id = streamIdRef.current;
    streamIdRef.current = null;
    releaseStream(id);
    detachedRef.current = true;
    setPaused(true);
    setBuffering(false);
    setPhase('error');
    setError({title: titleText, text});
  }
  function safePlay(el: HTMLVideoElement) {
    const gen = genRef.current;
    const current = connectSignal();
    try {
      const result = el.play();
      if (result && typeof result.catch === 'function') {
        result.then(() => trace('play-result',gen,1), (reason: unknown) => {
          trace('play-result',gen,0,Number(el.paused));
          const name = (reason as {name?: string} | null)?.name || '';
          if (gen !== genRef.current || current !== signal.current || el !== videoRef.current) return;
          if (name === 'AbortError' && !el.paused) return;
          current.end();
          if (name === 'NotAllowedError') {
            setPaused(true);
            setBuffering(false);
            flash('点击播放以开始（系统阻止了自动播放）');
            return;
          }
          if (name === 'NotSupportedError') return; // error 事件会给出具体原因
          setPaused(true);
          setBuffering(false);
        });
      }
    } catch {
      current.end();
      setPaused(true);
    }
  }
  function updateBuffered(el: HTMLVideoElement) {
    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationRef.current;
    const next = bufferedSpans(el, dur);
    setSpans(current => (sameSpans(current, next) ? current : next));
  }
  function pausePlayback(record = true) {
    if (nativeRef.current) {
      // 托盘暂停或队列交接：等待原生窗口返回进度，不让失败回退重新出声。
      nativeResumeRef.current = false;
      returnNative();
      return;
    }
    pendingSignal.current?.end();
    signal.current?.end();
    watch.current.break();
    wantPlayRef.current = false;
    pendingRef.current = null;
    const k = kindRef.current;
    const target = rowRef.current;
    if (k === 'image') {
      if (!pausedRef.current) setPaused(true);
      return;
    }
    if (k !== 'video' && k !== 'audio') return;
    const wasPaused = pausedRef.current;
    const el = videoRef.current;
    if (wasPaused && detachedRef.current) return; // 已暂停且已拆源：无需重复处理
    if (el && el.readyState && el.getAttribute('src')) {
      try {
        const t = el.currentTime;
        if (Number.isFinite(t) && t >= 0) setTime(t);
      } catch {
        /* 忽略 */
      }
    }
    setPaused(true);
    if (record) saveProgress(target, timeRef.current, durationRef.current);
    const remote = localIdRef.current === null;
    if (remote || independent.current || phaseRef.current === 'opening') {
      teardownSource(false);
      setBuffering(false);
      if (phaseRef.current !== 'error') setPhase('idle');
    } else if (el) {
      try {
        el.pause();
      } catch {
        /* 忽略 */
      }
    }
  }

  function startPlayback() {
    if (nativeRef.current) return;
    const k = kindRef.current;
    if (k === 'image') {
      if (pausedRef.current) setPaused(false);
      return;
    }
    if (k !== 'video' && k !== 'audio') return;
    if (phaseRef.current === 'error') {
      retryLoad();
      return;
    }
    const el = videoRef.current;
    setPaused(false);
    if (el && el.getAttribute('src') && !detachedRef.current) {
      const dur = durationRef.current;
      if (el.ended || (dur > 0.3 && timeRef.current >= dur - 0.08)) {
        try {
          el.currentTime = 0;
        } catch {
          /* 忽略 */
        }
        setTime(0);
      }
      applyElementPrefs(el);
      safePlay(el);
      return;
    }
    prepareSignal();
    pendingRef.current = {at: timeRef.current > 0.05 ? timeRef.current : null, play: true};
    detachedRef.current = false;
    setError(null);
    setPhase('opening');
    setAttempt(n => n + 1);
  }

  function retryLoad() {
    prepareSignal();
    pendingRef.current = {at: timeRef.current > 0.05 ? timeRef.current : null, play: true};
    detachedRef.current = false;
    setError(null);
    setPaused(false);
    setPhase('opening');
    setAttempt(n => n + 1);
  }

  function togglePlayback() {
    if (nativeRef.current) return;
    if (kindRef.current === 'other') return;
    if (pausedRef.current) startPlayback();
    else pausePlayback(true);
  }

  function replayCurrent() {
    const el = videoRef.current;
    setBuffering(false);
    setPaused(false);
    if (el && el.getAttribute('src') && !detachedRef.current && phaseRef.current === 'ready') {
      try {
        el.currentTime = 0;
      } catch {
        /* 忽略 */
      }
      setTime(0);
      safePlay(el);
      return;
    }
    prepareSignal();
    pendingRef.current = {at: 0, play: true};
    detachedRef.current = false;
    setAttempt(n => n + 1);
  }

  function pickRandom(exclude: number, count: number) {
    if (count <= 1) return 0;
    let n = Math.floor(Math.random() * (count - 1));
    if (n >= exclude) n++;
    return n;
  }

  function goTo(target: number, opts: {play: boolean; auto?: boolean}) {
    stopNative();
    const items = rowsRef.current;
    if (target < 0 || target >= items.length) return;
    const current = rowRef.current;
    if (kindRef.current === 'video' || kindRef.current === 'audio') saveProgress(current, timeRef.current, durationRef.current);
    const next = items[target];
    const nextInfo = classify(next);
    const play = opts.play && nextInfo.kind !== 'other';
    if (play && (nextInfo.kind === 'video' || nextInfo.kind === 'audio')) prepareSignal();
    if (!opts.auto && indexRef.current >= 0 && indexRef.current !== target) {
      historyRef.current.push(indexRef.current);
      if (historyRef.current.length > 40) historyRef.current.shift();
    }
    setOpenMenu(null);
    setScrub(null);
    scrubRef.current = null;
    setError(null);
    setBuffering(false);
    setTime(0);
    setDuration(durationOfRow(next));
    setSpans([]);
    setPaused(!play);
    pendingRef.current = {at: null, play};
    detachedRef.current = false;
    setView({z: 1, x: 0, y: 0});
    naturalRef.current = {w: 0, h: 0};
    setCurrentKey(keyOf(next));
  }

  /* 到达列表末尾或结束：按当前播放模式决定停止 / 重播 / 切到下一项。 */
  function autoAdvance(from: 'ended' | 'slide') {
    watch.current.break();
    const currentMode = modePlayRef.current;
    const items = rowsRef.current;
    const count = items.length;
    const idx = indexRef.current;
    if (count <= 0) return;
    if (currentMode === 'single') {
      if (from === 'slide') setPaused(true);
      return;
    }
    if (currentMode === 'repeat-one') {
      if (from === 'slide') setSlideTick(n => n + 1);
      else replayCurrent();
      return;
    }
    let next: number | null = null;
    if (count === 1) next = currentMode === 'order' ? null : 0;
    else if (currentMode === 'shuffle') next = pickRandom(Math.max(idx, 0), count);
    else if (idx >= 0 && idx + 1 < count) next = idx + 1;
    else next = currentMode === 'loop' ? 0 : null;
    if (next === null) {
      if (from === 'slide') setPaused(true);
      return;
    }
    if (next === idx) {
      if (from === 'slide') setSlideTick(n => n + 1);
      else replayCurrent();
      return;
    }
    goTo(next, {play: true, auto: true});
  }

  function handleEnded() {
    signal.current?.end();
    const el = videoRef.current;
    const target = rowRef.current;
    const dur = durationRef.current > 0 ? durationRef.current : el && Number.isFinite(el.duration) ? el.duration : 0;
    if (dur > 0) setTime(dur);
    setPaused(true);
    setBuffering(false);
    saveProgress(target, dur, dur);
    if (localIdRef.current === null) {
      teardownSource(false);
      if (phaseRef.current !== 'error') setPhase('idle');
    }
    autoAdvance('ended');
  }

  /* ---------- 播放进度记录（2 秒节流） ---------- */
  function recordTick(force = false) {
    const now = Date.now();
    if (!force && now - lastRecordRef.current < 2000) return;
    if (timeRef.current <= 0) return;
    lastRecordRef.current = now;
    saveProgress(rowRef.current, timeRef.current, durationRef.current);
  }

  /* ---------- 切换项 / 上一项 / 下一项 ---------- */
  function canStep(dir: -1 | 1) {
    const count = rowsRef.current.length;
    if (count <= 1) return false;
    const currentMode = modePlayRef.current;
    if (currentMode === 'loop' || currentMode === 'shuffle') return true;
    const idx = indexRef.current;
    if (idx < 0) return true;
    return dir < 0 ? idx > 0 : idx + 1 < count;
  }
  function step(dir: -1 | 1) {
    if (!canStep(dir)) {
      flash(dir < 0 ? '已在列表开头' : '已在列表末尾');
      return;
    }
    const items = rowsRef.current;
    const count = items.length;
    const idx = indexRef.current;
    const currentMode = modePlayRef.current;
    let target: number | null = null;
    if (currentMode === 'shuffle' && count > 1) {
      if (dir < 0 && historyRef.current.length) {
        const back = historyRef.current.pop();
        if (back !== undefined && back >= 0 && back < count) target = back;
      }
      if (target === null) {
        target = pickRandom(Math.max(idx, 0), count);
        if (dir < 0 && idx >= 0) historyRef.current.push(idx);
      }
    } else {
      const raw = idx + dir;
      if (raw < 0) target = currentMode === 'loop' ? count - 1 : null;
      else if (raw >= count) target = currentMode === 'loop' ? 0 : null;
      else target = raw;
    }
    if (target === null) {
      flash(dir < 0 ? '已在列表开头' : '已在列表末尾');
      return;
    }
    if (currentMode !== 'shuffle' && dir > 0 && idx >= 0) {
      historyRef.current.push(idx);
      if (historyRef.current.length > 40) historyRef.current.shift();
    }
    const next = items[target];
    const nextKind = classify(next).kind;
    // 图片保持“静帧”（除非幻灯片本来就在播放）；视频 / 音频手动切换后直接播放。
    const play = nextKind === 'image' ? !pausedRef.current : nextKind !== 'other';
    goTo(target, {play});
  }
  function chooseFromList(target: number) {
    const next = rowsRef.current[target];
    if (!next) return;
    if (target === indexRef.current) {
      if (pausedRef.current && kindRef.current !== 'other') startPlayback();
      return;
    }
    const nextKind = classify(next).kind;
    goTo(target, {play: nextKind === 'video' || nextKind === 'audio'});
  }

  /* ---------- 切源（清晰度 / 版本） ---------- */
  function chooseVariant(next: VariantInfo | undefined) {
    const target = rowRef.current;
    try {
      selectPlayback(target as Row, next as Parameters<typeof selectPlayback>[1]);
    } catch (reason) {
      flash('切换版本失败：' + errorText(reason));
      return;
    }
    setOpenMenu(null);
    setQualityRev(n => n + 1);
    let resolved: VariantInfo | undefined;
    try {
      const picked = playVariant(target as Row) as unknown as VariantInfo | undefined;
      if (picked && typeof picked.media_id === 'string') resolved = picked;
    } catch {
      resolved = undefined;
    }
    const prevId = variantRef.current?.media_id ?? '';
    const nextId = resolved?.media_id ?? '';
    if (nextId !== prevId && kindRef.current === 'video') {
      stopNative();
      // A failed source also sets paused, but explicitly picking a different
      // source is a retry. A deliberate pause must still defer all reads.
      if (phaseRef.current === 'error') retryLoad();
      else {
        if (!pausedRef.current) prepareSignal();
        pendingRef.current = {at: timeRef.current, play: !pausedRef.current};
      }
      if (!detachedRef.current) setSourceRev(n => n + 1);
      setSpans([]);
    }
    if (next) flash(`已手选 ${qualityLabel(next)}${nextId !== prevId ? '，保留当前位置' : ''}`);
    else flash(`已切换为自动选源${resolved ? `（${qualityLabel(resolved)}）` : ''}`);
  }

  /* ---------- 收藏 / 下载 ---------- */
  function toggleFavorite() {
    const target = rowRef.current;
    const key = keyOf(target);
    const before = readFavorite(target);
    try {
      mediaRef.current.toggle(target as Row);
    } catch (reason) {
      flash('收藏失败：' + errorText(reason));
      return;
    }
    const after = readFavorite(target);
    // 正常情况下 toggle 同步生效，getter 立即反映新状态；若存储尚在加载（getter 未变），
    // 先按预期状态乐观显示并在稍后让位于 getter。
    if (after === before) {
      const expected = !before;
      setFavHint({key, value: expected});
      window.setTimeout(() => setFavHint(current => (current && current.key === key ? null : current)), 1200);
      flash(expected ? '已收藏' : '已取消收藏');
    } else {
      setFavHint(null);
      flash(after ? '已收藏' : '已取消收藏');
    }
    setFavRev(n => n + 1);
  }
  async function downloadCurrent() {
    const target = rowRef.current;
    if (target.downloadBlocked) { flash(target.downloadBlocked); return; }
    if (downloadBusyRef.current) return;
    downloadBusyRef.current = true;
    setDownloadBusy(true);
    const locked = manualFlag() && variantRef.current?.media_id ? variantRef.current.media_id : undefined;
    const label = locked ? qualityLabel(variantRef.current) : '';
    try {
      const result = await mediaRef.current.download([target], locked);
      if (result?.status === 'added' && result.count > 0 && locked) flash(`已加入下载：${label}`);
      else flash(result?.message || '未收到入队结果，请检查队列');
    } catch (reason) {
      flash('下载失败：' + errorText(reason));
    } finally {
      downloadBusyRef.current = false;
      setDownloadBusy(false);
    }
  }

  /* ---------- 播放偏好：倍速 / 音量 / 模式 ---------- */
  function setRate(next: number) {
    watch.current.break();
    const value = clamp(next, SPEEDS[0], SPEEDS[SPEEDS.length - 1]);
    session.rate = value;
    rateRef.current = value;
    setSpeedState(value);
    const el = videoRef.current;
    if (el) {
      try {
        el.playbackRate = value;
      } catch {
        /* 忽略 */
      }
    }
  }
  function stepRate(dir: -1 | 1) {
    const idx = SPEEDS.findIndex(s => Math.abs(s - rateRef.current) < 0.01);
    const base = idx < 0 ? Math.floor((SPEEDS.length - 1) / 2) : idx;
    const target = SPEEDS[clamp(base + dir, 0, SPEEDS.length - 1)];
    if (target === rateRef.current) {
      flash(`已是${dir > 0 ? '最高' : '最低'}倍速 ${target}×`);
      return;
    }
    setRate(target);
    flash(`倍速 ${target}×`);
  }
  function applyMuted(next: boolean) {
    session.muted = next;
    mutedRef.current = next;
    setMutedState(next);
    const el = videoRef.current;
    if (el) {
      try {
        el.muted = next;
      } catch {
        /* 忽略 */
      }
    }
  }
  function setVolume(next: number, nextMuted = mutedRef.current) {
    const value = clamp01(next);
    session.volume = value;
    volumeRef.current = value;
    setVolumeState(value);
    const el = videoRef.current;
    if (el) {
      try {
        el.volume = value;
      } catch {
        /* 忽略 */
      }
    }
    if (nextMuted !== mutedRef.current) applyMuted(nextMuted);
    else if (el) {
      try {
        el.muted = nextMuted;
      } catch {
        /* 忽略 */
      }
    }
  }
  function changeVolume(next: number) {
    if (next <= 0) setVolume(0, true);
    else setVolume(next, false);
  }
  function toggleMute() {
    const next = !mutedRef.current;
    if (!next && volumeRef.current <= 0) setVolume(0.5, false);
    else applyMuted(next);
    flash(next ? '已静音' : '已取消静音');
  }
  function setPlayMode(next: PlayMode) {
    session.mode = next;
    modePlayRef.current = next;
    setPlayModeState(next);
    setOpenMenu(null);
    flash(`播放模式：${MODE_LABEL[next]}`);
  }
  function cyclePlayMode() {
    const idx = MODES.findIndex(item => item.id === modePlayRef.current);
    setPlayMode(MODES[(idx + 1 + MODES.length) % MODES.length].id);
  }

  /* ---------- 图片缩放 / 平移 ---------- */
  function fitBox() {
    const el = stageRef.current;
    const cw = el?.clientWidth || 0;
    const ch = el?.clientHeight || 0;
    const nat = naturalRef.current;
    const rw = nat.w || Number(rowRef.current.width) || 0;
    const rh = nat.h || Number(rowRef.current.height) || 0;
    let fw = cw;
    let fh = ch;
    if (cw > 0 && ch > 0 && rw > 0 && rh > 0) {
      const scale = Math.min(cw / rw, ch / rh);
      fw = rw * scale;
      fh = rh * scale;
    }
    return {cw, ch, fw, fh};
  }
  function zoomBy(factor: number, center = {x: 0, y: 0}) {
    setView(current => {
      const z = clamp(current.z * factor, 1, MAX_ZOOM);
      if (Math.abs(z - current.z) < 1e-4) return current;
      if (z <= 1.0001) return {z: 1, x: 0, y: 0};
      const ratio = z / current.z;
      let x = center.x - (center.x - current.x) * ratio;
      let y = center.y - (center.y - current.y) * ratio;
      const box = fitBox();
      const lx = Math.max(0, (box.fw * z - box.cw) / 2);
      const ly = Math.max(0, (box.fh * z - box.ch) / 2);
      return {z, x: clamp(x, -lx, lx), y: clamp(y, -ly, ly)};
    });
  }
  function zoomStep(dir: -1 | 1) {
    zoomBy(dir > 0 ? 1.25 : 0.8);
  }
  function resetZoom() {
    setView({z: 1, x: 0, y: 0});
  }
  function stageCenter(clientX: number, clientY: number) {
    const el = stageRef.current;
    if (!el) return {x: 0, y: 0};
    const box = el.getBoundingClientRect();
    return {x: clientX - (box.left + box.width / 2), y: clientY - (box.top + box.height / 2)};
  }
  function beginPan(e: ReactPointerEvent<HTMLElement>) {
    if (kindRef.current !== 'image' || e.button !== 0) return;
    if (view.z <= 1.0001 || modeRef.current === 'mini') return;
    const startX = e.clientX;
    const startY = e.clientY;
    const origin = {x: view.x, y: view.y};
    let moved = false;
    startPointerSession(
      ev => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 3) return;
        if (!moved) {
          moved = true;
          setPanning(true);
        }
        const box = fitBox();
        const lx = Math.max(0, (box.fw * view.z - box.cw) / 2);
        const ly = Math.max(0, (box.fh * view.z - box.ch) / 2);
        setView(current => ({...current, x: clamp(origin.x + dx, -lx, lx), y: clamp(origin.y + dy, -ly, ly)}));
      },
      () => {
        setPanning(false);
      },
    );
  }
  function onImageDoubleClick(e: ReactMouseEvent<HTMLElement>) {
    if (kindRef.current !== 'image' || modeRef.current === 'mini') return;
    if (view.z > 1.0001) resetZoom();
    else zoomBy(2, stageCenter(e.clientX, e.clientY));
  }
  function onImgLoad() {
    const img = imgRef.current;
    if (img) naturalRef.current = {w: img.naturalWidth, h: img.naturalHeight};
    setImgState('ready');
  }
  function retryImage() {
    setImgState('loading');
    setImgNonce(n => n + 1);
  }

  /* ---------- 视频元素事件 ---------- */
  function onLoadedMetadata() {
    const el = videoRef.current;
    if (!el || !el.getAttribute('src')) return;
    if (phaseRef.current === 'error') return;
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    const real = el.duration;
    const dur = Number.isFinite(real) && real > 0 ? real : durationOfRow(rowRef.current);
    if (dur > 0) setDuration(dur);
    applyElementPrefs(el);
    updateBuffered(el);
    const targetSeek = pendingSeekRef.current;
    pendingSeekRef.current = 0;
    let seeked = false;
    if (targetSeek > 0.05) {
      if (dur > 0 && targetSeek >= dur - 1.5) {
        try {
          el.currentTime = 0;
        } catch {
          /* 忽略 */
        }
        setTime(0);
      } else {
        try {
          el.currentTime = dur > 0 ? Math.min(targetSeek, Math.max(0, dur - 0.2)) : targetSeek;
          setTime(targetSeek);
          seeked = true;
        } catch {
          /* 忽略 */
        }
      }
    }
    if (resumeNoteRef.current && seeked) flash(`已从 ${fmtTime(targetSeek)} 继续播放`);
    resumeNoteRef.current = false;
    setPhase('ready');
    setBuffering(false);
    if (wantPlayRef.current) safePlay(el);
  }
  function onDurationChange() {
    const el = videoRef.current;
    if (el && Number.isFinite(el.duration) && el.duration > 0) {
      setDuration(el.duration);
      updateBuffered(el);
    }
  }
  function onTimeUpdate() {
    const el = videoRef.current;
    if (!el || !el.getAttribute('src')) return;
    const t = el.currentTime;
    if (!el.paused && !el.seeking && !pausedRef.current && el.readyState >= 2)
      watch.current.sample(keyOf(rowRef.current), t, el.playbackRate);
    else watch.current.break();
    setTime(t);
    updateBuffered(el);
    recordTick();
  }
  function onProgress() {
    const el = videoRef.current;
    if (el && el.getAttribute('src')) updateBuffered(el);
  }
  function onWaiting() {
    signal.current?.waiting();
    watch.current.break();
    const el = videoRef.current;
    if (el && el.getAttribute('src')) updateBuffered(el);
    if (phaseRef.current === 'ready' && !pausedRef.current) setBuffering(true);
  }
  function onPlaying() {
    if (!independent.current && (!videoRef.current?.getAttribute('src') || videoRef.current.paused || videoRef.current.seeking)) return;
    if (detachedRef.current || pausedRef.current) return;
    if (!independent.current) connectSignal().playing(videoRef.current!);
    if (timerRef.current !== undefined) {
      window.clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    setBuffering(false);
    setError(null);
    setPhase('ready');
    setPaused(false);
    lastRecordRef.current = Date.now();
  }
  function onPlay() {
    if (!videoRef.current?.getAttribute('src') || videoRef.current.paused || detachedRef.current) return;
    connectSignal();
    setPaused(false);
  }
  function onVideoError() {
    const el = videoRef.current;
    if (!el || !el.getAttribute('src') || detachedRef.current) return;
    if (phaseRef.current === 'error') return;
    const copy = videoErrorCopy(el.error?.code, kindRef.current === 'audio');
    failLoad(genRef.current, copy.title, copy.text);
  }

  /* ---------- 关闭 ---------- */
  function requestClose() {
    stopNative();
    bridge.current?.dispose();
    bridge.current = null;
    setOpenMenu(null);
    if (isTimeMedia) saveProgress(rowRef.current, timeRef.current, durationRef.current);
    teardownSource(false);
    try {
      close();
    } catch {
      /* 忽略宿主关闭异常 */
    }
  }

  /* ---------- 键盘：可重绑定的映射表 ---------- */
  function handleEscape() {
    if (openMenu) {
      setOpenMenu(null);
      const trigger = menuTriggerRef.current;
      menuTriggerRef.current = null;
      if (trigger && typeof trigger.focus === 'function') trigger.focus({preventScroll: true});
      return;
    }
    if (mode === 'full') {
      changeMode('float');
      return;
    }
    requestClose();
  }
  function seekTo(target: number) {
    if (nativeRef.current) return;
    if (kindRef.current !== 'video' && kindRef.current !== 'audio') return;
    const dur = durationRef.current;
    let value = Math.max(0, target);
    if (dur > 0) value = Math.min(value, Math.max(0, dur - 0.05));
    trace('seek-intent',genRef.current,dur > 0 ? value / dur * 10000 : 0,Number(wantPlayRef.current));
    setTime(value);
    signal.current?.waiting();
    watch.current.break();
    if (independent.current) {
      pendingSeekRef.current = value;
      bridge.current?.send({seek:value});
      return;
    }
    const el = videoRef.current;
    if (el && el.getAttribute('src') && !detachedRef.current && (phaseRef.current === 'ready' || phaseRef.current === 'opening')) {
      try {
        el.currentTime = value;
      } catch {
        pendingSeekRef.current = value;
      }
    } else if (phaseRef.current === 'opening') {
      pendingSeekRef.current = value;
    }
  }
  function seekBy(delta: number) {
    seekTo(timeRef.current + delta);
  }
  function commitScrub(value: number) {
    scrubRef.current = null;
    pointerSeekRef.current = false;
    setScrub(null);
    seekTo(value);
  }

  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = (e: KeyboardEvent) => {
    if (nativeRef.current) {
      if (e.key === 'Escape' && !e.repeat) {
        e.preventDefault();
        returnNative();
      }
      return;
    }
    if (independent.current) return;
    if (e.defaultPrevented || e.isComposing) return;
    const target = e.target as Element | null;
    if (isTextEntry(target)) return;
    const ctrl = e.ctrlKey || e.metaKey;
    if (e.altKey) return;
    const key = e.key;
    if (ctrl) {
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        e.preventDefault();
        step(key === 'ArrowLeft' ? -1 : 1);
      }
      return;
    }
    if (key === ' ' || e.code === 'Space') {
      if (isSpaceOwned(target)) return;
      e.preventDefault();
      if (!e.repeat) togglePlayback();
      return;
    }
    const lower = key.length === 1 ? key.toLowerCase() : key.toLowerCase();
    switch (lower) {
      case 'm':
        if (e.repeat) return;
        e.preventDefault();
        toggleMute();
        break;
      case 'f':
        if (e.repeat) return;
        e.preventDefault();
        changeMode(modeRef.current === 'full' ? 'float' : 'full');
        break;
      case 'c':
        if (e.repeat) return;
        e.preventDefault();
        toggleFavorite();
        break;
      case 'd':
        if (e.repeat) return;
        e.preventDefault();
        downloadCurrent();
        break;
      case 'e':
        if (e.repeat) return;
        e.preventDefault();
        toggleList();
        break;
      case 'r':
        if (e.repeat) return;
        e.preventDefault();
        cyclePlayMode();
        break;
      case '[':
        e.preventDefault();
        stepRate(-1);
        break;
      case ']':
        e.preventDefault();
        stepRate(1);
        break;
      case 'escape':
        e.preventDefault();
        if (!e.repeat) handleEscape();
        break;
      case 'arrowleft':
      case 'arrowright': {
        if (kindRef.current === 'image') {
          e.preventDefault();
          step(lower === 'arrowleft' ? -1 : 1);
          return;
        }
        if (kindRef.current !== 'video' && kindRef.current !== 'audio') return;
        e.preventDefault();
        seekBy((lower === 'arrowleft' ? -1 : 1) * (e.shiftKey ? 30 : 5));
        break;
      }
      case 'arrowup':
      case 'arrowdown': {
        if (kindRef.current === 'image') {
          if (modeRef.current === 'mini') return;
          e.preventDefault();
          zoomStep(lower === 'arrowup' ? 1 : -1);
          return;
        }
        if (kindRef.current !== 'video' && kindRef.current !== 'audio') return;
        e.preventDefault();
        changeVolume(volumeRef.current + (lower === 'arrowup' ? 0.05 : -0.05));
        break;
      }
      case '+':
      case '=':
        if (kindRef.current !== 'image') return;
        e.preventDefault();
        zoomStep(1);
        break;
      case '-':
      case '_':
        if (kindRef.current !== 'image') return;
        e.preventDefault();
        zoomStep(-1);
        break;
      case '0':
        if (kindRef.current !== 'image') return;
        e.preventDefault();
        resetZoom();
        break;
      case 'home':
        if (kindRef.current !== 'video' && kindRef.current !== 'audio') return;
        e.preventDefault();
        seekTo(0);
        break;
      case 'end':
        if (kindRef.current !== 'video' && kindRef.current !== 'audio') return;
        if (durationRef.current > 0) {
          e.preventDefault();
          seekTo(durationRef.current);
        }
        break;
      default:
        break;
    }
  };

  const pauseEventHandlerRef = useRef<() => void>(() => {});
  pauseEventHandlerRef.current = () => {
    if (!independent.current) pausePlayback(true);
  };
  const handoffRef = useRef<() => void>(() => {});
  handoffRef.current = () => {
    if (localIdRef.current !== null || !['video','audio'].includes(kindRef.current)) return;
    pausePlayback(true);
    flash('已保留播放位置，队列执行结束后可继续播放');
  };
  const autoAdvanceRef = useRef<(from: 'ended' | 'slide') => void>(() => {});
  autoAdvanceRef.current = autoAdvance;

  function transfer(next:boolean) {
    const play = !pausedRef.current;
    const el = videoRef.current;
    const at = el?.readyState ? el.currentTime : timeRef.current;
    teardownSource(false);
    independent.current = next;
    setOutside(next);
    if (!next) {
      bridge.current?.dispose();
      bridge.current = null;
      changeMode('float');
    }
    if (!isTimeMedia) return;
    setTime(at);
    setPhase('idle');
    setBuffering(false);
    if (play && (next || !document.hidden)) {
      pendingRef.current = {at, play:true};
      setAttempt(n => n + 1);
    } else setPaused(true);
  }
  remoteEvent.current = e => {
    switch (e.type) {
      case 'ready': return transfer(true);
      case 'closed':
        if (independent.current) return requestClose();
        bridge.current?.dispose();
        bridge.current = null;
        return flash('无法打开独立窗口');
      case 'dock': return transfer(false);
      case 'toggle': return togglePlayback();
      case 'prev': return step(-1);
      case 'next': return step(1);
      case 'seek': return seekTo(e.value);
      case 'rate': return setRate(e.value);
      case 'volume': return changeVolume(e.value);
      case 'mute': return toggleMute();
    }
    if (e.gen !== genRef.current || !independent.current) return;
    if (Number.isFinite(e.duration) && e.duration > 0) setDuration(e.duration);
    switch (e.type) {
      case 'playing':
        if (detachedRef.current || pausedRef.current) return;
        connectSignal().playing(e.buffered);
        return onPlaying();
      case 'buffer':
        if (!detachedRef.current && !pausedRef.current) signal.current?.playing(e.buffered);
        return;
      case 'waiting': return onWaiting();
      case 'seeking': signal.current?.waiting(); return watch.current.break();
      case 'pause': signal.current?.end(); setPaused(true); return watch.current.break();
      case 'error': return failLoad(e.gen, '独立窗口无法播放', '请重试或返回主窗口');
      case 'ended': return handleEnded();
      case 'timeupdate':
        if (!pausedRef.current) {
          watch.current.sample(activeKey, e.time, e.rate, e.at);
          setTime(e.time);
          recordTick();
        }
    }
  };
  useEffect(() => {
    if (!outside) return;
    const image = kind === 'image' ? row.imageUrl || stageRef.current?.querySelector('img')?.src : undefined;
    const note = error?.title || info.note || (kind==='image'&&!image?'暂无图片':localId!==null?(phase==='opening'?'打开本地文件…':''):networkNote);
    bridge.current?.send({title, paused, time, duration, volume, muted, speed, image, note});
  }, [outside, activeKey, title, paused, time, duration, volume, muted, speed, kind, phase, row.imageUrl, error, info.note, imgState, networkNote, localId]);
  useLayoutEffect(() => {
    const dispose = () => {
      stopNative();
      bridge.current?.dispose();
      bridge.current = null;
      teardownSource(true);
    };
    window.addEventListener('player-exit', dispose);
    window.addEventListener('pagehide', dispose);
    return () => {
      window.removeEventListener('player-exit', dispose);
      window.removeEventListener('pagehide', dispose);
      dispose();
    };
  }, []);

  /* ---------- 副作用 ---------- */
  // 全局键监听与媒体暂停事件（托盘 / 悬停通过 window 'media-pause' 暂停）。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => keyHandlerRef.current(e);
    const onPauseEvent = () => pauseEventHandlerRef.current();
    const onHandoff = () => handoffRef.current();
    window.addEventListener('media-handoff', onHandoff);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('media-pause', onPauseEvent);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('media-pause', onPauseEvent);
      window.removeEventListener('media-handoff', onHandoff);
    };
  }, []);

  // 挂载时聚焦播放器窗口（保证快捷键作用域），卸载时归还焦点。
  useEffect(() => {
    restoreFocusRef.current = document.activeElement;
    try {
      winRef.current?.focus({preventScroll: true});
    } catch {
      /* 忽略 */
    }
    return () => {
      const previous = restoreFocusRef.current as HTMLElement | null;
      try {
        previous?.focus?.({preventScroll: true});
      } catch {
        /* 忽略 */
      }
    };
  }, []);

  // 卸载兜底：保存进度并释放流。
  useEffect(
    () => () => {
      if (kindRef.current === 'video' || kindRef.current === 'audio') saveProgress(rowRef.current, timeRef.current, durationRef.current);
      teardownSource(false);
      if (feedbackTimerRef.current !== undefined) window.clearTimeout(feedbackTimerRef.current);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // 视口变化：重新适配窗口与迷你条。
  useEffect(() => {
    const onResize = () => {
      const next = {w: window.innerWidth, h: window.innerHeight};
      setVp(next);
      setRectState(current => fitRect(current, next, listOpen));
      setMiniState(current => clampMini(current, next));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [listOpen]);

  // 列表开关变化时把窗口约束回视口内，并记住偏好。
  useEffect(() => {
    session.list = listOpen;
    setRectState(current => fitRect(current, vp, listOpen));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listOpen]);

  // 会话记忆：任何来源（拖动、缩放、视口变化、全屏还原）产生的几何都写回模块级 session，
  // 这样关闭后重新打开（新实例）能沿用最后一次实际位置与尺寸。
  useEffect(() => {
    session.rect = rect;
  }, [rect]);
  useEffect(() => {
    session.mini = mini;
  }, [mini]);

  // 外部替换 rows 且当前 key 已不存在时，接受回退项作为新的当前 key。
  useEffect(() => {
    if (!keyFound && list.length) setCurrentKey(activeKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyFound, activeKey, list.length]);

  // 列表续页：接近末尾时通过 window 事件请求宿主追加下一页（无监听者时无副作用）。
  useEffect(() => {
    if (index < 0 || list.length === 0) return;
    if (index < list.length - 3) return;
    if (askedMoreRef.current === list.length) return;
    askedMoreRef.current = list.length;
    try {
      window.dispatchEvent(new CustomEvent('media-need-more', {detail: {row: list[index] as Row, count: list.length}}));
    } catch {
      /* 忽略 */
    }
  }, [index, list, list.length]);

  // WebView2 can update TimeRanges hundreds of ms before its next progress
  // event. Reconcile before paint, committing only when endpoints change.
  useLayoutEffect(() => {
    const el = videoRef.current;
    if (!el || !isTimeMedia || independent.current || phase === 'error') return;
    let frame = 0;
    const sample = () => {
      if (el.getAttribute('src') && el.networkState === 2 && el.duration > 0) {
        const next = bufferedSpans(el, el.duration);
        if (!sameSpans(spans, next)) {
          flushSync(() => setSpans(next));
          return;
        }
      }
      frame = requestAnimationFrame(sample);
    };
    frame = requestAnimationFrame(sample);
    return () => cancelAnimationFrame(frame);
  }, [activeKey, isTimeMedia, phase, spans]);

  // 当前项 / 版本 / 重试 / 代理变化：加载视频或音频源。
  useLayoutEffect(() => {
    const target = rowRef.current;
    const k = kindRef.current;
    if (!target || (k !== 'video' && k !== 'audio') || (k === 'audio' && localIdRef.current === null)) {
      pendingSignal.current?.end();
      return;
    }
    // 暂停且已拆源时不提前联网；恢复播放（attempt 变化）或换源时再加载。
    if (pausedRef.current && detachedRef.current) {
      pendingSignal.current?.end();
      pendingRef.current = null;
      return;
    }
    connectSignal();
    const gen = ++genRef.current;
    const job = pendingRef.current;
    pendingRef.current = null;
    let startAt = job ? (job.at === null ? resumeFor(target) : job.at) : resumeFor(target);
    if (!Number.isFinite(startAt) || startAt < 0) startAt = 0;
    const wantPlay = job ? job.play : true;
    pendingSeekRef.current = startAt;
    wantPlayRef.current = wantPlay;
    resumeNoteRef.current = !job || job.at === null ? startAt > 0.05 : false;
    setPaused(!wantPlay);
    setTime(startAt);
    const guess = durationOfRow(target);
    if (guess > 0) setDuration(guess);
    setPhase('opening');
    setError(null);
    setBuffering(false);
    setSpans([]);
    setScrub(null);
    scrubRef.current = null;
    lastRecordRef.current = 0;
    detachedRef.current = false;
    // Opening can span several slow ranges. A completed range (including a
    // verified cache hit) is progress, but never extend a retired attempt.
    const deadline = performance.now() + 3 * OPEN_TIMEOUT_MS;
    const armOpening = () => {
      if (gen !== genRef.current) return;
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        if (gen !== genRef.current) return;
        timerRef.current = undefined;
        failLoad(gen, '读取超时', '打开媒体耗时过长。请检查网络或代理后重试，也可以先下载再观看。');
      }, Math.max(0, Math.min(OPEN_TIMEOUT_MS, deadline - performance.now())));
    };
    armOpening();
    const el = videoRef.current;
    const attemptToken=attemptId();trace('player-open',attemptToken);
    const unwatch=el?monitor(el,attemptToken):undefined;
    setNetworkRate('');setResolved(false);setConnecting(false);
    const meter=streamMeter(attemptToken,value=>{if(gen===genRef.current)setNetworkRate(value)});
    const attach = (url: string) => {
      if (gen !== genRef.current || !el) return;
      if (independent.current) {
        bridge.current?.send({src:url, start:pendingSeekRef.current, gen, volume:volumeRef.current, muted:mutedRef.current, speed:rateRef.current});
        return;
      }
      try {
        applyElementPrefs(el);
        el.src = url;
        el.load();
      } catch {
        failLoad(gen, '无法播放媒体', '播放器无法加载当前媒体源，请重试。');
      }
    };
    if (el && catalogSource) {
      void openLocal(media.scope,target,catalogSource).then(id=>{
        if(gen!==genRef.current){releasePlayback(id);return;}
        streamIdRef.current=id;
        attach(desktop.videoUrl(id));
      }).catch(reason=>failLoad(gen,'无法播放本地媒体',errorText(reason)));
    } else if (remoteBlocked(target)) {
      failLoad(gen, '当前来源不可用', '请检查本地文件或重新核验群组访问权限。');
    } else if (el && localIdRef.current !== null) {
      try {
        attach(desktop.videoUrl(localIdRef.current));
      } catch {
        failLoad(gen, '无法播放本地媒体', '本地文件地址生成失败，请重试。');
      }
    } else if (!desktop.available()) {
      failLoad(gen, '无法在线播放', '在线播放仅在桌面应用中可用，请下载后观看。');
    } else {
      const chosen = variantRef.current;
      const streamRow = chosen && chosen.media_id ? ({...target, media_id: chosen.media_id} as Row) : (target as Row);
      try {
        serialized(() => {
          if (gen !== genRef.current) throw new Error('播放请求已取消');
          setConnecting(true);trace('resolve',attemptToken);
          return desktop.stream(proxy, streamRow, undefined, sample => {
            if (timerRef.current !== undefined) armOpening();
            meter.part(sample);
          });
        }).then(
          key => {
            if (gen !== genRef.current) {
              releaseStream(key);
              return;
            }
            if (timerRef.current !== undefined) armOpening();
            streamIdRef.current = key;
            setResolved(true);trace('resolved',attemptToken);
            attach(desktop.videoUrl(key));
          },
          reason => {
            if (gen === genRef.current) failLoad(gen, '无法打开视频', errorText(reason));
          },
        );
      } catch (reason) {
        failLoad(gen, '无法打开视频', errorText(reason));
      }
    }
    return () => {
      stopNative();
      genRef.current++;
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
      unwatch?.();meter.close();trace('player-close',attemptToken);
      const node = el;
      if (node && node.getAttribute('src')) {
        try {
          const t = node.currentTime;
          if (Number.isFinite(t) && t > 0) saveProgress(target, t, durationRef.current);
        } catch {
          /* 忽略 */
        }
      }
      detachVideoElement(el);
      const id = streamIdRef.current;
      streamIdRef.current = null;
      releaseStream(id);
      detachedRef.current = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey, variantId, attempt, proxy, kind]);

  // 图片：切换项时重置缩放、加载状态。
  useEffect(() => {
    if (kind !== 'image') return;
    naturalRef.current = {w: 0, h: 0};
    setView({z: 1, x: 0, y: 0});
    setImgNonce(0);
    setImgState(row.imageUrl ? 'loading' : 'ready');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKey, kind, row.imageUrl]);

  // 图片滚轮缩放（非被动监听以便阻止页面滚动）。
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (kindRef.current !== 'image' || modeRef.current === 'mini') return;
      e.preventDefault();
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      const factor = Math.exp(-delta * 0.0016);
      zoomBy(factor, stageCenter(e.clientX, e.clientY));
    };
    el.addEventListener('wheel', onWheel, {passive: false});
    return () => el.removeEventListener('wheel', onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 图片幻灯片：按播放模式自动前进。
  useEffect(() => {
    if (kind !== 'image' || paused) return;
    const id = window.setTimeout(() => autoAdvanceRef.current('slide'), SLIDESHOW_MS);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, paused, activeKey, playMode, list.length, slideTick]);

  // 全屏：播放中 2.8 秒无操作后隐藏标题栏与控制栏（暂停 / 菜单打开时常显）。
  useEffect(() => {
    if (mode !== 'full' || paused || openMenu) {
      setIdle(false);
      return;
    }
    let timer: number | undefined;
    const wake = () => {
      setIdle(false);
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => setIdle(true), 2800);
    };
    wake();
    window.addEventListener('pointermove', wake);
    window.addEventListener('pointerdown', wake);
    window.addEventListener('keydown', wake);
    window.addEventListener('focusin', wake);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener('pointermove', wake);
      window.removeEventListener('pointerdown', wake);
      window.removeEventListener('keydown', wake);
      window.removeEventListener('focusin', wake);
    };
  }, [mode, paused, openMenu]);

  // 弹出菜单：聚焦菜单并从外部按下时收起。
  useEffect(() => {
    if (!openMenu) return;
    const menu = menuRef.current;
    try {
      menu?.focus({preventScroll: true});
    } catch {
      /* 忽略 */
    }
    const onDown = (e: PointerEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target && target.closest('.fp-menu-wrap')) return;
      setOpenMenu(null);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [openMenu]);

  // 列表：当前项变化时滚动到可见位置。
  useEffect(() => {
    if (!listOpen || mode === 'mini') return;
    const box = itemsRef.current;
    const item = activeItemRef.current;
    if (!box || !item) return;
    const br = box.getBoundingClientRect();
    const er = item.getBoundingClientRect();
    if (er.top < br.top) box.scrollTop -= br.top - er.top + 8;
    else if (er.bottom > br.bottom) box.scrollTop += er.bottom - br.bottom + 8;
  }, [activeKey, listOpen, mode, list.length]);

  /* ---------- 渲染派生值 ---------- */
  const size = miniSize(vp);
  // 窄窗口（与视口宽度无关）：菜单改为贴窗口左右边缘，避免跟随按钮对齐时被窗口裁掉。
  const narrow = mode !== 'mini' && (mode === 'full' ? vp.w : rect.w) < 560;
  const placement = placeList(rect, vp, listOpen && mode !== 'mini');
  const winStyle: CSSProperties =
    mode === 'full' ? {} : mode === 'mini' ? {left: mini.x, top: mini.y, width: size.w, height: size.h} : {left: rect.x, top: rect.y, width: rect.w, height: rect.h};
  const listStyle: CSSProperties | undefined =
    mode === 'full' ? undefined : {left: placement.x, top: placement.y, width: placement.w, height: placement.h, display: placement.mode === 'hidden' ? 'none' : undefined};

  const displayTime = scrub !== null ? scrub : time;
  const playedPct = duration > 0 ? clamp((displayTime / duration) * 100, 0, 100) : 0;
  const loadedSpans = duration > 0 ? spans.map(span => ({
    key: `${span.start}:${span.end}`,
    start: span.start,
    end: span.end,
    left: clamp((span.start / duration) * 100, 0, 100),
    width: clamp(((span.end - span.start) / duration) * 100, 0, 100),
  })) : [];
  const showPoster = kind === 'video' && phase !== 'ready';
  const showBigPlay = isTimeMedia && paused && !error && phase !== 'opening' && phase !== 'error';
  const nativeId = streamIdRef.current ?? localIdRef.current;
  const nativeReady =
    desktop.available() && kind === 'video' && phase === 'ready' && !outside && !native && typeof nativeId === 'number' && Number.isInteger(nativeId) && nativeId > 0;
  const isFav = favHint && favHint.key === activeKey ? favHint.value : readFavorite(row);
  const wrapMode = playMode === 'loop' || playMode === 'shuffle';
  const canPrev = list.length > 1 && (wrapMode || (index >= 0 && index > 0));
  const canNext = list.length > 1 && (wrapMode || index + 1 < list.length);
  const ext = extOf(row);
  const resText = (() => {
    const w = Number(row.width);
    const h = Number(row.height);
    if (w > 0 && h > 0) return `${Math.round(w)}×${Math.round(h)}`;
    if (kind === 'video' && variant && variant.width > 0 && variant.height > 0) return `${Math.round(variant.width)}×${Math.round(variant.height)}`;
    return '';
  })();
  const metaParts = [
    KIND_LABEL[kind],
    `${index >= 0 ? index + 1 : 1}/${total}`,
    resText,
    ext ? ext.toUpperCase() : '',
    typeof row.size === 'number' && row.size > 0 ? formatBytes(row.size) : '',
  ].filter(Boolean);
  const stepHint = kind === 'image' ? '← / →' : 'Ctrl+← / Ctrl+→';
  const seekValue = duration > 0 ? clamp(displayTime, 0, duration) : 0;
  const modeMenuLabel = MODE_LABEL[playMode];
  const miniProgress = isTimeMedia ? playedPct : ((index >= 0 ? index + 1 : 1) / total) * 100;

  /* ---------- 渲染 ---------- */
  const transportTitle = (() => {
    if (kind === 'image') return paused ? '播放幻灯片（Space）' : '暂停幻灯片（Space）';
    return paused ? '播放（Space）' : '暂停（Space）';
  })();

  return createPortal(
    <div
      className="fp-root"
      hidden={outside}
      data-mode={mode}
      data-idle={idle ? 'true' : undefined}
      data-dragging={dragging ? 'true' : undefined}
      data-list={listOpen ? 'open' : 'closed'}
      data-kind={kind}
      data-native={native ? 'true' : undefined}
      data-paused={paused ? 'true' : undefined}
      data-narrow={narrow ? 'true' : undefined}
    >
      <section
        className="fp-window"
        ref={winRef}
        tabIndex={-1}
        style={winStyle}
        role="dialog"
        aria-modal="false"
        aria-label={`播放器 · ${title}`}
        data-snap-x={snap.x || undefined}
        data-snap-y={snap.y || undefined}
      >
        <header className="fp-head" onPointerDown={onHeadPointerDown} onClick={onHeadClick} onDoubleClick={onHeadDoubleClick}>
          <div className="fp-titles">
            <h2 className="fp-title" title={title}>
              {title}
            </h2>
            <p className="fp-meta">{metaParts.join(' · ')}</p>
          </div>
          <div className="fp-actions">
            {kind === 'video' && variantCount > 1 ? (
              <div className="fp-menu-wrap fp-hide-mini">
                <button
                  type="button"
                  className="fp-chip"
                  aria-haspopup="menu"
                  aria-expanded={openMenu === 'quality'}
                  aria-label={`播放版本：${manual ? '手选' : '自动'} ${qualityLabel(variant)}`}
                  title="选择播放版本（手选仅本次运行有效）"
                  onClick={() => {
                    menuTriggerRef.current = openMenu === 'quality' ? null : (document.activeElement as HTMLElement | null);
                    setOpenMenu(openMenu === 'quality' ? null : 'quality');
                  }}
                >
                  <span className="fp-chip-kind">{manual ? '手选' : '自动'}</span>
                  <span className="fp-chip-value">{qualityLabel(variant)}</span>
                  <Icon name="chevron" size={13} />
                </button>
                {openMenu === 'quality' ? (
                  <div className="fp-menu fp-menu-quality" role="menu" aria-label="播放版本" tabIndex={-1} ref={menuRef}>
                    <p className="fp-menu-title">播放版本</p>
                    <button type="button" role="menuitemradio" aria-checked={!manual} className="fp-menu-item" onClick={() => chooseVariant(undefined)}>
                      <span className="fp-menu-main">
                        <b>自动选源</b>
                        <small>按设置与可用版本自动挑选{!manual && variant ? ` · 当前 ${qualityLabel(variant)}` : ''}</small>
                      </span>
                      <span className="fp-menu-check">{!manual ? <Icon name="check" size={15} /> : null}</span>
                    </button>
                    {(row.variants ?? []).map((item, i) => {
                      const checked = manual && variant?.media_id === item.media_id;
                      return (
                        <button
                          key={`${item.media_id}:${i}`}
                          type="button"
                          role="menuitemradio"
                          aria-checked={checked}
                          className="fp-menu-item"
                          onClick={() => chooseVariant(item)}
                        >
                          <span className="fp-menu-main">
                            <b>
                              {qualityLabel(item)}
                              {i === 0 ? <em className="fp-tag">主源</em> : null}
                            </b>
                            <small>{variantDetail(item)}</small>
                          </span>
                          <span className="fp-menu-check">{checked ? <Icon name="check" size={15} /> : null}</span>
                        </button>
                      );
                    })}
                    <p className="fp-menu-note">手选跨视频保留到本次运行结束；“下载”在手动选源时锁定该版本。</p>
                  </div>
                ) : null}
              </div>
            ) : null}
            <button
              className="fp-btn fp-hide-mini"
              type="button"
              data-act="fav"
              aria-pressed={isFav}
              aria-label={isFav ? '取消收藏' : '收藏'}
              title={`${isFav ? '取消收藏' : '收藏'}（C）`}
              data-on={isFav ? 'true' : undefined}
              onClick={toggleFavorite}
            >
              <Icon name={isFav ? 'star-on' : 'star'} />
            </button>
            <button
              className="fp-btn fp-hide-mini"
              type="button"
              disabled={downloadBusy}
              aria-label="下载当前项"
              title="下载当前项（D）"
              onClick={downloadCurrent}
            >
              {downloadBusy ? <span className="fp-spinner fp-spinner-sm" aria-hidden="true" /> : <Icon name="download" />}
            </button>
            <button
              className="fp-btn fp-hide-mini"
              type="button"
              aria-pressed={listOpen}
              aria-label={listOpen ? '收起列表' : '展开列表'}
              title={`${listOpen ? '收起列表' : '展开列表'}（E）`}
              onClick={() => toggleList()}
            >
              <Icon name="list" />
            </button>
            {desktop.available() && navigator.userAgent.includes('Windows') && kind === 'video' ? (
              <button
                className="fp-btn fp-btn-text fp-btn-native fp-hide-mini"
                type="button"
                data-act="native"
                disabled={!nativeReady}
                aria-label="原生播放（mpv 独立窗口）"
                title={nativeReady ? '原生播放（mpv 独立窗口）' : '视频就绪后可原生播放（mpv 独立窗口）'}
                onClick={() => {
                  void startNative();
                }}
              >
                <Icon name="video" size={15} />
                <span className="fp-btn-label">原生播放</span>
              </button>
            ) : null}
            {desktop.available() && <button className="fp-btn fp-hide-mini" type="button" title="独立窗口" aria-label="独立窗口" onClick={() => {
              if (!bridge.current) bridge.current = nativePlayer(event => remoteEvent.current(event));
            }}><Icon name="expand"/></button>}
            <button
              className="fp-btn fp-mini-play"
              type="button"
              aria-label={transportTitle.replace(/（.*）/, '')}
              title={transportTitle}
              onClick={togglePlayback}
            >
              <Icon name={paused ? 'play' : 'pause'} />
            </button>
            <button className="fp-btn" type="button" aria-label={mode === 'mini' ? '还原为浮动窗口' : '迷你播放器'} title={mode === 'mini' ? '还原为浮动窗口' : '迷你播放器'} onClick={() => changeMode(mode === 'mini' ? 'float' : 'mini')}>
              <Icon name={mode === 'mini' ? 'expand' : 'mini'} />
            </button>
            <button
              className="fp-btn fp-hide-mini"
              type="button"
              aria-label={mode === 'full' ? '退出全屏' : '全屏'}
              title={`${mode === 'full' ? '退出全屏' : '全屏'}（F）`}
              onClick={() => changeMode(mode === 'full' ? 'float' : 'full')}
            >
              <Icon name={mode === 'full' ? 'compress' : 'full'} />
            </button>
            <button className="fp-btn fp-btn-close" type="button" aria-label="关闭播放器" title="关闭播放器（Esc）" onClick={requestClose}>
              <Icon name="close" />
            </button>
          </div>
        </header>

        <div
          className="fp-stage"
          ref={stageRef}
          onClick={e => {
            const target = e.target as Element | null;
            if (target && target.closest('button, input, a, .fp-error, .fp-notice, .fp-controls, .fp-head, .fp-menu-wrap, .fp-loading')) return;
            if (kindRef.current === 'video' || kindRef.current === 'audio') togglePlayback();
          }}
        >
          <div className="fp-backdrop" aria-hidden="true" />

          <video
            key={JSON.stringify([activeKey, proxy, sourceRev])}
            ref={videoRef}
            crossOrigin="anonymous"
            onSeeking={onWaiting}
            onPause={event => {
              watch.current.break();
              const el = event.currentTarget;
              if (el === videoRef.current && el.paused && el.hasAttribute('src') && !detachedRef.current) {
                signal.current?.end();
                setPaused(true);
              }
            }}
            className="fp-video"
            data-visible={kind === 'video' ? 'true' : 'false'}
            playsInline
            preload="auto"
            tabIndex={-1}
            aria-hidden={kind === 'video' ? undefined : true}
            onLoadedMetadata={onLoadedMetadata}
            onDurationChange={onDurationChange}
            onTimeUpdate={onTimeUpdate}
            onProgress={onProgress}
            onLoadedData={onProgress}
            onSeeked={onProgress}
            onWaiting={onWaiting}
            onPlaying={() => {
              onProgress();
              onPlaying();
            }}
            onPlay={onPlay}
            onEnded={event => {
              if (event.currentTarget === videoRef.current && event.currentTarget.ended && !detachedRef.current) handleEnded();
            }}
            onError={onVideoError}
          />

          {showPoster ? (
            <div className="fp-poster" aria-hidden="true">
              <Cover row={row as Row} />
            </div>
          ) : null}

          {kind === 'audio' ? (
            <div className="fp-audio" aria-hidden="true">
              <span className="fp-audio-icon">
                <Icon name="audio" size={34} />
              </span>
              <b>{title}</b>
              <small>{[resText, ext ? ext.toUpperCase() : '', typeof row.size === 'number' && row.size > 0 ? formatBytes(row.size) : ''].filter(Boolean).join(' · ') || '本地音频'}</small>
            </div>
          ) : null}

          {kind === 'image' ? (
            <div
              className="fp-image-area"
              data-zoomed={view.z > 1.0001 ? 'true' : undefined}
              data-panning={panning ? 'true' : undefined}
              onPointerDown={beginPan}
              onDoubleClick={onImageDoubleClick}
            >
              <div
                className="fp-image-frame"
                style={{transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.z})`, transition: panning ? 'none' : undefined}}
              >
                {row.imageUrl ? (
                  <img
                    key={`${activeKey}:${imgNonce}`}
                    ref={imgRef}
                    className="fp-image"
                    src={row.imageUrl}
                    alt={title}
                    draggable={false}
                    onLoad={onImgLoad}
                    onError={() => setImgState('error')}
                  />
                ) : (
                  <Cover row={row as Row} />
                )}
              </div>
            </div>
          ) : null}

          {kind === 'other' ? (
            <div className="fp-notice" role="status">
              <span className="fp-notice-icon">
                <Icon name={ext && (IMAGE_EXT.has(ext) || VIDEO_EXT.has(ext) || AUDIO_EXT.has(ext)) ? kindIcon(kind) : 'file'} size={24} />
              </span>
              <b>暂不支持在播放器内预览</b>
              <p>{info.note || '此项目暂不支持在播放器内预览，可下载后查看。'}</p>
              <div className="fp-notice-actions">
                <button className="fp-cta" type="button" disabled={downloadBusy} onClick={downloadCurrent}>
                  <Icon name="download" size={15} />
                  下载（D）
                </button>
                {canNext ? (
                  <button className="fp-cta fp-cta-ghost" type="button" onClick={() => step(1)}>
                    下一项
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {error && isTimeMedia ? (
            <div className="fp-error" role="alert">
              <span className="fp-error-icon">
                <Icon name="alert" size={22} />
              </span>
              <b>{error.title}</b>
              <p>{error.text}</p>
              <div className="fp-error-actions">
                <button className="fp-cta" type="button" onClick={retryLoad}>
                  <Icon name="refresh" size={15} />
                  重试
                </button>
                <button className="fp-cta fp-cta-ghost" type="button" disabled={downloadBusy} onClick={downloadCurrent}>
                  <Icon name="download" size={15} />
                  下载此文件
                </button>
                {canNext ? (
                  <button className="fp-cta fp-cta-ghost" type="button" onClick={() => step(1)}>
                    下一项
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {kind === 'image' && row.imageUrl && imgState === 'error' ? (
            <div className="fp-error" role="alert">
              <span className="fp-error-icon">
                <Icon name="alert" size={22} />
              </span>
              <b>图片加载失败</b>
              <p>无法读取这张图片，可能网络暂时不可用或来源已失效。</p>
              <div className="fp-error-actions">
                <button className="fp-cta" type="button" onClick={retryImage}>
                  <Icon name="refresh" size={15} />
                  重试
                </button>
                <button className="fp-cta fp-cta-ghost" type="button" disabled={downloadBusy} onClick={downloadCurrent}>
                  <Icon name="download" size={15} />
                  下载此图片
                </button>
                {canNext ? (
                  <button className="fp-cta fp-cta-ghost" type="button" onClick={() => step(1)}>
                    下一项
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}

          {isTimeMedia && phase==='ready' && !paused && !buffering && networkRate && <span className="media-preview-state">↓ {networkRate}</span>}
          {isTimeMedia && !error && phase === 'opening' ? (
            <div className="fp-loading" role="status" aria-live="polite">
              <span className="fp-spinner" aria-hidden="true" />
              <span>{localId !== null ? '正在打开本地文件…' : networkNote}</span>
            </div>
          ) : null}

          {isTimeMedia && !error && phase === 'ready' && buffering && !paused ? (
            <div className="fp-buffering" role="status" aria-live="polite">
              <span className="fp-spinner fp-spinner-sm" aria-hidden="true" />
              {networkNote}
            </div>
          ) : null}

          {kind === 'image' && row.imageUrl && imgState === 'loading' ? (
            <div className="fp-loading" role="status" aria-live="polite">
              <span className="fp-spinner" aria-hidden="true" />
              <span>正在加载图片…</span>
            </div>
          ) : null}

          {showBigPlay ? (
            <button className="fp-bigplay" type="button" aria-label="播放" title={transportTitle} onClick={togglePlayback}>
              <Icon name="play" size={30} />
            </button>
          ) : null}
        </div>

        {native ? (
          <div className="fp-native" role="status" aria-live="polite">
            <span className="fp-native-icon" aria-hidden="true">
              <Icon name="video" size={24} />
            </span>
            <b>原生播放中</b>
            <p>{nativeReturning ? '正在结束 mpv 独立窗口…' : '正在 mpv 独立窗口中播放，原播放器已暂停并保留进度。'}</p>
            <div className="fp-native-actions">
              <button className="fp-cta" type="button" disabled={nativeReturning} onClick={returnNative}>
                {nativeReturning ? <span className="fp-spinner fp-spinner-sm" aria-hidden="true" /> : <Icon name="expand" size={15} />}
                返回播放器
              </button>
            </div>
          </div>
        ) : null}

        <p className="fp-toast" role="status" aria-live="polite">
          {feedback}
        </p>

        <div className="fp-controls">
          {isTimeMedia ? (
            <div className="fp-seek-row">
              <span className="fp-time">{scrub !== null ? fmtTime(scrub) : fmtTime(displayTime)}</span>
              <div className="fp-seek-wrap">
                <div className="fp-seek-track" aria-hidden="true">
                  {loadedSpans.map(span => (
                    <span
                      key={span.key}
                      className="fp-seek-loaded"
                      data-start={span.start}
                      data-end={span.end}
                      style={{left: `${span.left}%`, width: `${span.width}%`}}
                    />
                  ))}
                  <span className="fp-seek-played" style={{width: `${playedPct}%`}} />
                </div>
                <input
                  className="fp-seek"
                  type="range"
                  min={0}
                  max={Math.max(0.1, duration)}
                  step={0.1}
                  value={seekValue}
                  disabled={duration <= 0 || phase === 'error'}
                  aria-label="播放进度"
                  aria-valuetext={`${fmtTime(displayTime)} / ${duration > 0 ? fmtTime(duration) : '时长未知'}`}
                  onPointerDown={() => {
                    pointerSeekRef.current = true;
                  }}
                  onChange={e => {
                    const value = Number(e.currentTarget.value);
                    if (pointerSeekRef.current) {
                      scrubRef.current = value;
                      setScrub(value);
                    } else {
                      seekTo(value);
                    }
                  }}
                  onPointerUp={() => {
                    const value = scrubRef.current;
                    if (value !== null) commitScrub(value);
                    pointerSeekRef.current = false;
                  }}
                  onPointerCancel={() => {
                    scrubRef.current = null;
                    pointerSeekRef.current = false;
                    setScrub(null);
                  }}
                  onBlur={() => {
                    const value = scrubRef.current;
                    if (value !== null) commitScrub(value);
                  }}
                />
              </div>
              <span className="fp-time">{duration > 0 ? fmtTime(duration) : '0:00'}</span>
            </div>
          ) : kind === 'image' ? (
            <div className="fp-seek-row fp-slide-row" aria-hidden="true">
              <span className="fp-time fp-slide-label">{paused ? '幻灯片已暂停' : '幻灯片播放中'}</span>
              <span className="fp-slide-track">
                <i key={`${activeKey}:${slideTick}:${paused ? 'r' : 'p'}`} className="fp-slide-fill" data-run={paused ? 'false' : 'true'} />
              </span>
              <span className="fp-time">
                {index >= 0 ? index + 1 : 1} / {total}
              </span>
            </div>
          ) : (
            <div className="fp-seek-row fp-slide-row" aria-hidden="true">
              <span className="fp-time fp-slide-label">不可预览</span>
              <span className="fp-slide-track" />
              <span className="fp-time">
                {index >= 0 ? index + 1 : 1} / {total}
              </span>
            </div>
          )}

          <div className="fp-buttons">
            <div className="fp-group fp-transport">
              <button
                className="fp-btn fp-btn-primary"
                type="button"
                disabled={kind === 'other'}
                aria-label={transportTitle.replace(/（.*）/, '')}
                aria-pressed={paused}
                title={transportTitle}
                onClick={togglePlayback}
              >
                <Icon name={paused ? 'play' : 'pause'} />
              </button>
              <button
                className="fp-btn"
                type="button"
                disabled={!canPrev}
                aria-label="上一项"
                title={canPrev ? `上一项（${stepHint}）` : '已在列表开头'}
                onClick={() => step(-1)}
              >
                <Icon name="prev" />
              </button>
              <button
                className="fp-btn"
                type="button"
                disabled={!canNext}
                aria-label="下一项"
                title={canNext ? `下一项（${stepHint}）` : '已在列表末尾'}
                onClick={() => step(1)}
              >
                <Icon name="next" />
              </button>
            </div>

            {isTimeMedia ? (
              <div className="fp-group fp-volume">
                <button
                  className="fp-btn"
                  type="button"
                  aria-label={muted || volume <= 0 ? '取消静音' : '静音'}
                  aria-pressed={muted || volume <= 0}
                  title={`${muted || volume <= 0 ? '取消静音' : '静音'}（M）`}
                  onClick={toggleMute}
                >
                  <Icon name={muted || volume <= 0 ? 'mute' : volume < 0.5 ? 'vol-low' : 'vol'} />
                </button>
                <input
                  className="fp-vol"
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  aria-label="音量"
                  aria-valuetext={`${Math.round((muted ? 0 : volume) * 100)}%`}
                  style={{'--fp-played': `${Math.round((muted ? 0 : volume) * 100)}%`} as CSSProperties}
                  onChange={e => changeVolume(Number(e.currentTarget.value))}
                />
              </div>
            ) : null}

            {kind === 'image' ? (
              <div className="fp-group fp-zoom">
                <button className="fp-btn" type="button" aria-label="缩小" title="缩小（-）" disabled={view.z <= 1.0001} onClick={() => zoomStep(-1)}>
                  <Icon name="zoom-out" />
                </button>
                <span className="fp-zoom-val" aria-label={`缩放 ${Math.round(view.z * 100)}%`}>
                  {Math.round(view.z * 100)}%
                </span>
                <button className="fp-btn" type="button" aria-label="放大" title="放大（+）" disabled={view.z >= MAX_ZOOM - 0.0001} onClick={() => zoomStep(1)}>
                  <Icon name="zoom-in" />
                </button>
                <button className="fp-btn" type="button" aria-label="适应窗口" title="适应窗口（0）" disabled={view.z <= 1.0001} onClick={resetZoom}>
                  <Icon name="fit" />
                </button>
              </div>
            ) : null}

            <div className="fp-spacer" />

            {isTimeMedia ? (
              <div className="fp-menu-wrap">
                <button
                  className="fp-btn fp-btn-text fp-speed-btn"
                  type="button"
                  aria-haspopup="menu"
                  aria-expanded={openMenu === 'speed'}
                  aria-label={`播放速度 ${speed} 倍`}
                  title="播放速度（[ 减速 · ] 加速）"
                  onClick={() => {
                    menuTriggerRef.current = openMenu === 'speed' ? null : (document.activeElement as HTMLElement | null);
                    setOpenMenu(openMenu === 'speed' ? null : 'speed');
                  }}
                >
                  {speed}×
                </button>
                {openMenu === 'speed' ? (
                  <div className="fp-menu fp-menu-speed" role="menu" aria-label="播放速度" tabIndex={-1} ref={menuRef}>
                    <p className="fp-menu-title">播放速度</p>
                    {SPEEDS.map(item => {
                      const checked = Math.abs(speed - item) < 0.001;
                      return (
                        <button
                          key={item}
                          type="button"
                          role="menuitemradio"
                          aria-checked={checked}
                          className="fp-menu-item fp-menu-item-row"
                          onClick={() => {
                            setRate(item);
                            setOpenMenu(null);
                            flash(`倍速 ${item}×`);
                          }}
                        >
                          <span className="fp-menu-main">
                            <b>{item}×</b>
                          </span>
                          <span className="fp-menu-check">{checked ? <Icon name="check" size={15} /> : null}</span>
                        </button>
                      );
                    })}
                    <p className="fp-menu-note">快捷键 [ 减速 · ] 加速</p>
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="fp-menu-wrap">
              <button
                className="fp-btn fp-btn-text fp-mode-btn"
                type="button"
                aria-haspopup="menu"
                aria-expanded={openMenu === 'mode'}
                aria-label={`播放模式：${modeMenuLabel}`}
                title={`播放模式：${modeMenuLabel}（R 切换）`}
                onClick={() => {
                  menuTriggerRef.current = openMenu === 'mode' ? null : (document.activeElement as HTMLElement | null);
                  setOpenMenu(openMenu === 'mode' ? null : 'mode');
                }}
              >
                <Icon name={`mode-${playMode}`} size={16} />
                <span className="fp-btn-label">{modeMenuLabel}</span>
              </button>
              {openMenu === 'mode' ? (
                <div className="fp-menu fp-menu-mode" role="menu" aria-label="播放模式" tabIndex={-1} ref={menuRef}>
                  <p className="fp-menu-title">播放模式</p>
                  {MODES.map(item => {
                    const checked = playMode === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={checked}
                        className="fp-menu-item"
                        onClick={() => setPlayMode(item.id)}
                      >
                        <span className="fp-menu-icon">
                          <Icon name={`mode-${item.id}`} size={16} />
                        </span>
                        <span className="fp-menu-main">
                          <b>{item.label}</b>
                          <small>{item.hint}</small>
                        </span>
                        <span className="fp-menu-check">{checked ? <Icon name="check" size={15} /> : null}</span>
                      </button>
                    );
                  })}
                  <p className="fp-menu-note">快捷键 R 依次切换</p>
                </div>
              ) : null}
            </div>
          </div>
        </div>

        <span className="fp-mini-bar" style={{'--fp-progress': `${miniProgress}%`} as CSSProperties} aria-hidden="true">
          {isTimeMedia && loadedSpans.map(span => (
            <span key={span.key} className="fp-mini-loaded" style={{left: `${span.left}%`, width: `${span.width}%`}} />
          ))}
        </span>
      </section>

      {/* 八方向缩放热区放在窗口之外（不受圆角裁剪），只在浮动模式出现。 */}
      {mode === 'float' ? (
        <div className="fp-handles" style={{left: rect.x, top: rect.y, width: rect.w, height: rect.h}} aria-hidden="true">
          {(['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'] as ResizeDir[]).map(dir => (
            <span key={dir} className={`fp-resize fp-resize-${dir}`} onPointerDown={e => onResizePointerDown(e, dir)} />
          ))}
          <span className="fp-grip" />
        </div>
      ) : null}

      {listOpen && mode !== 'mini' ? (
        <aside className="fp-list" aria-label="播放列表" data-float-side={mode === 'full' ? 'full' : placement.mode} style={listStyle}>
          <div className="fp-list-head">
            <b>播放列表</b>
            <span className="fp-list-count">
              {index >= 0 ? index + 1 : 1} / {total}
            </span>
            <button className="fp-btn fp-btn-sm" type="button" aria-label="收起列表" title="收起列表（E）" onClick={() => toggleList(false)}>
              <Icon name="close" size={14} />
            </button>
          </div>
          {list.length === 0 ? (
            <p className="fp-list-empty">暂无可播放的项目。</p>
          ) : (
            <ol className="fp-items" ref={itemsRef}>
              {list.map((item, i) => {
                const active = i === index;
                const itemInfo = classify(item);
                const itemTitle = titleOf(item);
                const poster = item.imageUrl || '';
                const meta: string[] = [];
                const itemDur = durationOfRow(item);
                if (itemDur > 0) meta.push(fmtTime(itemDur));
                const rectText = mediaSizeLabel(item);
                if (rectText) meta.push(rectText);
                if (typeof item.size === 'number' && item.size > 0) meta.push(formatBytes(item.size));
                return (
                  <li key={`${keyOf(item)}:${i}`} style={{'--fp-i': Math.min(i, 12)} as CSSProperties}>
                    <button
                      ref={active ? activeItemRef : undefined}
                      type="button"
                      className="fp-item"
                      aria-current={active ? 'true' : undefined}
                      data-active={active ? 'true' : undefined}
                      title={itemTitle}
                      onClick={() => chooseFromList(i)}
                    >
                      <span className="fp-item-no" aria-hidden="true">
                        {i + 1}
                      </span>
                      <span className="fp-item-thumb" data-kind={itemInfo.kind} aria-hidden="true">
                        {poster ? <img src={poster} alt="" loading="lazy" draggable={false} /> : <Icon name={kindIcon(itemInfo.kind)} size={16} />}
                      </span>
                      <span className="fp-item-text">
                        <b>{itemTitle}</b>
                        <small>{meta.join(' · ') || '—'}</small>
                      </span>
                      {active ? (
                        <span className="fp-item-state" aria-hidden="true">
                          {paused ? (
                            <Icon name="pause" size={12} />
                          ) : (
                            <span className="fp-eq">
                              <i />
                              <i />
                              <i />
                            </span>
                          )}
                        </span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ol>
          )}
        </aside>
      ) : null}
    </div>,
    document.body,
  );
}
