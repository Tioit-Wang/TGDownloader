import {useEffect, useRef, useState} from 'react';
import {
  WEB_EXPIRED_MESSAGE,
  WebRequestError,
  authorizeVideo,
  formatBytes,
  formatLabel,
  getImageFile,
  getThumbnail,
  isAbortError,
  mediaKind,
  webErrorMessage,
  type WebMediaItem,
} from './web';

const failIcon = {
  viewBox: '0 0 24 24',
  width: 22,
  height: 22,
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
  focusable: false,
};

/** 表格行内的缩略图：图片在接近视口时用 Bearer 读取并转 blob URL；视频与未知格式只显示占位图标。 */
export function WebThumb({token, row, onExpire}: {token: string; row: WebMediaItem; onExpire: (message: string) => void}) {
  const kind = mediaKind(row.format);
  const holderRef = useRef<HTMLSpanElement | null>(null);
  const expireRef = useRef(onExpire);
  expireRef.current = onExpire;
  const [phase, setPhase] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [src, setSrc] = useState('');

  useEffect(() => {
    if (kind !== 'image') return;
    const holder = holderRef.current;
    let active = true;
    let started = false;
    let observer: IntersectionObserver | null = null;
    let controller: AbortController | null = null;
    let objectUrl = '';
    const load = () => {
      if (started || !active) return;
      started = true;
      setPhase('loading');
      controller = new AbortController();
      getThumbnail(token, row.id, controller.signal).then(blob => {
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
        setPhase('ready');
      }).catch(caught => {
        if (!active || isAbortError(caught)) return;
        if (caught instanceof WebRequestError && caught.status === 401) {
          expireRef.current(WEB_EXPIRED_MESSAGE);
          return;
        }
        setPhase('error');
      });
    };
    if (typeof IntersectionObserver === 'function' && holder) {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          observer?.disconnect();
          observer = null;
          load();
        }
      }, {rootMargin: '200px 0px'});
      observer.observe(holder);
    } else {
      load();
    }
    return () => {
      active = false;
      observer?.disconnect();
      controller?.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [kind, row.id, token]);

  if (kind === 'video') {
    return <span className="web-thumb-art web-thumb-video" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" focusable="false"><path d="M9 6.3v11.4L18.2 12z"/></svg>
    </span>;
  }
  if (kind === 'other') {
    return <span className="web-thumb-art web-thumb-other" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" focusable="false">
        <path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5"/>
      </svg>
    </span>;
  }
  return <span ref={holderRef} className="web-thumb-art" aria-hidden="true">
    {phase === 'ready' && src
      ? <img src={src} alt="" draggable={false}/>
      : phase === 'error'
        ? <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" focusable="false">
          <rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 16l-5-5-8 8"/>
        </svg>
        : <span className={`web-thumb-wait${phase === 'loading' ? ' is-loading' : ''}`}/>}
  </span>;
}

function PreviewFail({message, onRetry}: {message: string; onRetry: () => void}) {
  return <div className="web-preview-fail" role="alert">
    <span className="web-preview-fail-icon" aria-hidden="true">
      <svg {...failIcon}><path d="M12 4l8.5 15h-17L12 4z"/><path d="M12 10v4"/><path d="M12 16.5v.5"/></svg>
    </span>
    <p>{message}</p>
    <button type="button" className="web-ghost-btn" onClick={onRetry}>重试</button>
  </div>;
}

