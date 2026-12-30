import {flushSync} from 'react-dom';
import type {Root} from 'react-dom/client';
import {desktop, type Row} from './desktop';
import FloatingPlayer from './FloatingPlayer';
import {MediaContext, type MediaActions} from './mediaContext';

declare global {
  interface Window {
    unifiedSeed?: (base64String: string) => Promise<void>;
  }
}

function picture(line: number, label: string, color: string): Row {
  const canvas = document.createElement('canvas');
  canvas.width = 960;
  canvas.height = 540;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = 'white';
  ctx.font = 'bold 320px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(label, 480, 380);
  return {line, kind: 'image', title: `图片${label}`, path: `${label}.jpg`, imageUrl: canvas.toDataURL('image/jpeg')};
}

export function mountFixture(root: Root) {
  const generated = picture(2, 'A', '#d52a42');
  const jpeg = generated.imageUrl!.split(',')[1];
  desktop.previewCache = async () => null;
  desktop.covers = async (_proxy, _peer, rows) => rows.map(() => jpeg);
  const rows: Row[] = [
    {line: 1, kind: 'video', localId: 1, title: '视频1'},
    {...generated, imageUrl:undefined, kind:'photo', peer:'-7', message_id:2, media_id:'photo:2', size:1024},
    picture(3, 'B', '#095cd8'),
    {line: 4, kind: 'video', localId: 2, title: '视频2'},
  ];
  const positions = new Map<number, {seconds: number; duration: number}>();
  const favorites = new Set<number>();
  const media: MediaActions = {
    scope: JSON.stringify(['fixture','unified-e2e']), proxy: '',
    open() {}, folder() {}, hover() {},
    local: row => row.localId != null,
    favorite: row => favorites.has(row.line),
    toggle(row) {
      if (!favorites.delete(row.line)) favorites.add(row.line);
    },
    position: row => positions.get(row.line)?.seconds ?? 0,
    progress(row) {
      const saved = positions.get(row.line);
      return saved?.duration ? Math.min(1, saved.seconds / saved.duration) : 0;
    },
    record(row, seconds, duration) {
      positions.set(row.line, {seconds, duration});
    },
    download: async () => ({status: 'failed', count: 0, message: '测试场景不支持下载'}),
  };
  let session = 0;
  window.unifiedSeed = async (_base64String: string) => {
    // The runner provisions the sample on disk; only open the real player here.
    const key = ++session;
    flushSync(() => root.render(
      <MediaContext.Provider value={media}>
        <FloatingPlayer key={key} rows={rows} initial={rows[0]} proxy="" close={() => root.render(null)} />
      </MediaContext.Provider>,
    ));
    // Update the player's own preference before WebView2 delivers loadedmetadata.
    const mute = document.querySelector<HTMLButtonElement>('.fp-volume button[aria-pressed]');
    if (mute?.getAttribute('aria-pressed') === 'false') flushSync(() => mute.click());
    if (mute?.getAttribute('aria-pressed') !== 'true') {
      flushSync(() => root.render(null));
      throw new Error('无法确认测试播放器已静音');
    }
  };
}
