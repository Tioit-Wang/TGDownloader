import {useEffect, useState, useSyncExternalStore, type FormEvent} from 'react';
import {desktop, type Row} from './desktop';
import {legacyFavorites} from './libraryMedia';
import Cover from './Cover';
import {useMedia} from './mediaContext';
import {formatBytes} from './queue';
import {
  collectionStoreFor,
  DEFAULT_FOLDER,
  FOLDER_NAME_MAX,
  WATCH_LATER_FOLDER,
  type CollectionItem,
  type CollectionStore,
  type HistoryItem,
} from './CollectionStore';
import './Collection.css';

export type {CollectionItem, CollectionStore, Folder as CollectionFolder, HistoryItem} from './CollectionStore';

/**
 * Workspace favorites and account-wide history, with one shared external store.
 * Returns a stable store object; components re-render through external-store
 * subscriptions and `favorite/toggle/progress/position/record` keep working
 * when passed to the media context as unbound callbacks.
 */
export function useCollection(scope: string): CollectionStore {
  const store = collectionStoreFor(scope);
  useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  useEffect(() => {
    if (desktop.available() && /^\["[0-9]+",".+"\]$/.test(scope)) {
      void store.loadWithLocalFavorites(() => legacyFavorites(scope, desktop.mediaPage));
    } else void store.load();
    return () => {
      void store.flush();
    };
  }, [store, scope]);
  return store;
}

export type CollectionProps = {store: ReturnType<typeof useCollection>; history: boolean};

const KIND_LABELS: Record<string, string> = {
  video: '视频',
  photo: '图片',
  image: '图片',
  picture: '图片',
  gif: 'GIF',
  animation: 'GIF',
  audio: '音频',
  voice: '语音',
  file: '文件',
  document: '文件',
  sticker: '贴纸',
  local: '本地',
};

type Option = {key: string; label: string};

function kindOf(row: Row): {key: string; label: string} {
  const raw = (row.kind ?? '').trim().toLowerCase();
  if (raw) return {key: raw, label: KIND_LABELS[raw] ?? raw};
  const media = row.media_id ?? '';
  if (media.startsWith('photo:')) return {key: 'photo', label: '图片'};
  if (media.startsWith('document:')) return {key: 'document', label: '文件'};
  return {key: '', label: '媒体'};
}

function sourceKeyOf(row: Row): string {
  if (row.peer) return `peer:${row.peer}`;
  if (row.kind === 'local' || row.localId) return 'local';
  return 'other';
}

function sourceLabelOf(row: Row): string {
  const title = row.title?.trim();
  if (row.peer) return title || `群组 ${row.peer}`;
  if (row.kind === 'local' || row.localId) return title || '本地文件';
  return title || '链接或其他';
}

function rowTitle(row: Row): string {
  const caption = (row.caption ?? '').trim();
  const first = caption.split(/\r?\n/)[0]?.trim();
  if (first) return first;
  if (row.message_id !== undefined) return `消息 #${row.message_id}`;
  if (row.media_id) return row.media_id;
  return '未命名媒体';
}

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours) return `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

function formatWhen(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return '';
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('zh-CN', {month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false});
}

function formatDate(value: number | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '';
  const date = new Date(value < 1e12 ? value * 1000 : value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function matchesQuery(row: Row, needle: string): boolean {
  if (!needle) return true;
  const haystack = [
    row.caption,
    row.title,
    row.peer,
    row.media_id,
    row.kind,
    kindOf(row).label,
    sourceLabelOf(row),
    row.message_id !== undefined ? `#${row.message_id}` : '',
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(needle);
}

function compareText(a: string, b: string): number {
  return a.localeCompare(b, 'zh-CN');
}

function metaText(row: Row, progress?: number): string {
  const parts = [kindOf(row).label];
  if (row.width && row.height) parts.push(`${row.width}×${row.height}`);
  if (typeof row.duration === 'number' && row.duration > 0) parts.push(formatClock(row.duration));
  if (typeof row.size === 'number' && row.size > 0) parts.push(formatBytes(row.size));
  const date = formatDate(row.date);
  if (date) parts.push(date);
  if (typeof progress === 'number' && progress > 0) parts.push(progress >= 1 ? '已看完' : `已看 ${Math.round(progress * 100)}%`);
  return parts.join(' · ');
}

