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

export function startSignal() {
  const session = isTauri() && desktop.available() ? crypto.randomUUID() : '';
  let seq = 0, ended = false, timer: number | undefined;
  let phase: PlaybackSample['phase'] = 'connecting';
  let media: HTMLMediaElement | undefined;
  const send = () => {
    if (!session || ended) return;
    const buffered = phase === 'playing' && media && !media.seeking && !media.paused && media.readyState >= 3
      ? bufferedAhead(media) : 0;
    void report({session, seq: ++seq, phase, buffered});
  };
  send();
  return {
    get ended() { return ended; },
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
        void report({session, seq: ++seq, phase, buffered: Number.isFinite(el) && el > 0 ? el : 0});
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
