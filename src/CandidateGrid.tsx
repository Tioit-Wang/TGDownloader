import {BlockedMedia,type MediaBlocks} from './BlockedMedia';
import OnlineDuplicates from './OnlineDuplicates';
import {messageLink} from './duplicateMatching';
import {byDay} from './feedDays';
import {Fragment, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent} from 'react';
import {type Preview, type Row, type Variant} from './desktop';
import {formatBytes} from './queue';
import {useMedia} from './mediaContext';
import Cover from './Cover';
import {CatalogStatus} from './CatalogStatus';
import {VersionPanel} from './VersionPanel';
import {Icon, kindIcon} from './CandidateIcons';
import {ContextMenu, MoreFilters, type MenuEntry} from './CandidateMenu';
import {useCrossCheck} from './crossCheckContext';
import {
  MAX_COLS, MAX_SELECTION, MIN_COLS, createItem, dateText, defaultFilter, durationText, extraFilterCount, filterChips,
  isCandidate, kindLabels, kinds, keyOf, loadPosition, loadView, matchesFilter, orientationOptions, qualityOptions,
  qualityText, savePosition, saveView, sortItems, sortOptions, statusOptions, timeOptions,
  type CandidateFilter, type CandidateItem, type Position, type SortKey, type ViewState,
} from './candidateModel';
import {forDownloadSize} from './quality';
import './Candidate.css';
import FeedFilters, {type Feed} from './FeedFilters';
import {useFeedWater,type Water} from './feedWater';
import {useSearchCovers} from './useSearchCovers';
import {useReadingPosition} from './useReadingPosition';
import type {GridReading} from './readingBridge';

const MIN_CARD = 96;
const GRID_GAP = 12;
const MAX_ROWS_DIALOG = 200;

function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
    const style = getComputedStyle(p);
    if (/(auto|scroll|overlay)/.test(style.overflowY) && p.scrollHeight > p.clientHeight + 1) return p;
  }
  return null;
}
function viewportTopOf(el: HTMLElement): number {
  const scroller = scrollerOf(el);
  return scroller ? scroller.getBoundingClientRect().top : 0;
}
function scrollTopOf(el: HTMLElement): number {
  const scroller = scrollerOf(el);
  return scroller ? scroller.scrollTop : window.scrollY;
}
function scrollByPx(el: HTMLElement, dy: number): void {
  if (!dy) return;
  const scroller = scrollerOf(el);
  if (scroller) scroller.scrollBy(0, dy);
  else window.scrollBy(0, dy);
}
function slotByKey(root: HTMLElement, key: string): HTMLElement | null {
  const slots = root.querySelectorAll<HTMLElement>('.candidate-slot');
  for (const slot of slots) if (slot.dataset.key === key) return slot;
  return null;
}
function measureAnchor(root: HTMLElement): Position | undefined {
  const top = viewportTopOf(root);
  const slots = root.querySelectorAll<HTMLElement>('.candidate-slot');
  for (const slot of slots) {
    const rect = slot.getBoundingClientRect();
    if (rect.bottom > top + 4) {
      const key = slot.dataset.key;
      return key ? {key, offset: rect.top - top} : undefined;
    }
  }
  return undefined;
}

function variantLabel(v: Variant): string {
  const quality = v.width > 0 && v.height > 0 ? qualityText(Math.min(v.width, v.height)) : '';
  const parts = [quality || (v.codec ? v.codec.toUpperCase() : '版本'), formatBytes(v.size)];
  if (quality && v.codec) parts.push(v.codec.toUpperCase());
  return parts.join(' · ');
}

function downloadSizeOf(item: CandidateItem): number {
  try {
    const size = forDownloadSize(item.row);
    return size > 0 ? size : item.size;
  } catch {
    return item.size;
  }
}

type Props = {blocks?:MediaBlocks;reading?:GridReading;onWater?:(value:Water)=>void; category?:string; result: Preview; busy: boolean; enqueue: (indices: number[]) => Promise<void|import('./desktop').EnqueueResult>; proxy: string; group?: boolean; scope?: string; onQuery?: (query:string,sorted:boolean)=>void; localOnly?:boolean; onLocate?:(row:Row)=>void; cacheOnly?:boolean; feed?:Feed;searchCovers?:{key:string;rows:import('./ResourceSearch').SearchRow[]}};

