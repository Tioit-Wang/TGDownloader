import {isTauri} from '@tauri-apps/api/core';
import {desktop, type PlaybackSample} from './desktop';

export function bufferedAhead(el: HTMLMediaElement) {
  try {
    const at = el.currentTime, ranges = el.buffered;
    for (let i = 0; i < ranges.length; i++) {
      const end = ranges.end(i);
      if (ranges.start(i) <= at && at < end && Number.isFinite(end - at)) return end - at;
    }
  } catch { /* TimeRanges may disappear while detaching. */ }
  return 0;
}
export type BufferedSpan = {start: number; end: number};

// Real video.buffered ranges clamped to the known duration, sorted and merged
// only when adjacent. Holes stay holes: nothing is invented to fill gaps or
// the distance between currentTime and the next loaded range.
export function bufferedSpans(el: {buffered: TimeRanges}, duration = 0): BufferedSpan[] {
  const spans: BufferedSpan[] = [];
  try {
    const ranges = el.buffered;
    const limit = Number.isFinite(duration) && duration > 0 ? duration : Infinity;
    for (let i = 0; i < ranges.length; i++) {
      const start = Math.max(0, ranges.start(i));
      const end = Math.min(limit, ranges.end(i));
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
      const last = spans[spans.length - 1];
      if (last && start <= last.end + 1e-3) last.end = Math.max(last.end, end);
      else spans.push({start, end});
    }
    spans.sort((a, b) => a.start - b.start);
  } catch { /* TimeRanges may disappear while detaching. */ }
  return spans;
}


// Send immediately, never queue a protection event behind an outstanding heartbeat.
// The receiver orders callbacks by seq and permanently retires ended sessions.
async function report(sample: PlaybackSample, retries = 2) {
  try { await desktop.reportPlayback(sample); }
  catch {
    if (retries && sample.phase !== 'playing') {
      window.setTimeout(() => void report(sample, retries - 1), 250);
    }
  }
}

export const DEFAULT_RESERVE = 8;
export const MAX_RESERVE = 512;
function clampReserve(seconds: number) {
  if (Number.isNaN(seconds)) return DEFAULT_RESERVE;
  return Math.min(MAX_RESERVE, Math.max(0, seconds));
}

export function startSignal() {
  const session = isTauri() && desktop.available() ? crypto.randomUUID() : '';
  let seq = 0, ended = false, timer: number | undefined;
  let phase: PlaybackSample['phase'] = 'connecting';
  let media: HTMLMediaElement | undefined;
  let reserve = DEFAULT_RESERVE, lastBuffered = 0;
  const emit = (buffered: number) => {
    lastBuffered = buffered;
    void report({session, seq: ++seq, phase, buffered, reserve});
  };
  const send = () => {
    if (!session || ended) return;
    const buffered = phase === 'playing' && media && !media.seeking && !media.paused && media.readyState >= 3
      ? bufferedAhead(media) : 0;
    emit(buffered);
  };
  send();
  return {
    get ended() { return ended; },
    // Target seconds are separate from the measured buffer: never rewrite buffered.
    reserve(seconds: number = DEFAULT_RESERVE) {
      if (ended) return;
      const next = clampReserve(seconds);
      if (next === reserve) return;
      reserve = next;
      if (!session) return;
      if (phase === 'playing' && !media) emit(lastBuffered);
      else send();
    },
    waiting() {
      if (ended || phase === 'waiting') return;
      phase = 'waiting';
      send();
    },
    playing(el?: HTMLMediaElement | number) {
      if (ended || !session) return;
      if (typeof el === 'number') {
        // The detached window owns its heartbeat. Never replay a stale
        // buffer after the bridge disconnects: Rust protects on silence.
        window.clearInterval(timer);
        timer = undefined;
        media = undefined;
        phase = 'playing';
        emit(Number.isFinite(el) && el > 0 ? el : 0);
        return;
      }
      media = el;
      phase = 'playing';
      send();
      timer ??= window.setInterval(send, 1000);
    },
    end() {
      if (ended) return;
      window.clearInterval(timer);
      media = undefined;
      phase = 'ended';
      send();
      ended = true;
    },
  };
}
export type PlaybackSignal = ReturnType<typeof startSignal>;
