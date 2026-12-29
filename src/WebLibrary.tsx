import {useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import PreviewDialog, {WebThumb} from './WebPreview';
import {
  WEB_EXPIRED_MESSAGE,
  WEB_PAGE_SIZE,
  WebRequestError,
  formatBytes,
  formatLabel,
  getGroups,
  getMedia,
  isAbortError,
  mediaKind,
  webErrorMessage,
  type WebGroup,
  type WebMediaItem,
} from './web';

const iconProps = {
  viewBox: '0 0 24 24',
  width: 20,
  height: 20,
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
  focusable: false,
};

function RefreshIcon() {
  return <svg {...iconProps} width={15} height={15}>
    <path d="M20 11a8 8 0 0 0-14.3-4.3L4 8"/><path d="M4 4v4h4"/>
    <path d="M4 13a8 8 0 0 0 14.3 4.3L20 16"/><path d="M20 20v-4h-4"/>
  </svg>;
}

function FolderIcon() {
  return <svg {...iconProps}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>;
}

function InboxIcon() {
  return <svg {...iconProps}><path d="M4 13l2.5-7h11L20 13"/><path d="M4 13v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5h-5l-1.5 2h-3L9 13z"/></svg>;
}

function AlertIcon() {
  return <svg {...iconProps}><path d="M12 4l8.5 15h-17L12 4z"/><path d="M12 10v4"/><path d="M12 16.5v.5"/></svg>;
}

const GROUP_COLORS = ['#0d9488', '#2563eb', '#7c3aed', '#db2777', '#ea580c', '#0891b2', '#16a34a', '#475569'];

function groupColor(peer: string) {
  let hash = 0;
  for (let index = 0; index < peer.length; index += 1) hash = (hash * 31 + peer.charCodeAt(index)) >>> 0;
  return GROUP_COLORS[hash % GROUP_COLORS.length];
}

function groupDisplayName(group: WebGroup) {
  return group.name.trim() || group.peer;
}

function groupInitial(group: WebGroup) {
  const text = group.name.trim();
  if (!text) return '群';
  return (Array.from(text)[0] ?? '群').toUpperCase();
}

function StateBlock({kind = 'empty', icon, title, text, actionLabel, onAction}: {
  kind?: 'empty' | 'error';
  icon: ReactNode;
  title: string;
  text: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return <div className={`web-state${kind === 'error' ? ' web-state-error' : ''}`}>
    <span className="web-state-icon" aria-hidden="true">{icon}</span>
    <h3>{title}</h3>
    <p role={kind === 'error' ? 'alert' : undefined}>{text}</p>
    {onAction && <button type="button" className="web-ghost-btn" onClick={onAction}>{actionLabel ?? '重试'}</button>}
  </div>;
}

function TableSkeleton({label}: {label: string}) {
  return <>
    <p className="web-sr" role="status">{label}</p>
    <table className="web-media-table web-media-table-skeleton" aria-hidden="true">
      <thead>
        <tr><th className="col-thumb"/><th className="col-name"/><th className="col-group"/><th className="col-size"/></tr>
      </thead>
      <tbody>
        {[0, 1, 2, 3].map(index => <tr key={index} className="web-media-row web-skel-row">
          <td className="col-thumb"><span className="web-skel web-skel-thumb"/></td>
          <td className="col-name"><span className="web-skel web-skel-line"/></td>
          <td className="col-group"><span className="web-skel web-skel-line web-skel-short"/></td>
          <td className="col-size"><span className="web-skel web-skel-line web-skel-size"/></td>
        </tr>)}
      </tbody>
    </table>
  </>;
}

const LOAD_AHEAD_PX = 520;
const FOREGROUND_CHECK_MS = 15000;

function validWebRow(item: WebMediaItem | null | undefined): item is WebMediaItem {
  return item !== null && item !== undefined && typeof item.id === 'number' && Number.isSafeInteger(item.id) && item.id > 0;
}

function dedupeWebRows(items: WebMediaItem[]): WebMediaItem[] {
  const seen = new Set<number>();
  const result: WebMediaItem[] = [];
  for (const item of items) {
    if (!validWebRow(item) || seen.has(item.id)) continue;
    seen.add(item.id);
    result.push(item);
  }
  return result;
}

type LoadMode = 'initial' | 'quiet' | 'manual';

/** 已下载媒体库：全部/分群组筛选、紧凑表格、接近底部自动追加加载与图片/视频预览。 */
export default function WebLibrary({token, onExpire}: {token: string; onExpire: (message: string) => void}) {
  const [mode, setMode] = useState<'all' | 'groups'>('all');
  const [selectedPeer, setSelectedPeer] = useState('');
  const [groups, setGroups] = useState<WebGroup[] | undefined>();
  const [groupsLoading, setGroupsLoading] = useState(true);
  const [groupsError, setGroupsError] = useState('');
  const [rows, setRows] = useState<WebMediaItem[] | undefined>();
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState('');
  const [hasMore, setHasMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [preview, setPreview] = useState<WebMediaItem | null>(null);

  const mounted = useRef(true);
  const expireRef = useRef(onExpire);
  expireRef.current = onExpire;
  const rowsRef = useRef<WebMediaItem[] | undefined>(undefined);
  const hasMoreRef = useRef(false);
  const moreErrorRef = useRef('');
  const moreSeqRef = useRef(0);
  const moreInflightRef = useRef(0);
  const moreAbortRef = useRef<AbortController | null>(null);
  const listSeq = useRef(0);
  const listAbort = useRef<AbortController | null>(null);
  const listLoadingRef = useRef(true);
  const activeKeyRef = useRef('');
  const groupsSeqRef = useRef(0);
  const groupsInflightRef = useRef(0);
  const groupsAbortRef = useRef<AbortController | null>(null);
  const refreshSeqRef = useRef(0);
  const refreshInflightRef = useRef(0);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const manualBusyRef = useRef(false);
  const tableRef = useRef<HTMLTableElement>(null);
  const anchorRef = useRef<{id: number; top: number} | null>(null);
  const autoCheckRef = useRef<() => void>(() => {});
  const quietRefreshRef = useRef<() => void>(() => {});

  const peerParam = mode === 'groups' ? selectedPeer : '';
  const canList = mode === 'all' || selectedPeer !== '';
  const queryKey = `${token}\n${canList ? '1' : '0'}\n${peerParam}`;

  function applyHasMore(value: boolean) {
    hasMoreRef.current = value;
    if (mounted.current) setHasMore(value);
  }

  function commitRows(next: WebMediaItem[] | undefined) {
    rowsRef.current = next;
    if (mounted.current) setRows(next);
  }

  function setListBusy(value: boolean) {
    listLoadingRef.current = value;
    if (mounted.current) setListLoading(value);
  }

  async function fetchGroups(kind: LoadMode): Promise<void> {
    if (!mounted.current) return;
    if (kind === 'quiet' && document.visibilityState === 'hidden') return;
    if (kind !== 'initial' && groupsInflightRef.current !== 0) return;
    const seq = ++groupsSeqRef.current;
    groupsInflightRef.current = seq;
    const controller = new AbortController();
    groupsAbortRef.current?.abort();
    groupsAbortRef.current = controller;
    if (kind === 'initial' && mounted.current) {
      setGroupsLoading(true);
      setGroupsError('');
    } else if (kind === 'manual' && mounted.current) {
      setGroupsError('');
    }
    try {
      const next = await getGroups(token, controller.signal);
      if (!mounted.current || seq !== groupsSeqRef.current || controller.signal.aborted) return;
      setGroups(next);
      setGroupsError('');
    } catch (caught) {
      if (!mounted.current || seq !== groupsSeqRef.current || controller.signal.aborted || isAbortError(caught)) return;
      if (caught instanceof WebRequestError && caught.status === 401) {
        expireRef.current(WEB_EXPIRED_MESSAGE);
        return;
      }
      if (kind !== 'quiet') setGroupsError(webErrorMessage(caught));
    } finally {
      if (groupsAbortRef.current === controller) groupsAbortRef.current = null;
      if (groupsInflightRef.current === seq) {
        groupsInflightRef.current = 0;
        if (kind === 'initial' && mounted.current) setGroupsLoading(false);
      }
    }
  }

  function captureScrollAnchor() {
    if (window.scrollY <= 0) return;
    const table = tableRef.current;
    if (!table) return;
    const nodes = Array.from(table.querySelectorAll<HTMLTableRowElement>('tbody tr[data-media-id]'));
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom > 0) {
        const id = Number(node.dataset.mediaId);
        if (Number.isSafeInteger(id) && id > 0) anchorRef.current = {id, top: rect.top};
        break;
      }
    }
  }

  function mergeQuietRows(items: WebMediaItem[]) {
    const current = rowsRef.current;
    const deduped = dedupeWebRows(items).slice(0, WEB_PAGE_SIZE);
    if (current === undefined || current.length === 0) {
      commitRows(deduped);
      applyHasMore(items.length >= WEB_PAGE_SIZE && deduped.length > 0);
      return;
    }
    const seen = new Set(current.map(item => item.id));
    const added = deduped.filter(item => !seen.has(item.id));
    if (added.length === 0) return;
    captureScrollAnchor();
    commitRows([...added, ...current]);
  }

  async function refreshList(kind: 'quiet' | 'manual'): Promise<void> {
    if (!mounted.current || !canList) return;
    if (kind === 'quiet' && document.visibilityState === 'hidden') return;
    if (listLoadingRef.current || moreInflightRef.current !== 0) return;
    if (kind === 'quiet' && refreshInflightRef.current !== 0) return;
    const key = queryKey;
    if (!key || key !== activeKeyRef.current) return;
    const listId = listSeq.current;
    const seq = ++refreshSeqRef.current;
    refreshInflightRef.current = seq;
    const controller = new AbortController();
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = controller;
    if (kind === 'manual') {
      moreErrorRef.current = '';
      if (mounted.current) setMoreError('');
    }
    try {
      const items = await getMedia(token, {before: 0, peer: peerParam || undefined}, controller.signal);
      if (!mounted.current || listId !== listSeq.current || seq !== refreshInflightRef.current || controller.signal.aborted || key !== activeKeyRef.current) return;
      mergeQuietRows(items);
      if (mounted.current) setListError('');
    } catch (caught) {
      if (!mounted.current || listId !== listSeq.current || seq !== refreshInflightRef.current || controller.signal.aborted || isAbortError(caught)) return;
      if (caught instanceof WebRequestError && caught.status === 401) {
        expireRef.current(WEB_EXPIRED_MESSAGE);
        return;
      }
      if (kind !== 'quiet') setListError(webErrorMessage(caught));
    } finally {
      if (refreshAbortRef.current === controller) refreshAbortRef.current = null;
      if (refreshInflightRef.current === seq) refreshInflightRef.current = 0;
    }
  }

  async function loadMore(): Promise<void> {
    if (!mounted.current) return;
    if (listLoadingRef.current || moreInflightRef.current !== 0 || refreshInflightRef.current !== 0) return;
    if (!hasMoreRef.current || moreErrorRef.current) return;
    const key = queryKey;
    if (!key || key !== activeKeyRef.current) return;
    const current = rowsRef.current;
    if (!current || current.length === 0) return;
    const before = current[current.length - 1]?.id;
    if (!before || !Number.isSafeInteger(before) || before <= 0) {
      applyHasMore(false);
      return;
    }
    const listId = listSeq.current;
    const seq = ++moreSeqRef.current;
    moreInflightRef.current = seq;
    const controller = new AbortController();
    moreAbortRef.current?.abort();
    moreAbortRef.current = controller;
    if (mounted.current) {
      setLoadingMore(true);
      setMoreError('');
    }
    try {
      const next = await getMedia(token, {before, peer: peerParam || undefined}, controller.signal);
      if (!mounted.current || listId !== listSeq.current || seq !== moreInflightRef.current || controller.signal.aborted || key !== activeKeyRef.current) return;
      const latest = rowsRef.current ?? [];
      const seen = new Set(latest.map(item => item.id));
      const added: WebMediaItem[] = [];
      for (const item of next) {
        if (!validWebRow(item)) continue;
        if (item.id >= before) continue;
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        added.push(item);
      }
      if (added.length === 0) {
        applyHasMore(false);
        return;
      }
      const merged = [...latest, ...added];
      const nextCursor = merged[merged.length - 1]?.id ?? 0;
      const progressed = nextCursor > 0 && nextCursor < before;
      commitRows(merged);
      applyHasMore(next.length >= WEB_PAGE_SIZE && progressed);
    } catch (caught) {
      if (!mounted.current || listId !== listSeq.current || seq !== moreInflightRef.current || controller.signal.aborted || isAbortError(caught)) return;
      if (caught instanceof WebRequestError && caught.status === 401) {
        expireRef.current(WEB_EXPIRED_MESSAGE);
        return;
      }
      const message = webErrorMessage(caught);
      moreErrorRef.current = message;
      if (mounted.current) setMoreError(message);
    } finally {
      if (moreAbortRef.current === controller) moreAbortRef.current = null;
      if (moreInflightRef.current === seq) {
        moreInflightRef.current = 0;
        if (mounted.current) setLoadingMore(false);
      }
    }
  }

  function retryMore() {
    if (loadingMore || listLoading) return;
    moreErrorRef.current = '';
    setMoreError('');
    void loadMore();
  }

  function retryGroups() {
    void fetchGroups('manual');
  }

  async function manualRefresh(): Promise<void> {
    if (!mounted.current || manualBusyRef.current) return;
    if (listLoadingRef.current || moreInflightRef.current !== 0) return;
    manualBusyRef.current = true;
    setRefreshing(true);
    try {
      await Promise.all([fetchGroups('manual'), refreshList('manual')]);
    } finally {
      manualBusyRef.current = false;
      if (mounted.current) setRefreshing(false);
    }
  }

  quietRefreshRef.current = () => {
    if (!mounted.current || document.visibilityState !== 'visible') return;
    void fetchGroups('quiet');
    void refreshList('quiet');
  };

  function autoCheck() {
    if (!mounted.current || !canList) return;
    if (listLoadingRef.current || moreInflightRef.current !== 0 || refreshInflightRef.current !== 0) return;
    if (!hasMoreRef.current || moreErrorRef.current) return;
    if (!rows || rows.length === 0) return;
    if (queryKey !== activeKeyRef.current) return;
    const doc = document.documentElement;
    const height = Math.max(doc.scrollHeight, document.body ? document.body.scrollHeight : 0);
    const bottom = window.scrollY + window.innerHeight;
    if (height - bottom <= LOAD_AHEAD_PX) {
      void loadMore();
    }
  }
  autoCheckRef.current = autoCheck;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      groupsSeqRef.current += 1;
      groupsAbortRef.current?.abort();
      groupsAbortRef.current = null;
      groupsInflightRef.current = 0;
      listSeq.current += 1;
      listAbort.current?.abort();
      listAbort.current = null;
      moreSeqRef.current += 1;
      moreInflightRef.current = 0;
      moreAbortRef.current?.abort();
      moreAbortRef.current = null;
      refreshSeqRef.current += 1;
      refreshInflightRef.current = 0;
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    setGroups(undefined);
    setGroupsError('');
    setGroupsLoading(true);
    void fetchGroups('initial');
    return () => {
      groupsSeqRef.current += 1;
      groupsAbortRef.current?.abort();
      groupsAbortRef.current = null;
      groupsInflightRef.current = 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  useEffect(() => {
    if (mode !== 'groups' || !groups) return;
    if (groups.length === 0) {
      if (selectedPeer) setSelectedPeer('');
      return;
    }
    if (!groups.some(group => group.peer === selectedPeer)) setSelectedPeer(groups[0].peer);
  }, [mode, groups, selectedPeer]);

  useEffect(() => {
    const id = ++listSeq.current;
    moreSeqRef.current += 1;
    moreInflightRef.current = 0;
    moreAbortRef.current?.abort();
    moreAbortRef.current = null;
    refreshSeqRef.current += 1;
    refreshInflightRef.current = 0;
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
    listAbort.current?.abort();
    listAbort.current = null;
    moreErrorRef.current = '';
    anchorRef.current = null;
    if (mounted.current) {
      setLoadingMore(false);
      setMoreError('');
    }
    if (!canList) {
      activeKeyRef.current = '';
      applyHasMore(false);
      commitRows(undefined);
      setListBusy(false);
      if (mounted.current) setListError('');
      return;
    }
    activeKeyRef.current = queryKey;
    applyHasMore(false);
    commitRows(undefined);
    setListBusy(true);
    if (mounted.current) setListError('');
    const controller = new AbortController();
    listAbort.current = controller;
    void (async () => {
      try {
        const items = await getMedia(token, {before: 0, peer: peerParam || undefined}, controller.signal);
        if (!mounted.current || id !== listSeq.current || controller.signal.aborted) return;
        const deduped = dedupeWebRows(items).slice(0, WEB_PAGE_SIZE);
        commitRows(deduped);
        applyHasMore(items.length >= WEB_PAGE_SIZE && deduped.length > 0);
        setListError('');
      } catch (caught) {
        if (!mounted.current || id !== listSeq.current || controller.signal.aborted || isAbortError(caught)) return;
        if (caught instanceof WebRequestError && caught.status === 401) {
          expireRef.current(WEB_EXPIRED_MESSAGE);
          return;
        }
        setListError(webErrorMessage(caught));
      } finally {
        if (mounted.current && id === listSeq.current) setListBusy(false);
      }
    })();
    return () => {
      controller.abort();
      if (listAbort.current === controller) listAbort.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, canList, peerParam]);

  useEffect(() => {
    autoCheckRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, hasMore, listLoading, loadingMore, moreError, canList, peerParam, mode, token]);

  useEffect(() => {
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        autoCheckRef.current();
      });
    };
    window.addEventListener('scroll', schedule, {passive: true});
    window.addEventListener('resize', schedule);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, []);

  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === 'visible') quietRefreshRef.current();
    };
    const timer = window.setInterval(tick, FOREGROUND_CHECK_MS);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('focus', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('focus', tick);
    };
  }, [token]);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    anchorRef.current = null;
    const table = tableRef.current;
    if (!table) return;
    const node = table.querySelector<HTMLTableRowElement>(`tbody tr[data-media-id="${anchor.id}"]`);
    if (!node) return;
    const delta = node.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) > 0.5) window.scrollBy(0, delta);
  }, [rows]);

  const groupNames = useMemo(() => new Map((groups ?? []).map(group => [group.peer, group.name])), [groups]);
  function groupNameOf(peer: string) {
    const name = groupNames.get(peer);
    return name && name.trim() ? name : peer || '未知群组';
  }

  const busy = refreshing || listLoading || groupsLoading;

  let content: ReactNode;
  if (mode === 'groups' && groups === undefined && groupsLoading) {
    content = <TableSkeleton label="正在读取已下载群组…"/>;
  } else if (mode === 'groups' && groups === undefined && groupsError) {
    content = <StateBlock
      kind="error"
      icon={<FolderIcon/>}
      title="无法读取已下载群组"
      text={`${groupsError} 请确认桌面端 Web 访问仍在运行后重试。`}
      onAction={retryGroups}
    />;
  } else if (mode === 'groups' && groups !== undefined && groups.length === 0) {
    content = <StateBlock
      icon={<FolderIcon/>}
      title="还没有已下载的群组"
      text="桌面端完成下载后，所属群组会出现在这里；也可以切回「全部」查看媒体库。"
    />;
  } else if (!canList) {
    content = <TableSkeleton label="正在读取媒体库…"/>;
  } else if (listLoading && rows === undefined) {
    content = <TableSkeleton label="正在读取媒体库…"/>;
  } else if (listError && rows === undefined) {
    content = <StateBlock
      kind="error"
      icon={<AlertIcon/>}
      title="媒体库读取失败"
      text={listError}
      onAction={() => void manualRefresh()}
    />;
  } else if (rows && rows.length === 0) {
    content = mode === 'groups'
      ? <StateBlock icon={<InboxIcon/>} title="该群组暂无已下载媒体" text="换一个群组，或切回「全部」查看其他已下载媒体。"/>
      : <StateBlock icon={<InboxIcon/>} title="媒体库为空" text="桌面端完成下载后，图片和视频会出现在这里。"/>;
  } else if (rows) {
    content = <div>
      <table className="web-media-table" ref={tableRef}>
        <caption className="web-sr">已下载媒体，按最新下载优先排列</caption>
        <thead>
          <tr>
            <th scope="col" className="col-thumb"><span className="web-sr">预览</span></th>
            <th scope="col" className="col-name">文件名</th>
            <th scope="col" className="col-group">群组</th>
            <th scope="col" className="col-size">大小</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const kind = mediaKind(row.format);
            const previewable = kind === 'image' || kind === 'video';
            const groupName = groupNameOf(row.peer);
            return <tr
              key={row.id}
              data-media-id={row.id}
              className={`web-media-row${previewable ? ' is-clickable' : ''}`}
              style={index < 6 ? {animationDelay: `${index * 18}ms`} : undefined}
              onClick={previewable ? () => setPreview(row) : undefined}
            >
              <td className="col-thumb">
                {previewable
                  ? <button
                    type="button"
                    className="web-thumb"
                    aria-label={`预览${kind === 'video' ? '视频' : '图片'}：${row.name}`}
                    title="点击预览"
                    onClick={event => {
                      event.stopPropagation();
                      setPreview(row);
                    }}
                  ><WebThumb token={token} row={row} onExpire={onExpire}/></button>
                  : <span className="web-thumb web-thumb-static" aria-hidden="true"><WebThumb token={token} row={row} onExpire={onExpire}/></span>}
              </td>
              <td className="col-name">
                <span className="web-name-line">
                  <span className="web-media-name" title={row.name}>{row.name}</span>
                  <span className={`web-fmt${kind === 'video' ? ' web-fmt-video' : ''}`}>{formatLabel(row.format)}</span>
                </span>
              </td>
              <td className="col-group"><span className="web-group-name" title={groupName}>{groupName}</span></td>
              <td className="col-size">{formatBytes(row.bytes)}</td>
            </tr>;
          })}
        </tbody>
      </table>
      {moreError && <div role="alert" className="web-alert web-inline-alert">
        <span>加载更多失败：{moreError} 已加载 {rows.length} 项已保留。</span>
        <button type="button" className="web-link-btn" disabled={loadingMore || listLoading} onClick={retryMore}>{loadingMore ? '重试中…' : '重试加载更多'}</button>
      </div>}
      <div className="web-table-foot">
        {moreError
          ? <span className="web-end-note">已加载 {rows.length} 项 · 加载更多待重试</span>
          : loadingMore
            ? <span className="web-end-note" role="status">正在加载更多…</span>
            : hasMore
              ? <span className="web-end-note">已加载 {rows.length} 项 · 继续向下滚动自动加载更多</span>
              : <span className="web-end-note">已加载全部 {rows.length} 项</span>}
      </div>
    </div>;
  } else {
    content = null;
  }

  const showGroupStrip = mode === 'groups' && groups !== undefined && groups.length > 0;

  return <section className="web-block web-library" aria-labelledby="web-library-title">
    <div className="web-library-head">
      <div className="web-library-title">
        <h2 id="web-library-title">媒体库</h2>
        <p>桌面端已完成下载的图片与视频；点击缩略图或所在行即可预览。</p>
      </div>
      <div className="web-library-tools">
        {rows !== undefined && <span className="web-media-count">已加载 {rows.length} 项</span>}
        <button type="button" className="web-ghost-btn" disabled={busy || loadingMore} onClick={() => void manualRefresh()}>
          <RefreshIcon/>{busy ? '读取中…' : '刷新'}
        </button>
      </div>
    </div>

    <div className="web-toolbar">
      <div className="web-seg" role="group" aria-label="媒体库范围">
        <button type="button" aria-pressed={mode === 'all'} onClick={() => setMode('all')}>全部</button>
        <button type="button" aria-pressed={mode === 'groups'} onClick={() => setMode('groups')}>分群组</button>
      </div>
      <span className="web-toolbar-hint">最新下载优先 · 接近底部自动加载</span>
    </div>

    {showGroupStrip && groups && <div className="web-groups" role="group" aria-label="选择已下载群组">
      {groups.map(group => {
        const pressed = group.peer === selectedPeer;
        const label = groupDisplayName(group);
        return <button
          key={group.peer}
          type="button"
          className="web-group-chip"
          aria-pressed={pressed}
          title={groupNameOf(group.peer)}
          onClick={() => setSelectedPeer(group.peer)}
        >
          <span className="web-group-avatar" style={{backgroundColor: groupColor(group.peer)}} aria-hidden="true">{groupInitial(group)}</span>
          <span className="web-group-name">{label}</span>
          <span className="web-group-count">{group.count} 项</span>
          {pressed && <svg className="web-group-check" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>}
        </button>;
      })}
    </div>}

    {mode === 'groups' && groups !== undefined && groups.length > 0 && groupsError && (
      <div role="alert" className="web-alert web-inline-alert">
        <span>群组列表刷新失败：{groupsError} 当前显示上一次读取的结果。</span>
        <button type="button" className="web-link-btn" disabled={groupsLoading} onClick={retryGroups}>{groupsLoading ? '重试中…' : '重试'}</button>
      </div>
    )}

    {mode === 'all' && groupsError && (
      <div role="alert" className="web-alert web-inline-alert">
        <span>{groups === undefined
          ? `群组名称无法读取（${groupsError}），表格中暂时显示群组 ID。`
          : `群组名称刷新失败：${groupsError} 表格中的群组名称可能不是最新。`}</span>
        <button type="button" className="web-link-btn" disabled={groupsLoading} onClick={retryGroups}>{groupsLoading ? '重试中…' : '重试'}</button>
      </div>
    )}

    {listError && rows !== undefined && (
      <div role="alert" className="web-alert web-inline-alert">
        <span>刷新媒体库失败：{listError} 当前显示已加载内容。</span>
        <button type="button" className="web-link-btn" disabled={busy || loadingMore} onClick={() => void manualRefresh()}>{busy ? '重试中…' : '重试'}</button>
      </div>
    )}

    {content}

    {preview && <PreviewDialog
      key={preview.id}
      token={token}
      row={preview}
      groupName={groupNameOf(preview.peer)}
      onClose={() => setPreview(null)}
      onExpire={onExpire}
    />}
  </section>;
}