export default function CandidateGrid({blocks,reading,onWater, category, result, busy, enqueue, group, scope: feedScope, onQuery, localOnly=false, onLocate, cacheOnly, feed,searchCovers}: Props) {
  const media = useMedia();
  const crossCheck=useCrossCheck();
  const scope = feedScope ?? JSON.stringify(['links', media.scope, result.rows.map(r=>[r.peer,r.message_id])]);
  const [view, setView] = useState<ViewState>(() => loadView(scope));
  const [fitCols, setFitCols] = useState(view.cols);
  const [menu, setMenu] = useState<{x: number; y: number; key: string; bulk: boolean} | null>(null);
  const [more, setMore] = useState<{anchor: HTMLElement} | null>(null);
  const [confirmKeys, setConfirmKeys] = useState<string[] | null>(null);
  const [failure, setFailure] = useState('');
  const [copyNotice, notifyCopy] = useState('');
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  async function copyLink(link: string) {
    let message = '消息链接已复制';
    try { await navigator.clipboard.writeText(link); }
    catch { message = '复制失败，请检查剪贴板权限'; }
    window.clearTimeout(copyTimer.current);
    notifyCopy(message);
    copyTimer.current = window.setTimeout(() => notifyCopy(''), 2400);
  }
  const [resetTick, setResetTick] = useState(0);

  const rootRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const submitting = useRef(false);
  const scopeRef = useRef(scope);
  const mediaRef = useRef(media);
  mediaRef.current = media;
  const anchorRef = useRef<Position | undefined>(undefined);
  const readyRef = useRef(false);
  const restoredRef = useRef(false);
  const prevSigRef = useRef('');
  const lastResetRef = useRef(0);
  const anchorIndexRef = useRef<{key: string; index: number} | null>(null);
  const hoverRef = useRef<string | null>(null);

  const feedActive = !localOnly && !!feed;
  const feedIndexed = feedActive && !!feed?.settings?.status;
  const activeSort: SortKey = feedIndexed ? 'default' : view.sort;
  const [filterEdited,setFilterEdited]=useState(false);
  const temporary=feed?.locating&&!filterEdited;
  const baseFilter = localOnly||temporary ? defaultFilter : reading && ['local','remote'].includes(view.filter.status)
    ? {...view.filter,status:'any' as const} : view.filter;
  const filter = feedActive ? {...baseFilter, kind: 'all' as const} : baseFilter;
  useLayoutEffect(()=>{
    if(reading?.jump.top)setView(v=>v.sort==='default'?v:{...v,sort:'default'});
  },[reading?.jump]);
  const searching = activeSort !== 'default' || (Object.keys(defaultFilter) as (keyof CandidateFilter)[]).some(k => filter[k] !== defaultFilter[k]);
  const query = searching ? JSON.stringify([activeSort, filter]) : '';
  useEffect(() => { onQuery?.(query,activeSort!=='default'); }, [onQuery, query,activeSort]);

  /* Persist per-scope view state. This effect runs before the scope reset effect below. */
  useEffect(() => {
    if (scopeRef.current !== scope) return;
    saveView(scope, view);
  }, [scope, view]);

  useEffect(() => {
    if (scopeRef.current === scope) return;
    scopeRef.current = scope;
    if (hoverRef.current !== null) {
      hoverRef.current = null;
      try { mediaRef.current.hover(); } catch { /* ignore */ }
    }
    const next = loadView(scope);
    setView(next);
    setFitCols(next.cols);
    setSelected(new Set());
    setMenu(null);
    setMore(null);
    setConfirmKeys(null);
    setFailure('');
    readyRef.current = false;
    restoredRef.current = false;
    prevSigRef.current = '';
    anchorRef.current = undefined;
    anchorIndexRef.current = null;
    hoverRef.current = null;
  }, [scope]);

  useEffect(() => () => { mediaRef.current.hover(); }, []);

  /* Build decorated candidates from the untouched result rows; index stays the original
     result.rows index so enqueue() and pagination remain valid under any filter or sort. */
  const now = Math.floor(Date.now() / 1000);
  const items: CandidateItem[] = [];
  const skipped: Row[] = [];
  const usedKeys = new Map<string, number>();
  result.rows.forEach((row, index) => {
    if (row.reason) {
      skipped.push(row);
      return;
    }
    if (!isCandidate(row)) return;
    const base = keyOf(row);
    const seen = usedKeys.get(base) ?? 0;
    usedKeys.set(base, seen + 1);
    const key = seen === 0 ? base : `${base}#${seen}`;
    items.push(createItem(row, index, key, {
      favorite: media.favorite(row),
      progress: media.progress(row),
      local: media.local(row),
    }));
  });

  const counts: Record<'all' | CandidateItem['kind'], number> = {all: items.length, video: 0, image: 0, gif: 0, audio: 0, file: 0};
  for (const item of items) counts[item.kind] += 1;

  const ordered = localOnly ? items : sortItems(items.filter(item => matchesFilter(item, filter, now)), activeSort);
  const grouped = feedActive && !!feed?.grouped;
  const {visible, headings} = byDay(ordered, grouped, now);
  const sig = (grouped ? 'days:' : 'sequence:') + visible.map(item => item.key).join('\u0001');
  useEffect(() => {
    const key = hoverRef.current;
    if (key === null || visible.some(item => item.key === key)) return;
    stopHover();
  }, [sig]); // eslint-disable-line react-hooks/exhaustive-deps
  const downloadSizes = new Map<string, number>();
  const downloadBytes = (item: CandidateItem): number => {
    let size = downloadSizes.get(item.key);
    if (size === undefined) {
      // Link tickets already lock a version after the server-side size/format check.
      size = group ? downloadSizeOf(item) : item.size;
      downloadSizes.set(item.key, size);
    }
    return size;
  };
  // A link preview is mounted per ticket. Select its entire eligible album, not just the visible page.
  const [selected, setSelected] = useState<Set<string>>(() => new Set(
    group || !result.ticket ? [] : items.filter(item => !item.row.downloadBlocked).map(item => item.key)
  ));
  const selectable = visible.filter(item => !item.row.downloadBlocked);
  const chosen = items.filter(item => !item.row.downloadBlocked && selected.has(item.key));
  const chosenBytes = chosen.reduce((sum, item) => sum + downloadBytes(item), 0);
  const visibleBytes = visible.reduce((sum, item) => sum + item.size, 0);
  const selectedHere = selectable.reduce((n, item) => n + Number(selected.has(item.key)), 0);
  const allVisibleSelected = selectable.length > 0 && selectedHere === selectable.length;
  const capacity = MAX_SELECTION - selected.size + selectedHere;
  const invertOverflow = selectable.length - selectedHere > capacity;
  const invertHint = invertOverflow ? `反选后超过 ${MAX_SELECTION} 项，请缩小筛选范围` : '反选当前筛选中已加载的可下载资源（Ctrl+I）';
  const selectionFull = selected.size >= MAX_SELECTION;
  const allChosenFavorite = chosen.length > 0 && chosen.every(item => item.favorite);
  const canDownload = !localOnly && (group || !!result.ticket);
  const chips = [
    ...(filter.kind !== 'all' ? [{id: 'kind', label: `分类 ${kindLabels[filter.kind]}`, patch: {kind: 'all' as const}}] : []),
    ...filterChips(filter),
  ];
  const moreCount = extraFilterCount(filter);
  const effectiveCols = Math.max(1, Math.min(view.cols, fitCols));
  const confirmItems = confirmKeys ? confirmKeys.map(key => items.find(item => item.key === key)).filter((item): item is CandidateItem => !!item && !item.row.downloadBlocked) : [];
  const confirmBytes = confirmItems.reduce((sum, item) => sum + downloadBytes(item), 0);
  const menuItem = menu ? items.find(item => item.key === menu.key) : undefined;

  /* Drop selections whose rows disappeared after a refresh. */
  useEffect(() => {
    setSelected(prev => {
      if (!prev.size) return prev;
      const keys = new Set(items.filter(item => !item.row.downloadBlocked).map(item => item.key));
      let changed = false;
      const next = new Set<string>();
      for (const key of prev) {
        if (keys.has(key)) next.add(key);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [result]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (menu && !items.some(item => item.key === menu.key)) setMenu(null);
  }, [menu, result]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (confirmKeys === null) return;
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, [confirmKeys]);

  /* Fit 3–8 requested columns down to the available width without breaking the chosen value. */
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const width = root.clientWidth;
      if (width <= 0) return;
      const fit = Math.max(1, Math.floor((width + GRID_GAP) / (MIN_CARD + GRID_GAP)));
      setFitCols(Math.min(view.cols, fit));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(root);
    return () => observer.disconnect();
  }, [view.cols, view.layout]);

  useReadingPosition(rootRef,reading,JSON.stringify([sig,effectiveCols,view.layout,view.pure,query]));
  // A head refresh or lower-page read can still be pending when the user
  // reaches the upper edge. Honour that scroll once the cursor is available.
  const approachingHead=useRef(false);
  const newer=useRef(feed?.newer);
  newer.current=feed?.newer;
  useEffect(()=>{
    if(!reading?.jump.highlight)approachingHead.current=false;
    if(approachingHead.current&&feed?.newer){approachingHead.current=false;feed.newer()}
  },[feed?.newer,reading?.jump]);
  useEffect(()=>{
    const host=rootRef.current?.closest('main');
    if(!host||!feed?.locating||!reading?.jump.highlight)return;
    const doc=getComputedStyle(host).overflowY==='visible';
    const scroller=doc?window:host;
    const offset=()=>doc?-host.getBoundingClientRect().top:host.scrollTop;
    let last=offset();
    const scroll=()=>{
      const top=offset();
      approachingHead.current=top<last&&top<(doc?innerHeight:host.clientHeight)*1.5;
      if(approachingHead.current&&newer.current){approachingHead.current=false;newer.current()}
      last=top;
    };
    scroller.addEventListener('scroll',scroll,{passive:true});
    return ()=>scroller.removeEventListener('scroll',scroll);
  },[feed?.locating,reading?.jump]);
  /* Restore the per-scope anchor once, keep the visible row pinned when new pages/items
     arrive above, and jump back to the top of the grid when filters/sort change. */
  useLayoutEffect(() => {
    if(reading)return;
    const root = rootRef.current;
    if (!root) return;
    if (!restoredRef.current) {
      if (!items.length) return;
      restoredRef.current = true;
      lastResetRef.current = resetTick;
      const saved = loadPosition(scope);
      if (saved) {
        const slot = slotByKey(root, saved.key);
        if (slot) {
          const top = viewportTopOf(root);
          scrollByPx(root, slot.getBoundingClientRect().top - top - saved.offset);
        }
      }
      prevSigRef.current = sig;
      anchorRef.current = measureAnchor(root);
      readyRef.current = true;
      return;
    }
    if (lastResetRef.current !== resetTick) {
      lastResetRef.current = resetTick;
      const top = viewportTopOf(root);
      const rect = root.getBoundingClientRect();
      if (rect.top < top - 1) scrollByPx(root, rect.top - top - 4);
      prevSigRef.current = sig;
      anchorRef.current = measureAnchor(root);
      return;
    }
    if (prevSigRef.current !== sig) {
      const anchor = anchorRef.current;
      const top = viewportTopOf(root);
      if (anchor && scrollTopOf(root) > 2) {
        const slot = slotByKey(root, anchor.key);
        if (slot) {
          const delta = slot.getBoundingClientRect().top - top - anchor.offset;
          if (Math.abs(delta) > 0.5) scrollByPx(root, delta);
        }
      }
      prevSigRef.current = sig;
    }
    anchorRef.current = measureAnchor(root);
  }, [sig, resetTick, scope]); // eslint-disable-line react-hooks/exhaustive-deps

  const water=useFeedWater(rootRef,view.layout==='grid'?effectiveCols:1,sig,JSON.stringify([category,query]),onWater);
  const searchWindow=useSearchCovers(rootRef,searchCovers?.key,sig,'.candidate-grid > .candidate-slot');
  /* Track the first visible row and persist it per scope (debounced). */
  useEffect(() => {
    if(reading)return;
    let raf = 0;
    let timer = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const root = rootRef.current;
        if (!root || !readyRef.current) return;
        anchorRef.current = measureAnchor(root);
        window.clearTimeout(timer);
        timer = window.setTimeout(() => {
          if (!readyRef.current) return;
          savePosition(scope, scrollTopOf(root) > 2 ? anchorRef.current ?? null : null);
        }, 220);
      });
    };
    window.addEventListener('scroll', onScroll, true);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      if (raf) cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [scope,!!reading]);

  function markReset() {
    setResetTick(tick => tick + 1);
  }
  function patchFilter(patch: Partial<CandidateFilter>, reset = true) {
    if (reset) markReset();
    setFilterEdited(true);
    setView(v => ({...v, filter: {...(temporary?defaultFilter:v.filter), ...patch}}));
  }
  function resetFilters() {
    markReset();
    setFilterEdited(true);
    setView(v => ({...v, filter: {...defaultFilter}}));
  }
  function changeSort(sort: SortKey) {
    markReset();
    setView(v => ({...v, sort}));
  }

  function attempt(action: () => unknown) {
    setFailure('');
    try {
      const out = action();
      if (out && typeof (out as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(out).catch(e => setFailure(String(e)));
      }
    } catch (e) {
      setFailure(String(e));
    }
  }

  function setChecked(item: CandidateItem, checked: boolean) {
    if (checked && item.row.downloadBlocked) return;
    setSelected(prev => {
      if (checked) {
        if (prev.has(item.key)) return prev;
        if (prev.size >= MAX_SELECTION) return prev;
        const next = new Set(prev);
        next.add(item.key);
        return next;
      }
      if (!prev.has(item.key)) return prev;
      const next = new Set(prev);
      next.delete(item.key);
      return next;
    });
  }
  function rememberAnchor(item: CandidateItem) {
    anchorIndexRef.current = {key: item.key, index: visible.findIndex(v => v.key === item.key)};
  }
  function toggleItem(item: CandidateItem) {
    const next = !selected.has(item.key);
    if (next && selectionFull) return;
    setChecked(item, next);
    rememberAnchor(item);
  }
  function selectRange(item: CandidateItem) {
    const index = visible.findIndex(v => v.key === item.key);
    if (index < 0) return;
    const stored = anchorIndexRef.current;
    const storedIndex = stored ? visible.findIndex(v => v.key === stored.key) : -1;
    const anchor = storedIndex >= 0 ? storedIndex : index;
    const start = Math.min(anchor, index);
    const end = Math.max(anchor, index);
    setSelected(prev => {
      const next = new Set(prev);
      for (let i = start; i <= end; i++) {
        if (visible[i].row.downloadBlocked) continue;
        const key = visible[i].key;
        if (!next.has(key)) {
          if (next.size >= MAX_SELECTION) continue;
          next.add(key);
        }
      }
      return next;
    });
  }
  function invertVisible() {
    if (!canDownload || !selectable.length || invertOverflow) return;
    setSelected(prev => {
      const next = new Set(prev);
      for (const {key} of selectable) {
        if (!next.delete(key)) next.add(key);
      }
      return next.size <= MAX_SELECTION ? next : prev;
    });
  }
  function selectVisible() {
    setSelected(prev => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const item of visible) next.delete(item.key);
        return next;
      }
      for (const item of selectable) {
        if (next.size >= MAX_SELECTION) break;
        next.add(item.key);
      }
      return next;
    });
  }
  function toggleFavorite(item: CandidateItem) {
    attempt(() => media.toggle(item.row));
  }
  function toggleFavoriteChosen() {
    attempt(() => {
      for (const item of chosen) if (item.favorite === allChosenFavorite) media.toggle(item.row);
    });
  }
  function stopHover() {
    if (hoverRef.current === null) return;
    hoverRef.current = null;
    try { media.hover(); } catch { /* a stopped hover never blocks the grid */ }
  }
  function onFaceEnter(el: HTMLElement, item: CandidateItem) {
    if (localOnly) return;
    if (hoverRef.current === item.key) return;
    hoverRef.current = item.key;
    try { media.hover(item.row, el, el.closest<HTMLElement>('.candidate') ?? undefined); } catch (e) { setFailure(String(e)); }
  }
  function onFaceLeave(item: CandidateItem) {
    if (hoverRef.current !== item.key) return;
    hoverRef.current = null;
    try { media.hover(); } catch { /* ignore */ }
  }
  function openItem(item: CandidateItem) {
    if (searchCovers) {
      stopHover();
      attempt(() => media.open(item.row, [item.row]));
      return;
    }
    if (localOnly && !item.local) { setFailure('此资源尚未下载，请定位到原群查看'); return; }
    if (!item.previewable) {
      toggleItem(item);
      return;
    }
    stopHover();
    attempt(() => media.open(item.row, visible.map(v => v.row), group ? {
      root: result.root, next: result.next, filter: {...filter}, sort: activeSort, now,
    } : undefined));
  }
  function onCardClick(e: ReactMouseEvent<HTMLElement>, item: CandidateItem) {
    if (e.shiftKey) {
      e.preventDefault();
      selectRange(item);
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      toggleItem(item);
      return;
    }
    openItem(item);
  }
  function onCheck(item: CandidateItem, checked: boolean) {
    setChecked(item, checked);
    rememberAnchor(item);
  }
  function onCheckClick(e: ReactMouseEvent<HTMLInputElement>, item: CandidateItem) {
    if (e.shiftKey) {
      e.preventDefault();
      selectRange(item);
    }
  }
  function onOpenKeyDown(e: ReactKeyboardEvent<HTMLButtonElement>, item: CandidateItem) {
    if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      openMenu(rect.left + 56, rect.top + 40, item, selected.has(item.key));
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const key = e.key.toLowerCase();
    if (key === 'x') {
      e.preventDefault();
      toggleItem(item);
    } else if (key === 'f') {
      e.preventDefault();
      toggleFavorite(item);
    }
  }
  function openMenu(x: number, y: number, item: CandidateItem, bulk: boolean) {
    setMore(null);
    setMenu({x, y, key: item.key, bulk});
  }
  function downloadGroup(targets: CandidateItem[], variant?: string) {
    if (busy || submitting.current || !targets.length) return;
    submitting.current = true;
    attempt(async () => {
      try {
        const result = variant
          ? await media.download(targets.map(item => item.row), variant)
          : await enqueue(targets.map(item => item.index));
        if (result?.status !== 'added' || scopeRef.current !== scope) return;
        // A later selection made while the request was pending is unrelated.
        setSelected(previous => {
          const next = new Set(previous);
          for (const item of targets) next.delete(item.key);
          return next.size === previous.size ? previous : next;
        });
      } finally {
        submitting.current = false;
      }
    });
  }
  function openConfirm(keys: string[]) {
    setConfirmKeys(keys);
  }
  function confirmEnqueue() {
    const indices = confirmItems.map(item => item.index);
    dialogRef.current?.close();
    setConfirmKeys(null);
    if (!indices.length) return;
    attempt(() => enqueue(indices));
  }
  function onRootKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement;
    if (target.closest('input, select, textarea, [role="menu"], .cg-pop, .cg-dialog')) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && ['a', 'i'].includes(e.key.toLowerCase())) {
      if (!selectable.length || !canDownload) return;
      e.preventDefault();
      if (e.repeat) return;
      if (e.key.toLowerCase() === 'i') invertVisible();
      else if (!allVisibleSelected) selectVisible();
      return;
    }
    if (e.key === 'Escape' && chosen.length && !menu && !more && !confirmKeys) {
      e.preventDefault();
      setSelected(new Set());
    }
  }

  function buildMenu(item: CandidateItem, bulk: boolean): MenuEntry[] {
    const targets = bulk && chosen.length ? chosen : [item];
    const single = targets.length === 1;
    const totalBytes = targets.reduce((sum, t) => sum + downloadBytes(t), 0);
    const entries: MenuEntry[] = [];
    entries.push({
      kind: 'heading', id: 'head',
      label: single ? `#${item.row.message_id ?? '—'} · ${kindLabels[item.kind]} · ${formatBytes(downloadBytes(item))}` : `已选 ${targets.length} 项 · ${formatBytes(totalBytes)}`,
    });
    if (group || item.row.peer) {
      const link = messageLink(item.row);
      entries.push({kind:'item', id:'copy-link', label:'复制链接', disabled:!link,
        hint: !link ? '无可用消息链接' : !single ? '当前消息' : undefined,
        onSelect: () => { if (link) void copyLink(link); }});
    }
    if (blocks && item.previewable) {
      const id = item.row.media_id;
      entries.push({kind:'item', id:'block-media', label:'屏蔽此媒体 ID', disabled:!id,
        hint:id?'所有群组':'无媒体 ID', onSelect:()=>{
          if (!id) return;
          stopHover();
          attempt(()=>blocks.update(id,true));
        }});
    }
    if(single&&group&&item.kind==='video'&&crossCheck){
      entries.push({kind:'item',id:'cross-check',label:'对查',hint:'指定群组',onSelect:()=>{
        stopHover();crossCheck(searchCovers?.rows[item.index]??item.row);
      }});
    }
    if (single && item.previewable && (!localOnly || item.local || searchCovers)) {
      entries.push({kind: 'item', id: 'open', icon: item.kind === 'image' ? 'eye' : 'play', label: '预览', onSelect: () => openItem(item)});
    }
    if (single && item.local) {
      entries.push({kind: 'item', id: 'folder', icon: 'folder', label: '在文件夹中显示', onSelect: () => attempt(() => media.folder(item.row))});
    }
    entries.push({kind: 'sep', id: 's1'});
    if (localOnly) {
      if (onLocate) entries.push({kind:'item',id:'origin',label:'定位到原群',onSelect:()=>onLocate(item.row)});
    } else if (group) {
      entries.push({
        kind: 'item', id: 'download', icon: 'download',
        label: single ? '下载此媒体' : `下载所选（${targets.length} 项）`,
        hint: item.row.downloadBlocked || (single ? '默认画质' : undefined),
        disabled: busy || !!item.row.downloadBlocked,
        onSelect: () => downloadGroup(targets),
      });
      if (single && !item.row.downloadBlocked && item.row.variants && item.row.variants.length > 1) {
        entries.push({kind: 'heading', id: 'vhead', label: '指定版本下载'});
        for (const v of item.row.variants) {
          const current = v.media_id === item.row.media_id;
          entries.push({
            kind: 'item', id: `v:${v.media_id}`, check: current,
            label: variantLabel(v),
            hint: current ? '当前' : undefined,
            disabled: busy,
            onSelect: () => downloadGroup([item], v.media_id),
          });
        }
      }
    } else {
      entries.push({
        kind: 'item', id: 'download', icon: 'download',
        label: single ? '下载此媒体…' : `下载所选（${targets.length} 项）…`,
        disabled: busy || !canDownload,
        onSelect: () => openConfirm(targets.map(t => t.key)),
      });
    }
    entries.push({kind: 'sep', id: 's2'});
    if (single) {
      entries.push({kind: 'item', id: 'favorite', icon: 'star', pressed: item.favorite, label: item.favorite ? '取消收藏' : '收藏', hint: 'F', onSelect: () => toggleFavorite(item)});
    } else {
      const allFavorite = targets.every(t => t.favorite);
      entries.push({
        kind: 'item', id: 'favorite', icon: 'star', pressed: allFavorite,
        label: allFavorite ? '取消收藏所选' : '收藏所选',
        onSelect: () => attempt(() => {
          for (const t of targets) if (t.favorite === allFavorite) media.toggle(t.row);
        }),
      });
    }
    entries.push({kind: 'sep', id: 's3'});
    const allSelected = targets.every(t => selected.has(t.key));
    entries.push({
      kind: 'item', id: 'select', check: allSelected,
      disabled: !!item.row.downloadBlocked,
      label: allSelected ? (single ? '取消选择' : '取消选择所选') : (single ? '选择此项' : '选择所选'),
      hint: single ? 'X' : undefined,
      onSelect: () => {
        setSelected(prev => {
          const next = new Set(prev);
          if (allSelected) {
            for (const t of targets) next.delete(t.key);
          } else {
            for (const t of targets) {
              if (next.size >= MAX_SELECTION && !next.has(t.key)) break;
              next.add(t.key);
            }
          }
          return next;
        });
      },
    });
    entries.push({kind: 'item', id: 'all', label: allVisibleSelected ? '取消全选当前结果' : '全选当前结果', hint: `${selectable.length} 项`, disabled: !selectable.length, onSelect: selectVisible});
    entries.push({kind: 'item', id: 'invert', label: '反选当前结果', hint: invertOverflow ? `超过 ${MAX_SELECTION} 项` : 'Ctrl+I', disabled: !canDownload || !selectable.length || invertOverflow, onSelect: invertVisible});
    if (chosen.length) entries.push({kind: 'item', id: 'clear', label: '清空选择', hint: `${chosen.length} 项`, onSelect: () => setSelected(new Set())});
    return entries;
  }

  const kindTabs: {value: 'all' | CandidateItem['kind']; label: string}[] = [
    {value: 'all', label: '全部'},
    ...kinds.map(kind => ({value: kind, label: kindLabels[kind]})),
  ];
  const menuEntries = menu && menuItem ? buildMenu(menuItem, menu.bulk) : [];
  const layoutControls = <>
    <div className="cg-seg" role="group" aria-label="布局">
      <button type="button" className="cg-seg-btn" aria-pressed={view.layout === 'grid'} aria-label="网格视图" title="网格视图（3–8 列）" onClick={() => setView(v => ({...v, layout: 'grid'}))}><Icon name="grid" size={15}/></button>
      <button type="button" className="cg-seg-btn" aria-pressed={view.layout === 'list'} aria-label="紧凑列表" title="紧凑列表" onClick={() => setView(v => ({...v, layout: 'list'}))}><Icon name="list" size={15}/></button>
    </div>
    {view.layout === 'grid' && <label className="cg-cols" title="每行卡片数量（3–8 列）"><span>列</span>
      <select className="cg-select" aria-label="网格列数" value={view.cols} onChange={e => {
        const cols = Math.max(MIN_COLS, Math.min(MAX_COLS, Number(e.target.value) || 5));
        setFitCols(cols);
        setView(v => ({...v, cols}));
      }}>{Array.from({length: MAX_COLS - MIN_COLS + 1}, (_, i) => MIN_COLS + i).map(n => <option key={n} value={n}>{n}</option>)}</select>
    </label>}
    <button type="button" className="cg-btn cg-toggle" aria-pressed={view.pure} title="纯净模式：隐藏角标与次要信息" onClick={() => setView(v => ({...v, pure: !v.pure}))}><Icon name="sparkle" size={15}/><span>纯净</span></button>
  </>;
  const selectionControls = !localOnly && <>
    <button
      type="button"
      className="cg-btn soft cg-select-all"
      disabled={!canDownload || !selectable.length || (selectionFull && !allVisibleSelected)}
      title={`当前筛选已加载 ${selectable.length} 项可下载资源，最多选择 ${MAX_SELECTION} 项（Ctrl+A）`}
      onClick={selectVisible}
    >{allVisibleSelected ? '取消全选' : selectable.length > capacity ? `选择前 ${capacity} 项` : '全选当前'}</button>
    <button type="button" className="cg-btn cg-invert" title={invertHint} disabled={!canDownload || !selectable.length || invertOverflow} onClick={invertVisible}>反选</button>
    {chosen.length > 0 && <button type="button" className="cg-btn plain cg-clear" title="清空全部选择，包括筛选外的资源（Esc）" onClick={() => setSelected(new Set())}>清空选择</button>}
    {invertOverflow && <small className="dim" role="status">反选将超过 {MAX_SELECTION} 项，请缩小范围</small>}
  </>;

  return <div className="candidate-shell" ref={rootRef} data-screen={onWater?water.screen:undefined} data-first={onWater?water.first:undefined} data-fast={onWater?String(water.fast):undefined} data-pure={view.pure ? 'true' : undefined} onKeyDown={onRootKeyDown}>
    {feedActive && feed ? <FeedFilters
      feed={feed}
      filter={filter}
      patchFilter={patchFilter}
      reset={resetFilters}
      sort={activeSort}
      changeSort={changeSort}
      hideLocalRemote={feedIndexed}
      total={items.length}
      visible={visible.length}
      bytes={visibleBytes}
      chips={chips}
      actions={<><OnlineDuplicates key={scope} items={visible} cacheOnly={!!cacheOnly}/>{blocks&&<BlockedMedia blocks={blocks}/>}{layoutControls}{selectionControls}</>}
    /> : <>
      <div className="preview-tools cg-toolbar" role="toolbar" aria-label="媒体视图、排序与批量选择">
        {!localOnly && <div className="cg-kinds" role="group" aria-label="媒体分类">
          {kindTabs.map(tab => <button
            key={tab.value}
            type="button"
            className="cg-kind-tab"
            aria-pressed={filter.kind === tab.value}
            onClick={() => { if (filter.kind !== tab.value) patchFilter({kind: tab.value}); }}
          ><span>{tab.label}</span><em>{counts[tab.value]}</em></button>)}
        </div>}
        <span className="cg-spacer"/>
        {layoutControls}
        {!localOnly && <>
          <select className="cg-select cg-sort" aria-label="媒体排序" value={view.sort} onChange={e => changeSort(e.target.value as SortKey)}>
            {sortOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          {selectionControls}
        </>}
      </div>

      {!localOnly && <>
        <div className="cg-filters" role="search" aria-label="筛选已加载媒体">
          <label className="cg-search">
            <Icon name="search" size={14}/>
            <input
              type="search"
              className="cg-search-input"
              placeholder="搜索标题、文件名或 #编号"
              aria-label="搜索已加载媒体"
              value={filter.query}
              onChange={e => patchFilter({query: e.target.value})}
            />
            {filter.query && <button type="button" className="cg-search-clear" aria-label="清除搜索" title="清除搜索" onClick={() => patchFilter({query: ''})}><Icon name="close" size={12}/></button>}
          </label>
          <select className="cg-select" aria-label="时间范围" value={filter.time} onChange={e => {
            const time = e.target.value as CandidateFilter['time'];
            patchFilter({time});
            if (time === 'custom' && !filter.from && !filter.to && moreBtnRef.current) setMore({anchor: moreBtnRef.current});
          }}>{timeOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
          <select className="cg-select" aria-label="画质" title="按最高可用版本短边筛选" value={filter.quality} onChange={e => patchFilter({quality: e.target.value as CandidateFilter['quality']})}>
            {qualityOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <select className="cg-select" aria-label="画面方向" value={filter.orientation} onChange={e => patchFilter({orientation: e.target.value as CandidateFilter['orientation']})}>
            {orientationOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <select className="cg-select" aria-label="下载与观看状态" title="下载与观看状态" value={filter.status} onChange={e => patchFilter({status: e.target.value as CandidateFilter['status']})}>
            {statusOptions.filter(o=>!reading||!['local','remote'].includes(o.value)).map(o => <option key={o.value} value={o.value}>{reading&&o.value==='any'?'全部观看进度':o.label}</option>)}
          </select>
          <button
            type="button"
            ref={moreBtnRef}
            className="cg-btn cg-more-btn"
            aria-expanded={!!more}
            aria-haspopup="dialog"
            onClick={() => {
              if (more) setMore(null);
              else if (moreBtnRef.current) {
                setMenu(null);
                setMore({anchor: moreBtnRef.current});
              }
            }}
          ><Icon name="sliders" size={15}/><span>更多</span>{moreCount > 0 && <em>{moreCount}</em>}</button>
          {chips.length > 0 && <button type="button" className="cg-btn cg-reset" title="重置全部筛选条件" onClick={resetFilters}><Icon name="close" size={13}/><span>重置</span></button>}
          <span className="cg-count" role="status">显示 {visible.length} / {items.length} 项 · {formatBytes(visibleBytes)}</span>
        </div>

        {chips.length > 0 && <div className="cg-chips" aria-label="当前筛选条件">
          {chips.map(chip => <button
            key={chip.id}
            type="button"
            className="cg-chip"
            aria-label={`移除条件：${chip.label}`}
            onClick={() => patchFilter(chip.patch)}
          ><span>{chip.label}</span><Icon name="close" size={11}/></button>)}
          <button type="button" className="cg-chip cg-chip-clear" onClick={resetFilters}>清除全部</button>
        </div>}
      </>}
    </>}

    {copyNotice && <span role="status" className="od-notice">{copyNotice}</span>}
    {failure && <p className="cg-alert" role="alert"><Icon name="alert" size={15}/><span>{failure}</span><button type="button" className="cg-btn plain" onClick={() => setFailure('')}>关闭</button></p>}

    {!!skipped.length && <details className="cg-skipped"><summary>查看跳过原因 · {skipped.length}</summary>{skipped.map((row, i) => <p key={i}>第 {row.line} 行 · {row.reason}</p>)}</details>}

    {!items.length && <p className="dim cg-blank">{result.next ? '正在查找符合规则的媒体…' : '没有符合筛选规则的媒体。'}</p>}

    {!!items.length && !visible.length && <div className="cg-empty" role="status">
      <span className="cg-empty-ico" aria-hidden="true"><Icon name="search" size={20}/></span>
      <p className="cg-empty-title">没有符合当前筛选的媒体</p>
      <p className="cg-empty-hint">{result.next ? '将按当前条件分批查找更早的媒体。' : '已加载的全部媒体都不满足当前条件，可以放宽条件或重置筛选。'}</p>
      <div className="cg-empty-actions">
        <button type="button" className="cg-btn soft" onClick={resetFilters}>重置筛选</button>
        {filter.kind !== 'all' && <button type="button" className="cg-btn" onClick={() => patchFilter({kind: 'all'})}>查看全部类型</button>}
      </div>
    </div>}

    {!!visible.length && <div
      className="candidate-grid"
      role="list"
      data-layout={view.layout}
      aria-label={`媒体结果，显示 ${visible.length} 项，共已加载 ${items.length} 项`}
      style={{'--cg-cols': effectiveCols} as CSSProperties}
    >
      {visible.map((item, index) => {
        const checked = selected.has(item.key);
        const source=searchCovers?.rows[item.index];
        const disabledCheck = !!item.row.downloadBlocked || (selectionFull && !checked) || !canDownload;
        const duration = durationText(item.duration);
        const resText = item.dim ? `${item.dim.w}×${item.dim.h}` : '';
        const date = dateShort(item.date);
        const watched = item.progress >= 0.95;
        const wrapped = item.progress > 0 && item.progress < 0.95;
        const tooltip = [item.title, item.row.path, resText, duration ? `时长 ${duration}` : '', formatBytes(item.size), dateText(item.date, 'full')].filter(Boolean).join(' · ');
        const heading = headings.get(item.key);
        return <Fragment key={item.key}>
        {heading && <h3 className="feed-day" title={heading.date}>{heading.label}<small>{heading.count} 项</small></h3>}
        <div
          className="candidate-slot"
          role="listitem"
          data-key={item.key}
          data-message={item.row.message_id} data-item={item.row.catalog?.item} data-published={item.row.date}
          data-selected={checked ? 'true' : undefined}
          data-local={item.local ? 'true' : undefined}
          style={{'--cg-i': Math.min(index, 12)} as CSSProperties}
        >
          <div
            className="candidate"
            data-kind={item.kind}
            data-selected={checked}
            onClick={e => { if (e.target === e.currentTarget) onCardClick(e, item); }}
            onContextMenu={e => { e.preventDefault(); e.stopPropagation(); openMenu(e.clientX, e.clientY, item, selected.has(item.key)); }}
            onMouseLeave={item.hoverable ? () => onFaceLeave(item) : undefined}
          >
            <button
              type="button"
              className="candidate-open"
              title={item.kind === 'video' ? undefined : tooltip}
              aria-description={item.kind === 'video' ? tooltip : undefined}
              aria-label={`${item.previewable ? '预览' : '选择'} ${item.title}`}
              aria-keyshortcuts="X F"
              onClick={e => onCardClick(e, item)}
              onKeyDown={e => onOpenKeyDown(e, item)}
            >
              <span
                className="cg-face"
                onMouseEnter={item.hoverable ? e => onFaceEnter(e.currentTarget, item) : undefined}
              >
                <span className="cg-fallback" aria-hidden="true"><Icon name={kindIcon(item.kind)} size={26}/><em>{item.ext}</em></span>
                {source ? searchWindow&&index>=searchWindow.first&&index<searchWindow.end&&
                  <Cover row={source} search searchPrefetch={searchWindow.started} localOnly={source.removed} ahead={searchWindow.ahead}/> :
                  (!onWater || (water.margin>0 && index>=water.first-water.screen*2 && index<water.first+water.screen*5)) &&
                  <Cover row={item.row} localOnly={localOnly || cacheOnly} ahead={onWater?water.margin:undefined}/>}
                <span className="cg-badge cg-kind">{kindLabels[item.kind]}</span>
                {duration && <span className="cg-badge cg-duration">{duration}</span>}
                {item.size > 0 && <span className="cg-badge cg-size">{formatBytes(item.size)}</span>}
                {wrapped && <span className="cg-progress" aria-hidden="true"><i style={{width: `${Math.round(item.progress * 100)}%`}}/></span>}
              </span>
              <span className="cg-body">
                <span className="cg-title">{item.title}</span>
                <span className="cg-meta">
                  {item.row.downloadBlocked && <span className="cg-tag" title={item.row.downloadBlocked}>仅浏览</span>}
                  {item.row.catalog && <CatalogStatus {...item.row.catalog}/>}
                  {item.local && <span className="cg-tag local"><Icon name="check" size={10}/>已下载</span>}
                  {watched && <span className="cg-tag watched"><Icon name="eye" size={10}/>已看完</span>}
                  {wrapped && <span className="cg-tag watching"><Icon name="clock" size={10}/>看到 {Math.round(item.progress * 100)}%</span>}
                  {item.variants > 1 && <span className="cg-tag source"><Icon name="layers" size={10}/>{item.variants} 种画质</span>}
                  <span className="cg-tag kind">{kindLabels[item.kind]}</span>
                  <span className="cg-dim cg-id">#{item.row.message_id ?? '—'}</span>
                  <span className="cg-meta-size cg-dim">{formatBytes(item.size)}</span>
                  {resText && <><i className="cg-dot" aria-hidden="true"/><span className="cg-dim cg-res">{resText}</span></>}
                  {date && <><i className="cg-dot cg-opt" aria-hidden="true"/><span className="cg-dim cg-date cg-opt">{date}</span></>}
                </span>
              </span>
            </button>
            {onLocate && <button type="button" className="plain cg-origin" onClick={()=>onLocate(item.row)}>{(item.row as import('./ResourceSearch').SearchRow).sourceTitle || item.row.peer} · 定位原群</button>}
            {item.row.catalog?.history?.length ? <VersionPanel row={item.row} onPlay={r=>media.open(r,[r])} onLocate={media.folder}/> : item.row.catalog?.previous?.map((old,i)=><button type="button" className="soft" key={`${old.catalog?.version}:${old.catalog?.sources?.[0]}`} onClick={e=>{e.stopPropagation();media.open(old,[old])}}>播放本地旧版 {i+1}</button>)}
            <span className="candidate-overlay">
              {!localOnly && <label className="candidate-pick" title={item.row.downloadBlocked || '选择（Shift 连选；Ctrl/⌘ 单击卡片切换选择）'}>
                <input
                  type="checkbox"
                  className="candidate-check"
                  checked={checked}
                  disabled={disabledCheck}
                  aria-label={`选择 ${item.title}`}
                  onChange={e => onCheck(item, e.target.checked)}
                  onClick={e => onCheckClick(e, item)}
                />
                <span className="cg-box" aria-hidden="true"><Icon name="check" size={13}/></span>
              </label>}
              <button
                type="button"
                className="candidate-fav"
                aria-pressed={item.favorite}
                aria-label={item.favorite ? `取消收藏 ${item.title}` : `收藏 ${item.title}`}
                title={item.favorite ? '取消收藏 (F)' : '收藏 (F)'}
                onClick={e => { e.stopPropagation(); toggleFavorite(item); }}
              ><Icon name="star" size={13} filled={item.favorite}/></button>
              {item.previewable && (!localOnly || item.local || (source&&!source.removed&&source.previewAllowed)) && <button
                type="button"
                className="candidate-play"
                data-icon={item.kind === 'image' ? 'eye' : 'play'}
                aria-label={`预览 ${item.title}`}
                title="预览"
                onClick={e => { e.stopPropagation(); openItem(item); }}
                onMouseEnter={item.hoverable ? e => {
                  const face = e.currentTarget.closest('.candidate')?.querySelector<HTMLElement>('.cg-face');
                  if (face) onFaceEnter(face, item);
                } : undefined}
              ><Icon name={item.kind === 'image' ? 'eye' : 'play'} size={19} filled={item.kind !== 'image'}/></button>}
            </span>
          </div>
        </div>
        </Fragment>;
      })}
    </div>}

    {chosen.length > 0 && canDownload && <div className="selection-bar cg-selbar" role="region" aria-label="已选媒体操作">
      <b>已选 {chosen.length} 项 · {formatBytes(chosenBytes)}</b>
      <button type="button" className="cg-btn cg-sel-fav" aria-pressed={allChosenFavorite} title={allChosenFavorite ? '取消收藏所选' : '收藏所选'} onClick={toggleFavoriteChosen}>
        <Icon name="star" size={14} filled={allChosenFavorite}/><span>{allChosenFavorite ? '取消收藏' : '收藏'}</span>
      </button>
      <button type="button" className="cg-btn plain cg-sel-clear" onClick={() => setSelected(new Set())}>清空</button>
      <button type="button" className="cg-btn cg-primary cg-sel-go" disabled={busy} onClick={() => group ? downloadGroup(chosen) : openConfirm(chosen.map(item => item.key))}>下载所选</button>
    </div>}

    {confirmKeys !== null && <dialog ref={dialogRef} className="desk-dialog cg-dialog" aria-labelledby="cg-confirm-title" onClose={() => setConfirmKeys(null)}>
      <h2 id="cg-confirm-title">确认下载</h2>
      <p className="cg-dialog-sum">{confirmItems.length} 个文件 · {formatBytes(confirmBytes)} · 确认后自动开始下载，写入前会检查可用空间。</p>
      {result.root && <p className="cg-dialog-root"><span>保存目录</span><code>{result.root}</code></p>}
      <div className="cg-confirm-list">
        {confirmItems.slice(0, MAX_ROWS_DIALOG).map(item => <p key={item.key} title={item.row.path}><span>{item.title}</span><small>{item.ext} · {formatBytes(downloadBytes(item))}</small></p>)}
        {confirmItems.length > MAX_ROWS_DIALOG && <p className="cg-more-note">以及其余 {confirmItems.length - MAX_ROWS_DIALOG} 项…</p>}
      </div>
      <footer>
        <button type="button" className="soft" onClick={() => dialogRef.current?.close()}>返回</button>
        <button type="button" disabled={busy || !confirmItems.length || !canDownload} onClick={confirmEnqueue}>开始下载</button>
      </footer>
    </dialog>}

    {menu && menuItem && <ContextMenu x={menu.x} y={menu.y} label={`${menuItem.title} 的操作菜单`} entries={menuEntries} onClose={() => setMenu(null)}/>}
    {more && <MoreFilters anchor={more.anchor} value={filter} onChange={patch => patchFilter(patch)} onClose={() => setMore(null)} onReset={resetFilters}/>}
  </div>;
}

function dateShort(seconds: number | undefined): string {
  return dateText(seconds, 'short');
}
