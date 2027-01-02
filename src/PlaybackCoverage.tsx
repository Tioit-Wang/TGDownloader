export type PlaybackCoverage = {size:number; ranges:[number, number][]};
export type DownloadSpan = {left:number; width:number};
export const coverageHint = '蓝色：已下载范围按文件字节比例估算，并非解码时间';

export function coverageSpans(data: PlaybackCoverage | null): DownloadSpan[] {
  if (!data || !Number.isSafeInteger(data.size) || data.size <= 0 || !Array.isArray(data.ranges)) return [];
  const {size, ranges} = data;
  const clipped: [number, number][] = [];
  for (const pair of ranges) {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(Number.isSafeInteger)) continue;
    const start = Math.max(0, pair[0]);
    const end = Math.min(size, pair[1]);
    if (start < end) clipped.push([start, end]);
  }
  // Merge in bytes, before projection: even a one-byte gap must survive.
  clipped.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const range of clipped) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push(range);
  }
  return merged.map(([start, end]) => ({left:start / size * 100, width:(end - start) / size * 100}));
}

export function watchCoverage(id: number, query: (id:number) => Promise<PlaybackCoverage | null>,
  publish: (spans:DownloadSpan[]) => void) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previous: DownloadSpan[] = [];
  async function poll() {
    let data: PlaybackCoverage | null = null;
    try { data = await query(id); } catch { /* Optional telemetry must not interrupt playback. */ }
    if (stopped) return;
    const spans = coverageSpans(data);
    if (previous.length !== spans.length || spans.some((s,i) => s.left !== previous[i].left || s.width !== previous[i].width)) {
      previous = spans;
      publish(spans);
    }
    if (!stopped) timer = setTimeout(poll, 1000);
  }
  if (Number.isSafeInteger(id) && id > 0) void poll();
  return () => { stopped = true; clearTimeout(timer); };
}

export function Downloaded({spans}: {spans:DownloadSpan[]}) {
  return <>{spans.map(({left,width}) => <span key={left} className="fp-seek-downloaded"
    style={{left:`${left}%`, width:`${width}%`}} />)}</>;
}
