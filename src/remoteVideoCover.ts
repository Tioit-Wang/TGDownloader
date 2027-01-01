import {desktop, type Row} from './desktop';
import {mediaActive} from './browseCache';
import {extractFrame} from './localVideoCover';

// Judge the decoded dimensions, not the CSS size of a stretched poster.
export async function coverIssue(url:string):Promise<'decode'|'small'|undefined>{
  const image = new Image();
  image.src = url;
  try { await image.decode(); } catch { return 'decode'; }
  if(Math.max(image.naturalWidth,image.naturalHeight)<200)return 'small';
}
export async function usableCover(url:string){return !await coverIssue(url)}

type Request = {
  row: Row; proxy: string; visit?: string;
  live: () => boolean; visible: () => boolean;
  ready: (url: string) => void;
};
const pending = new Set<Request>();
let active: {job: Request; controller: AbortController} | undefined;
let timer: number | undefined;

// An aborted open can still return an id. Close it before the next decoder.
async function processFrame(job: Request, signal: AbortSignal) {
  const id = await desktop.previewFrame(job.proxy, job.row, job.visit);
  try {
    if (signal.aborted || !job.live() || !job.visible()) return;
    const jpeg = await extractFrame(id, signal, true);
    if (await usableCover(jpeg) && !signal.aborted && job.live()) job.ready(jpeg);
  } finally {
    await desktop.previewFrame(job.proxy, undefined, undefined, id);
  }
}

export function scheduleFrames() {
  if (active && (mediaActive || document.hidden || !active.job.visible() || !active.job.live())) {
    active.controller.abort();
  }
  if (active || timer !== undefined || !pending.size || mediaActive || document.hidden) return;
  timer = window.setTimeout(() => {
    timer = undefined;
    if (mediaActive || document.hidden) return;
    for (const job of pending) {
      if (!job.live()) { pending.delete(job); continue; }
      if (!job.visible()) continue;
      const controller = new AbortController();
      active = {job, controller};
      void processFrame(job, controller.signal).catch(() => {
        // Unsupported codec, revoked access or limit reached: keep the poster.
      }).finally(() => {
        if (!controller.signal.aborted || !job.live()) pending.delete(job);
        active = undefined;
        scheduleFrames();
      });
      break;
    }
  }, 350);
}

export function requestFrame(job: Request) {
  pending.add(job);
  scheduleFrames();
  return () => {
    pending.delete(job);
    if (active?.job === job) active.controller.abort();
  };
}
window.addEventListener('media-activity', scheduleFrames);
document.addEventListener('visibilitychange', scheduleFrames);
