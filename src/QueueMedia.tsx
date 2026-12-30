import {useContext} from 'react';
import type {Job, Row} from './desktop';
import {MediaContext} from './mediaContext';
import {fileNameOf} from './queue';
import Cover from './Cover';
import './QueueMediaFace.css';

export function queueMediaRow(job: Job, display: string): Row | undefined {
  const video = /\.(mp4|webm|mkv)$/i.test(job.path);
  const photo = /\.(jpe?g|webp|png|gif|bmp)$/i.test(job.path);
  const completed = display === 'completed';
  if (!video && !photo) return;
  if (!completed && (!job.peer || job.message <= 0 || job.bytes <= 0 ||
      !(video ? /^document:[1-9]\d*$/ : /^(photo|document):[1-9]\d*$/).test(job.media_id ?? ''))) return;
  return {
    line: job.id, title: fileNameOf(job.path), path: job.path, kind: video ? 'video' : 'photo',
    peer: job.peer, message_id: job.message, media_id: job.media_id, size: job.bytes,
    localId: completed ? job.id : undefined,
  };
}

export default function QueueMedia({job, display}: {job: Job; display: string}) {
  const media = useContext(MediaContext);
  const row = queueMediaRow(job, display);
  const playingDownload = display === 'downloading';
  const playable = media && row?.kind === 'video' && (row.localId || playingDownload);
  const action = playingDownload ? '边下边播' : '本地播放';
  const ext = fileNameOf(job.path).match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toUpperCase() || '文件';
  return <div className="qc-media">
    <span className="qc-media-type" aria-hidden="true">{ext}</span>
    {row && media && <Cover row={row} localOnly={!playingDownload && !row.localId} />}
    {playable && <button type="button" className="qc-media-play" title={action}
      aria-label={`${action} ${row.title}`} onKeyDown={event => event.stopPropagation()}
      onClick={event => {event.stopPropagation(); media.open(row, [row]);}}>
      <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7 4.9a1.5 1.5 0 0 1 2.3-1.26l11 7.1a1.5 1.5 0 0 1 0 2.52l-11 7.1A1.5 1.5 0 0 1 7 19.1Z"/></svg>
    </button>}
    {playable && playingDownload && <span className="qc-media-live">边下边播</span>}
  </div>;
}
