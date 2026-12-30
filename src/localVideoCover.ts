import {desktop, type Row} from './desktop';
import {localCoverKey} from './libraryMedia';

export type ThumbEntry = {status: 'loading'} | {status: 'ready'; src: string} | {status: 'error'; message: string};
export type CoverJob = {promise: Promise<ThumbEntry | null>; cancel: () => void};
type Cache = (key: string, value?: string) => Promise<string | undefined>;

export function releaseVideoElement(video: HTMLVideoElement | null) {
  if (!video) return;
  try { video.pause(); } catch { /* Detached decoder. */ }
  video.removeAttribute('src');
  try { video.load(); } catch { /* Release network buffers. */ }
}

// Share the two decoder slots between the library and collection/history cards.
const waiting = new Set<() => void>();
let running = 0;
function pump() {
  while (running < 2 && waiting.size) {
    const next = waiting.values().next().value!;
    waiting.delete(next);
    running++;
    next();
  }
}

export function extractFrame(id: number, signal: AbortSignal, remote = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const node = document.createElement('video');
    const timeout = window.setTimeout(() => fail('封面读取超时'), 15000);
    const cancel = () => fail('已取消');
    function cleanup() {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      node.onloadedmetadata = node.onloadeddata = node.oncanplay = node.onseeked = node.onerror = null;
      node.remove();
      releaseVideoElement(node);
    }
    function fail(message: string) { cleanup(); reject(new Error(message)); }
    let seeking = false;
    function capture() {
      if (seeking) return;
      const {videoWidth: width, videoHeight: height} = node;
      if (!(width && height)) return fail('视频缺少可解码画面');
      try {
        const scale = Math.min(1, 1280 / width, 720 / height);
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const context = canvas.getContext('2d');
        if (!context) return fail('无法创建封面画布');
        context.drawImage(node, 0, 0, canvas.width, canvas.height);
        const data = canvas.toDataURL('image/jpeg', 0.72);
        if (!data.startsWith('data:image/jpeg;base64,')) return fail('视频封面生成失败');
        cleanup();
        resolve(data);
      } catch { fail('封面读取被安全策略阻止'); }
    }
    signal.addEventListener('abort', cancel, {once: true});
    node.onloadedmetadata = () => {
      if (!remote && Number.isFinite(node.duration) && node.duration > 0.5) {
        seeking = true;
        try { node.currentTime = Math.min(0.5, node.duration * 0.1); } catch { seeking = false; }
      }
    };
    node.onloadeddata = node.oncanplay = capture;
    node.onseeked = () => { seeking = false; capture(); };
    node.onerror = () => fail(node.error?.code === 4 ? '格式或编码不支持' : '视频读取或解码失败');
    try {
      node.crossOrigin = 'anonymous';
      node.muted = node.playsInline = true;
      node.preload = 'auto';
      node.tabIndex = -1;
      node.setAttribute('aria-hidden', 'true');
      node.style.cssText = 'position:fixed;left:-10000px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
      document.body.appendChild(node);
      node.src = desktop.videoUrl(id);
      node.load();
    } catch { fail('无法读取视频'); }
  });
}

export function startLocalVideoCover(scope: string | undefined, row: Row, cache: Cache): CoverJob {
  const controller = new AbortController();
  const {signal} = controller;
  async function run(): Promise<ThumbEntry | null> {
    try {
      if (!row.localId) return null;
      // Standalone legacy library has no workspace. Decode through the guarded
      // protocol, but never read or write persistent frames without an identity.
      const key = scope ? await localCoverKey(scope, row, desktop.mediaPage) : undefined;
      if (signal.aborted) return null;
      const cached = key ? await cache(key).catch(() => undefined) : undefined;
      if (signal.aborted) return null;
      const hit = cached && /^data:image\/jpeg;base64,[a-zA-Z0-9+/=]+$/.test(cached);
      const src = hit ? cached : await extractFrame(row.localId, signal);
      if (signal.aborted) return null;
      if (scope && key) {
        if (key !== await localCoverKey(scope, row, desktop.mediaPage)) throw new Error('视频已改变');
        if (signal.aborted) return null;
        if (!hit) void cache(key, src).catch(() => {});
      }
      return {status: 'ready', src};
    } catch (error) {
      return signal.aborted ? null : {status: 'error', message: error instanceof Error ? error.message : '视频封面不可用'};
    }
  }
  let cancel = () => controller.abort();
  const promise = new Promise<ThumbEntry | null>(resolve => {
    const start = () => { void run().then(resolve).finally(() => { running--; pump(); }); };
    cancel = () => { controller.abort(); if (waiting.delete(start)) resolve(null); };
    waiting.add(start);
    pump();
  });
  return {promise, cancel};
}
