import type {MediaFilter, MediaRow, Row, desktop} from './desktop';

export const libraryFilter: MediaFilter = {before: 0, query: '', peer: '', from: 0, to: 0, format: '', min: 0, max: 0, favorites: false, minMs: 0, maxMs: 0};

export function playerRowOf(row: MediaRow, index: number, imageUrl?: string): Row {
  const format = row.format.toLowerCase();
  return {
    line: index + 1, localId: row.id, peer: row.peer, message_id: row.message, media_id: row.media_id,
    kind: ['jpg', 'png', 'webp'].includes(format) ? 'photo' : ['mp4', 'mkv', 'webm'].includes(format) ? 'video' : 'document',
    title: row.name || '未命名文件', size: row.bytes, date: row.finished,
    duration: row.durationMs && row.durationMs > 0 ? row.durationMs / 1000 : undefined,
    imageUrl,
  };
}

/** Read the legacy SQLite bit exactly once per workspace, independent of library filters. */
export async function legacyFavorites(scope: string, page: typeof desktop.mediaPage): Promise<Row[]> {
  const result: Row[] = [];
  let before = 0;
  for (;;) {
    const batch = await page({...libraryFilter, before, workspaceScope: scope, favorites: true});
    for (const row of batch.rows) {
      if (!row.favorite || !row.media_id || !Number.isSafeInteger(row.id) || row.id <= 0 || (before && row.id >= before)) {
        throw new Error('本地收藏索引无效');
      }
      before = row.id;
      result.push(playerRowOf(row, result.length));
    }
    if (!batch.more) return result;
    if (!batch.rows.length) throw new Error('本地收藏游标无效');
  }
}

export async function localCoverKey(scope: string, row: Row, page: typeof desktop.mediaPage): Promise<string> {
  const {rows: [current]} = await page({...libraryFilter, workspaceScope: scope, coverId: row.localId});
  if (!row.localId || !current?.coverKey || !/^[0-9a-f]{64}$/.test(current.coverKey) || current.id !== row.localId ||
      current.peer !== row.peer || current.message !== row.message_id || !row.media_id || current.media_id !== row.media_id ||
      current.bytes !== row.size) throw new Error('视频已更改或不可用');
  // The backend key includes the current account, canonical root, receipt and file metadata.
  return `local-video-v1:${current.coverKey}`;
}