function ImageStage({token, row, onExpire}: {token: string; row: WebMediaItem; onExpire: (message: string) => void}) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{phase: 'loading' | 'ready' | 'error'; url?: string; message?: string}>({phase: 'loading'});
  const expireRef = useRef(onExpire);
  expireRef.current = onExpire;

  useEffect(() => {
    let active = true;
    let objectUrl = '';
    const controller = new AbortController();
    setState({phase: 'loading'});
    getImageFile(token, row.id, controller.signal).then(blob => {
      if (!active) return;
      objectUrl = URL.createObjectURL(blob);
      setState({phase: 'ready', url: objectUrl});
    }).catch(caught => {
      if (!active || isAbortError(caught)) return;
      if (caught instanceof WebRequestError && caught.status === 401) {
        expireRef.current(WEB_EXPIRED_MESSAGE);
        return;
      }
      setState({phase: 'error', message: webErrorMessage(caught)});
    });
    return () => {
      active = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [token, row.id, attempt]);

  if (state.phase === 'loading') {
    return <div className="web-preview-loading" role="status">
      <span className="web-preview-skeleton" aria-hidden="true"/>
      <span>正在加载图片…</span>
    </div>;
  }
  if (state.phase === 'error') {
    return <PreviewFail message={state.message || '图片读取失败。'} onRetry={() => setAttempt(value => value + 1)}/>;
  }
  return <img
    className="web-preview-img"
    src={state.url}
    alt={row.name}
    onError={() => setState({phase: 'error', message: '图片无法显示，文件可能已损坏。'})}
  />;
}

function VideoStage({token, row, onExpire}: {token: string; row: WebMediaItem; onExpire: (message: string) => void}) {
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<'authorizing' | 'ready' | 'error'>('authorizing');
  const [message, setMessage] = useState('');
  const expireRef = useRef(onExpire);
  expireRef.current = onExpire;

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setPhase('authorizing');
    setMessage('');
    authorizeVideo(token, row.id, controller.signal).then(() => {
      if (active) setPhase('ready');
    }).catch(caught => {
      if (!active || isAbortError(caught)) return;
      if (caught instanceof WebRequestError && caught.status === 401) {
        expireRef.current(WEB_EXPIRED_MESSAGE);
        return;
      }
      setMessage(webErrorMessage(caught));
      setPhase('error');
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [token, row.id, attempt]);

  if (phase === 'authorizing') {
    return <div className="web-preview-loading" role="status">
      <span className="web-preview-skeleton is-video" aria-hidden="true"/>
      <span>正在授权播放…</span>
    </div>;
  }
  if (phase === 'error') {
    return <PreviewFail message={message || '视频暂时无法播放。'} onRetry={() => setAttempt(value => value + 1)}/>;
  }
  return <video
    key={attempt}
    className="web-preview-video"
    src={`/api/file/${row.id}`}
    controls
    playsInline
    preload="metadata"
    aria-label={row.name}
    onError={() => {
      setMessage('视频无法播放，请确认文件仍然存在后重试。');
      setPhase('error');
    }}
  />;
}

/** 图片/视频预览对话框：原生 <dialog> 提供焦点约束与 Esc 关闭；图片走 Bearer blob，视频先 POST /api/play 再原生 Range 播放。 */
export default function PreviewDialog({token, row, groupName, onClose, onExpire}: {
  token: string;
  row: WebMediaItem;
  groupName: string;
  onClose: () => void;
  onExpire: (message: string) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const kind = mediaKind(row.format);

  useEffect(() => {
    const dialog = dialogRef.current;
    const previous = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    if (dialog && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    }
    closeRef.current?.focus();
    return () => {
      if (dialog?.open && typeof dialog.close === 'function') {
        try {
          dialog.close();
        } catch {
          // 对话框可能已被浏览器关闭。
        }
      }
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  return <dialog
    ref={dialogRef}
    className="web-preview"
    aria-labelledby="web-preview-title"
    onCancel={event => {
      event.preventDefault();
      onClose();
    }}
    onClick={event => {
      if (event.target === event.currentTarget) onClose();
    }}
  >
    <div className="web-preview-head">
      <div className="web-preview-title">
        <h2 id="web-preview-title">{row.name}</h2>
        <p className="web-preview-meta">
          <span>{groupName}</span>
          <i aria-hidden="true"/>
          <span>{formatLabel(row.format)}</span>
          <i aria-hidden="true"/>
          <span>{kind === 'video' ? '视频' : '图片'}</span>
          <i aria-hidden="true"/>
          <span>{formatBytes(row.bytes)}</span>
        </p>
      </div>
      <button ref={closeRef} type="button" className="web-preview-close" aria-label="关闭预览" title="关闭预览（Esc）" onClick={onClose}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" focusable="false" aria-hidden="true">
          <path d="M6 6l12 12M18 6L6 18"/>
        </svg>
      </button>
    </div>
    <div className={`web-preview-stage${kind === 'video' ? ' is-video' : ''}`}>
      {kind === 'video'
        ? <VideoStage token={token} row={row} onExpire={onExpire}/>
        : <ImageStage token={token} row={row} onExpire={onExpire}/>}
    </div>
  </dialog>;
}