function sourceOptions(items: readonly {row: Row}[]): Option[] {
  const map = new Map<string, string>();
  for (const item of items) {
    const key = sourceKeyOf(item.row);
    if (!map.has(key)) map.set(key, sourceLabelOf(item.row));
  }
  return Array.from(map, ([key, label]) => ({key, label})).sort((a, b) => compareText(a.label, b.label));
}

function kindOptions(items: readonly {row: Row}[]): Option[] {
  const map = new Map<string, string>();
  for (const item of items) {
    const {key, label} = kindOf(item.row);
    if (!map.has(key)) map.set(key, label);
  }
  return Array.from(map, ([key, label]) => ({key, label})).sort((a, b) => compareText(a.label, b.label));
}

function ProgressBar({value, label}: {value: number; label: string}) {
  const fraction = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
  const percent = Math.round(fraction * 100);
  return (
    <div className="collection-progress" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
      <span style={{width: `${percent}%`}} />
    </div>
  );
}

export function Collection({store, history}: CollectionProps) {
  const revision = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  useEffect(() => {
    void store.load();
  }, [store]);
  const m = useMedia();

  const [query, setQuery] = useState('');
  const [source, setSource] = useState('all');
  const [kind, setKind] = useState('all');
  const [status, setStatus] = useState('all');
  const [sort, setSort] = useState('recent');
  const [folderView, setFolderView] = useState('all');
  const [creating, setCreating] = useState(false);
  const [folderName, setFolderName] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleting, setDeleting] = useState<string | null>(null);
  const [folderError, setFolderError] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    setQuery('');
    setSource('all');
    setKind('all');
    setStatus('all');
    setSort('recent');
    setFolderView('all');
    setCreating(false);
    setFolderName('');
    setRenaming(null);
    setRenameValue('');
    setDeleting(null);
    setFolderError('');
    setConfirmClear(false);
  }, [history, store]);

  useEffect(() => {
    if (folderView !== 'all' && !store.folders.some(folder => folder.id === folderView)) setFolderView('all');
  }, [folderView, revision, store]);

  const allFavorites = store.entries;
  const allHistory = store.history;
  const dataset: {row: Row}[] = history ? allHistory : allFavorites;
  const sources = sourceOptions(dataset);
  const kinds = kindOptions(dataset);
  const needle = query.trim().toLowerCase();
  const hasFilters = needle !== '' || source !== 'all' || kind !== 'all' || status !== 'all';
  const currentFolder = folderView === 'all' || store.folders.some(folder => folder.id === folderView) ? folderView : 'all';
  const selectedFolder = store.folders.find(folder => folder.id === currentFolder && folder.builtin === undefined);
  const folderBase = currentFolder === 'all' ? allFavorites : allFavorites.filter(item => item.folders.includes(currentFolder));

  const folderNameOf = (id: string): string =>
    store.folders.find(folder => folder.id === id)?.name ?? (id === DEFAULT_FOLDER ? '默认收藏' : id === WATCH_LATER_FOLDER ? '稍后观看' : id);

  const isLocal = (row: Row): boolean => m.local(row);

  function clearFilters() {
    setQuery('');
    setSource('all');
    setKind('all');
    setStatus('all');
  }

  const visibleFavorites: CollectionItem[] = history
    ? []
    : folderBase.filter(item => {
        if (source !== 'all' && sourceKeyOf(item.row) !== source) return false;
        if (kind !== 'all' && kindOf(item.row).key !== kind) return false;
        if (status === 'local' && !isLocal(item.row)) return false;
        if (status === 'remote' && isLocal(item.row)) return false;
        if (status === 'missing' && !item.missing) return false;
        return matchesQuery(item.row, needle);
      });
  if (!history) {
    if (sort === 'oldest') visibleFavorites.sort((a, b) => a.savedAt - b.savedAt || compareText(rowTitle(a.row), rowTitle(b.row)));
    else if (sort === 'title') visibleFavorites.sort((a, b) => compareText(rowTitle(a.row), rowTitle(b.row)));
    else if (sort === 'size') visibleFavorites.sort((a, b) => (b.row.size ?? -1) - (a.row.size ?? -1));
    else if (sort === 'duration') visibleFavorites.sort((a, b) => (b.row.duration ?? -1) - (a.row.duration ?? -1));
    else visibleFavorites.sort((a, b) => b.savedAt - a.savedAt);
  }

  const visibleHistory: HistoryItem[] = history
    ? allHistory.filter(item => {
        if (source !== 'all' && sourceKeyOf(item.row) !== source) return false;
        if (kind !== 'all' && kindOf(item.row).key !== kind) return false;
        if (status === 'watching' && item.completed) return false;
        if (status === 'done' && !item.completed) return false;
        return matchesQuery(item.row, needle);
      })
    : [];
  if (history) {
    if (sort === 'oldest') visibleHistory.sort((a, b) => a.at - b.at || compareText(rowTitle(a.row), rowTitle(b.row)));
    else if (sort === 'title') visibleHistory.sort((a, b) => compareText(rowTitle(a.row), rowTitle(b.row)));
    else if (sort === 'progress') visibleHistory.sort((a, b) => b.progress - a.progress);
    else visibleHistory.sort((a, b) => b.at - a.at);
  }

  function submitCreateFolder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = folderName.replace(/\s+/g, ' ').trim();
    if (!name) {
      setFolderError('请输入收藏夹名称。');
      return;
    }
    if (name.length > FOLDER_NAME_MAX) {
      setFolderError(`名称不能超过 ${FOLDER_NAME_MAX} 个字。`);
      return;
    }
    const lower = name.toLocaleLowerCase();
    if (store.folders.some(folder => folder.name.toLocaleLowerCase() === lower)) {
      setFolderError('已有同名收藏夹，请换一个名称。');
      return;
    }
    const folder = store.createFolder(name);
    if (!folder) {
      setFolderError('无法创建收藏夹，请稍后重试。');
      return;
    }
    setCreating(false);
    setFolderName('');
    setFolderError('');
    setFolderView(folder.id);
  }

  function submitRenameFolder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedFolder) return;
    const name = renameValue.replace(/\s+/g, ' ').trim();
    if (!name) {
      setFolderError('请输入收藏夹名称。');
      return;
    }
    if (name.length > FOLDER_NAME_MAX) {
      setFolderError(`名称不能超过 ${FOLDER_NAME_MAX} 个字。`);
      return;
    }
    const lower = name.toLocaleLowerCase();
    if (store.folders.some(folder => folder.id !== selectedFolder.id && folder.name.toLocaleLowerCase() === lower)) {
      setFolderError('已有同名收藏夹，请换一个名称。');
      return;
    }
    if (store.renameFolder(selectedFolder.id, name)) {
      setRenaming(null);
      setRenameValue('');
      setFolderError('');
    } else {
      setFolderError('无法重命名该收藏夹。');
    }
  }

  function confirmDeleteFolder(id: string) {
    if (store.deleteFolder(id)) {
      setDeleting(null);
      setFolderError('');
      setFolderView('all');
    } else {
      setFolderError('无法删除该收藏夹。');
    }
  }

  function favoriteMeta(item: CollectionItem): string {
    return item.folders
      .filter(id => id !== DEFAULT_FOLDER)
      .map(folderNameOf)
      .join(' · ');
  }

  function renderFavorites() {
    const rows = visibleFavorites.map(item => item.row);
    return (
      <>
        <div className="collection-folder-area">
          <div className="collection-chips" role="group" aria-label="收藏夹">
            <button type="button" className="collection-chip" aria-pressed={currentFolder === 'all'} onClick={() => setFolderView('all')}>
              全部<span className="collection-count">{allFavorites.length}</span>
            </button>
            {store.folders.map(folder => {
              const count = allFavorites.filter(item => item.folders.includes(folder.id)).length;
              return (
                <button
                  key={folder.id}
                  type="button"
                  className="collection-chip"
                  aria-pressed={currentFolder === folder.id}
                  onClick={() => {
                    setFolderView(folder.id);
                    setDeleting(null);
                    setRenaming(null);
                    setFolderError('');
                  }}
                >
                  {folder.builtin === 'default' ? '★ ' : folder.builtin === 'watch' ? '◷ ' : ''}
                  {folder.name}
                  <span className="collection-count">{count}</span>
                </button>
              );
            })}
            {!creating && (
              <button
                type="button"
                className="collection-chip collection-chip-add"
                disabled={!store.ready}
                onClick={() => {
                  setCreating(true);
                  setFolderName('');
                  setFolderError('');
                  setDeleting(null);
                  setRenaming(null);
                }}
              >
                + 新建收藏夹
              </button>
            )}
          </div>
          {creating && (
            <form className="collection-form" onSubmit={submitCreateFolder}>
              <input
                autoFocus
                type="text"
                maxLength={FOLDER_NAME_MAX}
                placeholder="收藏夹名称"
                aria-label="收藏夹名称"
                value={folderName}
                onChange={event => {
                  setFolderName(event.target.value);
                  setFolderError('');
                }}
              />
              <button type="submit" className="collection-primary" disabled={!folderName.trim()}>创建</button>
              <button type="button" onClick={() => { setCreating(false); setFolderError(''); }}>取消</button>
            </form>
          )}
          {selectedFolder && renaming !== selectedFolder.id && deleting !== selectedFolder.id && (
            <div className="collection-folder-actions">
              <span className="collection-folder-current">当前收藏夹：{selectedFolder.name}</span>
              <button
                type="button"
                className="collection-link"
                onClick={() => {
                  setRenaming(selectedFolder.id);
                  setRenameValue(selectedFolder.name);
                  setFolderError('');
                  setDeleting(null);
                }}
              >
                重命名
              </button>
              <button
                type="button"
                className="collection-link collection-danger-link"
                onClick={() => {
                  setDeleting(selectedFolder.id);
                  setRenaming(null);
                  setFolderError('');
                }}
              >
                删除收藏夹
              </button>
            </div>
          )}
          {selectedFolder && renaming === selectedFolder.id && (
            <form className="collection-form" onSubmit={submitRenameFolder}>
              <input
                autoFocus
                type="text"
                maxLength={FOLDER_NAME_MAX}
                aria-label="新的收藏夹名称"
                value={renameValue}
                onChange={event => {
                  setRenameValue(event.target.value);
                  setFolderError('');
                }}
              />
              <button type="submit" className="collection-primary" disabled={!renameValue.trim()}>保存</button>
              <button type="button" onClick={() => { setRenaming(null); setFolderError(''); }}>取消</button>
            </form>
          )}
          {selectedFolder && deleting === selectedFolder.id && (
            <div className="collection-confirm" role="group" aria-label="确认删除收藏夹">
              <span>删除“{selectedFolder.name}”？只移除这个收藏夹；同时属于其他收藏夹或观看历史的资源不受影响。</span>
              <button type="button" className="collection-danger" onClick={() => confirmDeleteFolder(selectedFolder.id)}>确认删除</button>
              <button type="button" onClick={() => setDeleting(null)}>取消</button>
            </div>
          )}
          {folderError && <p className="collection-error" role="alert">{folderError}</p>}
        </div>

        <div className="collection-toolbar">
          <label className="collection-field collection-field-search">
            <span className="collection-visually-hidden">搜索收藏</span>
            <input type="search" placeholder="搜索标题、说明、来源或媒体 ID" value={query} onChange={event => setQuery(event.target.value)} />
          </label>
          <label className="collection-field">
            <span>来源</span>
            <select value={source} onChange={event => setSource(event.target.value)}>
              <option value="all">全部来源</option>
              {sources.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
            </select>
          </label>
          <label className="collection-field">
            <span>类型</span>
            <select value={kind} onChange={event => setKind(event.target.value)}>
              <option value="all">全部类型</option>
              {kinds.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
            </select>
          </label>
          <label className="collection-field">
            <span>状态</span>
            <select value={status} onChange={event => setStatus(event.target.value)}>
              <option value="all">全部状态</option>
              <option value="local">本地已有</option>
              <option value="remote">未下载到本地</option>
              <option value="missing">已失效</option>
            </select>
          </label>
          <label className="collection-field">
            <span>排序</span>
            <select value={sort} onChange={event => setSort(event.target.value)}>
              <option value="recent">最近收藏</option>
              <option value="oldest">最早收藏</option>
              <option value="title">按名称</option>
              <option value="size">文件较大优先</option>
              <option value="duration">时长较长优先</option>
            </select>
          </label>
          {hasFilters && <button type="button" className="collection-link" onClick={clearFilters}>清除筛选</button>}
        </div>

        {allFavorites.length === 0 ? (
          <div className="collection-empty">
            <span className="collection-empty-mark" aria-hidden="true">☆</span>
            <h2>还没有收藏</h2>
            <p>在媒体上点 ☆ 即可收藏资源，也可以加入稍后观看或自定义收藏夹。收藏按资源和来源保存，不绑定某一次下载版本。</p>
          </div>
        ) : folderBase.length === 0 ? (
          <div className="collection-empty">
            <span className="collection-empty-mark" aria-hidden="true">☆</span>
            <h2>“{folderNameOf(currentFolder)}”里还没有收藏</h2>
            <p>在下方或其他收藏夹中把资源加入这个收藏夹即可。</p>
            <button type="button" onClick={() => setFolderView('all')}>查看全部收藏</button>
          </div>
        ) : visibleFavorites.length === 0 ? (
          <div className="collection-empty">
            <span className="collection-empty-mark" aria-hidden="true">⌕</span>
            <h2>没有符合筛选的收藏</h2>
            <p>当前收藏夹或筛选条件下没有资源，试试清除搜索和筛选。</p>
            <button type="button" onClick={clearFilters}>清除搜索和筛选</button>
          </div>
        ) : (
          <div className="collection-grid">
            {visibleFavorites.map(item => {
              const row = item.row;
              const local = isLocal(row);
              const title = rowTitle(row);
              const watched = store.progress(row);
              const starred = item.folders.includes(DEFAULT_FOLDER);
              const later = item.folders.includes(WATCH_LATER_FOLDER);
              const tags = favoriteMeta(item);
              const nonDefault = item.folders.some(id => id !== DEFAULT_FOLDER);
              return (
                <article key={item.key} className="collection-card" data-missing={item.missing || undefined}>
                  <button
                    type="button"
                    className="collection-thumb"
                    aria-label={`播放 ${title}`}
                    title={title}
                    onClick={() => m.open(row, rows)}
                    onMouseEnter={event => m.hover(row, event.currentTarget)}
                    onMouseLeave={() => m.hover()}
                  >
                    <Cover row={row} />
                  </button>
                  {watched > 0 && <div className="collection-onthumb"><ProgressBar value={watched} label="观看进度" /></div>}
                  <div className="collection-card-body">
                    <h3 className="collection-card-title" title={row.caption || title}>{title}</h3>
                    <p className="collection-card-source">
                      <span className="collection-source" title={row.title || row.peer || undefined}>{sourceLabelOf(row)}</span>
                      {row.message_id !== undefined && <span className="collection-msg">#{row.message_id}</span>}
                      {item.missing && (
                        <span className="collection-badge collection-badge-danger" title={item.missingReason || '资源已不可用'}>已失效</span>
                      )}
                      {local && <span className="collection-badge collection-badge-ok">本地</span>}
                    </p>
                    <p className="collection-card-meta">{metaText(row, watched)}</p>
                    {tags && <p className="collection-card-tags">{tags}</p>}
                    <div className="collection-card-actions">
                      <button type="button" className="collection-primary collection-small" onClick={() => m.open(row, rows)}>
                        {watched > 0 && watched < 1 ? '继续播放' : item.missing ? '尝试播放' : '播放'}
                      </button>
                      <button type="button" className="collection-small" onClick={() => m.download([row])}>下载</button>
                      {local && <button type="button" className="collection-small" onClick={() => m.folder(row)}>目录</button>}
                      <button
                        type="button"
                        className="collection-star"
                        aria-pressed={starred}
                        aria-label={starred ? '取消收藏' : '收藏'}
                        title={starred ? '从默认收藏移除' : '加入默认收藏'}
                        onClick={() => store.toggle(row)}
                      >
                        {starred ? '★' : '☆'}
                      </button>
                      <button
                        type="button"
                        className="collection-small collection-watch"
                        aria-pressed={later}
                        title={later ? '移出稍后观看' : '加入稍后观看'}
                        onClick={() => store.toggleWatchLater(row)}
                      >
                        {later ? '◷ 已稍后' : '◷ 稍后观看'}
                      </button>
                      <details className="collection-folder-pick">
                        <summary title="管理收藏夹">收藏夹</summary>
                        <div className="collection-folder-menu">
                          {store.folders.map(folder => (
                            <label key={folder.id}>
                              <input
                                type="checkbox"
                                checked={item.folders.includes(folder.id)}
                                onChange={() => store.toggleIn(folder.id, row)}
                              />
                              <span>{folder.name}</span>
                            </label>
                          ))}
                        </div>
                      </details>
                      {nonDefault && (
                        <button
                          type="button"
                          className="collection-small collection-danger"
                          title="从所有收藏夹移除（观看历史保留）"
                          onClick={() => store.removeFromAll(row)}
                        >
                          移除
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </>
    );
  }

  function renderHistory() {
    const rows = visibleHistory.map(item => item.row);
    return (
      <>
        <div className="collection-toolbar">
          <label className="collection-field collection-field-search">
            <span className="collection-visually-hidden">搜索观看历史</span>
            <input type="search" placeholder="搜索标题、说明、来源或媒体 ID" value={query} onChange={event => setQuery(event.target.value)} />
          </label>
          <label className="collection-field">
            <span>来源</span>
            <select value={source} onChange={event => setSource(event.target.value)}>
              <option value="all">全部来源</option>
              {sources.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
            </select>
          </label>
          <label className="collection-field">
            <span>类型</span>
            <select value={kind} onChange={event => setKind(event.target.value)}>
              <option value="all">全部类型</option>
              {kinds.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
            </select>
          </label>
          <label className="collection-field">
            <span>状态</span>
            <select value={status} onChange={event => setStatus(event.target.value)}>
              <option value="all">全部状态</option>
              <option value="watching">看到一半</option>
              <option value="done">已看完</option>
            </select>
          </label>
          <label className="collection-field">
            <span>排序</span>
            <select value={sort} onChange={event => setSort(event.target.value)}>
              <option value="recent">最近观看</option>
              <option value="oldest">最早观看</option>
              <option value="progress">进度较多优先</option>
              <option value="title">按名称</option>
            </select>
          </label>
          {hasFilters && <button type="button" className="collection-link" onClick={clearFilters}>清除筛选</button>}
        </div>

        {!store.historyEnabled && (
          <p className="collection-note" role="status">观看历史已关闭：不会新增或更新记录，已有记录仍可查看。重新勾选“记录观看历史”即可恢复。</p>
        )}

        {allHistory.length === 0 ? (
          <div className="collection-empty">
            <span className="collection-empty-mark" aria-hidden="true">◷</span>
            <h2>{store.historyEnabled ? '还没有观看记录' : '观看历史已关闭'}</h2>
            <p>
              {store.historyEnabled
                ? '播放满 10 秒后记录；达到总时长 95% 会标记完成。再次打开同一资源会从上次位置继续播放。'
                : '开启“记录观看历史”后，播放满 10 秒才会记录；达到 95% 会标记完成。'}
            </p>
          </div>
        ) : visibleHistory.length === 0 ? (
          <div className="collection-empty">
            <span className="collection-empty-mark" aria-hidden="true">⌕</span>
            <h2>没有符合筛选的记录</h2>
            <p>当前筛选条件下没有观看记录，试试清除搜索和筛选。</p>
            <button type="button" onClick={clearFilters}>清除搜索和筛选</button>
          </div>
        ) : (
          <div className="collection-grid">
            {visibleHistory.map(item => {
              const row = item.row;
              const local = isLocal(row);
              const title = rowTitle(row);
              const starred = store.favorite(row);
              const later = store.watchLater(row);
              const percent = Math.round(item.progress * 100);
              const detail = item.completed
                ? '已看完'
                : item.duration > 0
                  ? `已看 ${percent}% · 剩余 ${formatClock(Math.max(0, item.duration - item.position))}`
                  : `已看到 ${formatClock(item.position)}`;
              const when = formatWhen(item.at);
              return (
                <article key={item.key} className="collection-card" data-missing={item.missing || undefined}>
                  <button
                    type="button"
                    className="collection-thumb"
                    aria-label={`${item.completed ? '重新播放' : '继续播放'} ${title}`}
                    title={title}
                    onClick={() => m.open(row, rows)}
                    onMouseEnter={event => m.hover(row, event.currentTarget)}
                    onMouseLeave={() => m.hover()}
                  >
                    <Cover row={row} />
                  </button>
                  <div className="collection-onthumb"><ProgressBar value={item.progress} label="观看进度" /></div>
                  <div className="collection-card-body">
                    <h3 className="collection-card-title" title={row.caption || title}>{title}</h3>
                    <p className="collection-card-source">
                      <span className="collection-source" title={row.title || row.peer || undefined}>{sourceLabelOf(row)}</span>
                      {row.message_id !== undefined && <span className="collection-msg">#{row.message_id}</span>}
                      {item.missing && (
                        <span className="collection-badge collection-badge-danger" title={item.missingReason || '资源已不可用'}>已失效</span>
                      )}
                      {local && <span className="collection-badge collection-badge-ok">本地</span>}
                      {item.completed && <span className="collection-badge collection-badge-done">已看完</span>}
                    </p>
                    <p className="collection-card-meta">{metaText(row)}</p>
                    <p className="collection-card-progress-text">
                      <span>{detail}</span>
                      {when && <span className="collection-when">上次观看 {when}</span>}
                    </p>
                    <div className="collection-card-actions">
                      <button type="button" className="collection-primary collection-small" onClick={() => m.open(row, rows)}>
                        {item.completed ? '重新播放' : '继续播放'}
                      </button>
                      <button type="button" className="collection-small" onClick={() => m.download([row])}>下载</button>
                      {local && <button type="button" className="collection-small" onClick={() => m.folder(row)}>目录</button>}
                      <button
                        type="button"
                        className="collection-star"
                        aria-pressed={starred}
                        aria-label={starred ? '取消收藏' : '收藏'}
                        title={starred ? '从默认收藏移除' : '加入默认收藏'}
                        onClick={() => store.toggle(row)}
                      >
                        {starred ? '★' : '☆'}
                      </button>
                      <button
                        type="button"
                        className="collection-small collection-watch"
                        aria-pressed={later}
                        title={later ? '移出稍后观看' : '加入稍后观看'}
                        onClick={() => store.toggleWatchLater(row)}
                      >
                        {later ? '◷ 已稍后' : '◷ 稍后观看'}
                      </button>
                      <button
                        type="button"
                        className="collection-small collection-danger"
                        title="只移除这条观看记录，不影响收藏"
                        onClick={() => store.removeHistory(row)}
                      >
                        移除记录
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </>
    );
  }

  const total = history ? allHistory.length : allFavorites.length;
  const visibleCount = history ? visibleHistory.length : visibleFavorites.length;
  const statusText = !store.ready
    ? `正在读取本地${history ? '观看历史' : '收藏'}…`
    : `${total} 个${history ? '记录' : '资源'}${visibleCount !== total ? ` · 当前显示 ${visibleCount}` : ''}`;

  return (
    <section className="collection" data-history={history || undefined} aria-label={history ? '观看历史' : '我的收藏'}>
      <header className="collection-head">
        <div className="collection-heading">
          <h1 className="collection-title">{history ? '观看历史' : '我的收藏'}</h1>
          <p className="collection-sub" role="status">{statusText}</p>
        </div>
        {history && (
          <div className="collection-head-actions">
            <label className="collection-switch">
              <input
                type="checkbox"
                checked={store.historyEnabled}
                disabled={!store.ready}
                onChange={event => {
                  store.setHistoryEnabled(event.target.checked);
                  setConfirmClear(false);
                }}
              />
              <span>记录观看历史（当前账号）</span>
            </label>
            {confirmClear ? (
              <span className="collection-confirm" role="group" aria-label="确认清除观看历史">
                <span>清除当前账号全部 {allHistory.length} 条观看记录？收藏不受影响。</span>
                <button
                  type="button"
                  className="collection-danger"
                  onClick={() => {
                    store.clearHistory();
                    setConfirmClear(false);
                  }}
                >
                  确认清除
                </button>
                <button type="button" onClick={() => setConfirmClear(false)}>取消</button>
              </span>
            ) : (
              <button type="button" onClick={() => setConfirmClear(true)} disabled={!store.ready || allHistory.length === 0}>
                清除历史
              </button>
            )}
          </div>
        )}
      </header>
      {!history && store.localImportFailed && <p className="collection-note" role="alert">无法完整读取旧版本地收藏，原记录仍保留。下次启动会重试。</p>}
      {store.ready && !store.persistent && (
        <p className="collection-note" role="status">
          本机持久化暂不可用（{store.storageError || '浏览器存储不可用'}）。当前会话内仍可浏览和操作，但关闭应用后可能不会保留。
        </p>
      )}
      {!store.ready ? (
        <div className="collection-empty">
          <p role="status">正在读取本机{history ? '观看历史' : '收藏'}…</p>
        </div>
      ) : history ? (
        renderHistory()
      ) : (
        renderFavorites()
      )}
    </section>
  );
}

export default Collection;
