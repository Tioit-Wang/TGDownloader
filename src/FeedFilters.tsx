import {
  useEffect, useId, useLayoutEffect, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type ReactNode,
} from 'react';
import {formatBytes} from './queue';
import {Icon} from './CandidateIcons';
import {
  customRangeError, orientationOptions, parseAmount, qualityOptions, sortOptions, sourceOptions, statusOptions,
  timeOptions, timeRangeLabel, timeRangeTitle,
  type CandidateFilter, type SortKey, type TimeRange,
} from './candidateModel';
import {RangeControls, StatusSelect, type SearchSettings} from './ResourceSearch';
import './FeedFilters.css';

/* Bridge supplied by GroupFeed for the main group feed. `grouped` is owned by
   GroupFeed (this component does not group rows); calendar, modes and the
   stateful history/SyncAll node are rendered in place and never unmounted when
   a popover closes. */
export type Feed = {
  settings: SearchSettings;
  update: (patch: Partial<SearchSettings>) => void;
  calendar: ReactNode;
  modes: ReactNode;
  history: ReactNode;
  grouped: boolean;
  locating?: boolean;
  newer?: () => void;
};

export type FeedChip = {id: string; label: string; patch: Partial<CandidateFilter>};

type Props = {
  feed: Feed;
  filter: CandidateFilter;
  patchFilter: (patch: Partial<CandidateFilter>) => void;
  reset: () => void;
  sort: SortKey;
  changeSort: (sort: SortKey) => void;
  hideLocalRemote: boolean;
  total: number;
  visible: number;
  bytes: number;
  chips: FeedChip[];
  actions: ReactNode;
};

const categories: {value: string; label: string}[] = [
  {value: 'all', label: '全部'},
  {value: 'media', label: '全部媒体'},
  {value: 'video', label: '视频'},
  {value: 'image', label: '图片'},
  {value: 'gif', label: 'GIF'},
  {value: 'files', label: '全部文件'},
  {value: 'audio', label: '音频'},
  {value: 'archive', label: '压缩包'},
  {value: 'document', label: '文档'},
  {value: 'other', label: '其他'},
];

const primaryCategories: {value: string; label: string}[] = [
  {value: 'all', label: '全部'},
  {value: 'video', label: '视频'},
  {value: 'image', label: '图片'},
  {value: 'files', label: '文件'},
];

const indexSorts: {value: string; label: string}[] = [
  {value: 'newest', label: '最新优先'},
  {value: 'oldest', label: '最早优先'},
  {value: 'largest', label: '最大优先'},
];

const pad2 = (n: number) => String(n).padStart(2, '0');
function dayKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}
function dayOffset(days: number): string {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + days);
  return dayKey(d);
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));

export default function FeedFilters({
  feed, filter, patchFilter, reset, sort, changeSort, hideLocalRemote,
  total, visible, bytes, chips, actions,
}: Props) {
  const {settings, update} = feed;
  const indexed = !!settings.status;
  const category = settings.category || 'media';
  const idBase = useId();
  const timeId = `${idBase}-time`;
  const moreId = `${idBase}-more`;
  const customId = `${idBase}-custom`;

  const [open, setOpen] = useState<'time' | 'more' | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [customErr, setCustomErr] = useState('');

  const timeRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const timePopRef = useRef<HTMLDivElement>(null);
  const morePopRef = useRef<HTMLDivElement>(null);

  const timeLabel = timeRangeLabel(filter);
  const timeTitle = timeRangeTitle(filter);
  const presets = timeOptions.filter(o => o.value !== 'custom');

  const activePrimary = (value: string) => value === category;
  function choosePrimary(value: string) {
    if (activePrimary(value)) return;
    update({category: value});
  }

  /* ----- time range popover ----- */
  function openTime() {
    const custom = filter.time === 'custom';
    setCustomFrom(custom ? filter.from : dayOffset(-13));
    setCustomTo(custom ? filter.to : dayOffset(0));
    setCustomErr('');
    setCustomOpen(custom);
    setOpen('time');
  }
  function closePopover(which: 'time' | 'more', restoreFocus = true) {
    setOpen(current => current === which ? null : current);
    if (restoreFocus) {
      const anchor = which === 'time' ? timeRef.current : moreRef.current;
      anchor?.focus({preventScroll: true});
    }
  }
  function choosePreset(value: TimeRange) {
    if (value === 'custom') {
      setCustomOpen(true);
      setCustomErr('');
      return;
    }
    patchFilter({time: value});
    closePopover('time', true);
  }
  function applyCustom() {
    const error = customRangeError(customFrom, customTo);
    setCustomErr(error);
    if (error) return;
    patchFilter({time: 'custom', from: customFrom, to: customTo});
    closePopover('time', true);
  }
  function customKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    applyCustom();
  }

  /* ----- popover placement and dismissal (both panels stay mounted) ----- */
  useLayoutEffect(() => {
    if (!open) return;
    const panel = open === 'time' ? timePopRef.current : morePopRef.current;
    const anchor = open === 'time' ? timeRef.current : moreRef.current;
    if (!panel || !anchor) return;
    const alignRight = open === 'more';
    const place = () => {
      if (!anchor.isConnected) return;
      const r = anchor.getBoundingClientRect();
      const w = panel.offsetWidth;
      const h = panel.offsetHeight;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const left = clamp(alignRight ? r.right - w : r.left, 8, vw - w - 8);
      let top = r.bottom + 6;
      if (top + h > vh - 8 && r.top - h - 6 >= 8) top = r.top - h - 6;
      top = clamp(top, 8, vh - h - 8);
      panel.style.left = `${Math.round(left)}px`;
      panel.style.top = `${Math.round(top)}px`;
    };
    place();
    if (open === 'time') {
      const target = panel.querySelector<HTMLElement>('.ff-opt[aria-pressed="true"]')
        ?? panel.querySelector<HTMLElement>('.ff-opt');
      target?.focus({preventScroll: true});
    } else {
      panel.focus({preventScroll: true});
    }
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const panel = open === 'time' ? timePopRef.current : morePopRef.current;
    const anchor = open === 'time' ? timeRef.current : moreRef.current;
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node;
      if (panel?.contains(target) || anchor?.contains(target)) return;
      setOpen(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(null);
      anchor?.focus({preventScroll: true});
    };
    document.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  /* ----- advanced conditions ----- */
  const minSize = parseAmount(filter.minSize);
  const maxSize = parseAmount(filter.maxSize);
  const minDur = parseAmount(filter.minDur);
  const maxDur = parseAmount(filter.maxDur);
  const localExtra =
    (filter.quality !== 'any' ? 1 : 0) +
    (filter.orientation !== 'any' ? 1 : 0) +
    (filter.status !== 'any' ? 1 : 0) +
    (filter.source !== 'any' ? 1 : 0) +
    (minSize !== undefined || maxSize !== undefined ? 1 : 0) +
    (minDur !== undefined || maxDur !== undefined ? 1 : 0);
  const indexExtra = indexed
    ? (settings.status && settings.status !== 'all' ? 1 : 0) +
      ([settings.minBytes, settings.maxBytes, settings.minEdge, settings.from, settings.to].some(v => v != null) ? 1 : 0)
    : 0;
  const extraCount = localExtra + indexExtra;
  function clearIndex() {
    if (indexExtra) update({status: 'all', minBytes: undefined, maxBytes: undefined, minEdge: undefined, from: undefined, to: undefined});
  }
  function resetAll() {
    clearIndex();
    reset();
  }
  function clearAdvanced() {
    clearIndex();
    patchFilter({
      quality: 'any', orientation: 'any', status: 'any', source: 'any',
      minSize: '', maxSize: '', minDur: '', maxDur: '',
    });
  }

  const statusChoices = statusOptions.filter(o => !hideLocalRemote || !['local', 'remote'].includes(o.value));

  return <div className="ff" data-grouped={feed.grouped ? 'true' : 'false'}>
    <div className="ff-main">
    <div className="cg-filters ff-bar" role="search" aria-label="筛选已加载媒体">
      <label className="cg-search ff-search">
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

      <div className="ff-seg" role="group" aria-label="资源分类">
        {primaryCategories.map(item => <button
          key={item.value}
          type="button"
          className="ff-seg-btn"
          aria-pressed={activePrimary(item.value)}
          onClick={() => choosePrimary(item.value)}
        >{item.label}</button>)}
      </div>

      <select
        className="cg-select ff-cat"
        aria-label="群内资源分类"
        title="全部分类"
        value={categories.some(c => c.value === category) ? category : 'all'}
        onChange={e => update({category: e.target.value})}
      >{categories.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}</select>

      <button
        type="button"
        ref={timeRef}
        className={`cg-btn ff-time${filter.time !== 'all' ? ' is-active' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open === 'time'}
        aria-controls={timeId}
        title={timeTitle}
        onClick={() => { if (open === 'time') setOpen(null); else openTime(); }}
      ><span className="ff-time-label">{timeLabel}</span><span className={`ff-chev${open === 'time' ? ' is-open' : ''}`} aria-hidden="true"><Icon name="chevron" size={12}/></span></button>

      {indexed
        ? <select
          className="cg-select ff-sort"
          aria-label="索引排序"
          title="索引排序"
          value={settings.sort || 'newest'}
          onChange={e => update({sort: e.target.value})}
        >{indexSorts.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
        : <select
          className="cg-select ff-sort"
          aria-label="媒体排序"
          title="媒体排序"
          value={sort}
          onChange={e => changeSort(e.target.value as SortKey)}
        >{sortOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>}

      <button
        type="button"
        ref={moreRef}
        className="cg-btn cg-more-btn ff-more-btn"
        aria-haspopup="dialog"
        aria-expanded={open === 'more'}
        aria-controls={moreId}
        title="更多筛选：画质、方向、观看状态、大小、时长、来源、范围与同步"
        onClick={() => { if (open === 'more') setOpen(null); else { setOpen('more'); } }}
      ><Icon name="sliders" size={15}/><span>更多</span>{extraCount > 0 && <em>{extraCount}</em>}</button>

      {(chips.length > 0 || indexExtra > 0) && <button type="button" className="cg-btn cg-reset ff-reset" title="重置搜索与筛选条件" onClick={resetAll}><Icon name="close" size={13}/><span>重置</span></button>}
    </div>

    <div className="ff-row2">
      <span className="cg-count ff-count" role="status">显示 {visible} / {total} 项 · {formatBytes(bytes)}</span>
      {feed.modes != null && feed.modes !== false && <div className="ff-modes">{feed.modes}</div>}
      {chips.length > 0 && <div className="cg-chips ff-chips" aria-label="当前筛选条件">
        {chips.map(chip => <button
          key={chip.id}
          type="button"
          className="cg-chip"
          aria-label={`移除条件：${chip.label}`}
          onClick={() => patchFilter(chip.patch)}
        ><span>{chip.label}</span><Icon name="close" size={11}/></button>)}
        <button type="button" className="cg-chip cg-chip-clear" onClick={resetAll}>清除全部</button>
      </div>}
      <div className="preview-tools cg-toolbar ff-actions">{actions}</div>
    </div>
    </div>

    {/* Both popovers stay mounted: closing them must not reset FeedCalendar's state
        or interrupt the stateful SyncAll passed through feed.history. */}
    <div
      ref={timePopRef}
      id={timeId}
      className="cg-pop ff-pop ff-time-pop"
      role="dialog"
      aria-label="时间范围"
      tabIndex={-1}
      hidden={open !== 'time'}
    >
      <div className="ff-presets" role="group" aria-label="预设时间范围">
        {presets.map(o => <button
          key={o.value}
          type="button"
          className="ff-opt"
          aria-pressed={filter.time === o.value}
          onClick={() => choosePreset(o.value)}
        ><span>{o.label}</span><span className="ff-opt-check" aria-hidden="true"><Icon name="check" size={14}/></span></button>)}
      </div>
      <div className="ff-sep" role="separator"/>
      <button
        type="button"
        className="ff-opt ff-custom-toggle"
        aria-expanded={customOpen}
        aria-controls={customId}
        onClick={() => {
          const next = !customOpen;
          if (next) {
            if (filter.time !== 'custom') {
              setCustomFrom(filter.from || dayOffset(-13));
              setCustomTo(filter.to || dayOffset(0));
            }
            setCustomErr('');
          }
          setCustomOpen(next);
        }}
      ><span>自定义日期</span><span className={`ff-chev${customOpen ? ' is-open' : ''}`} aria-hidden="true"><Icon name="chevron" size={13}/></span></button>
      <div id={customId} className="ff-custom-panel" hidden={!customOpen}>
        <div className="ff-dates">
          <label>开始日期<input
            type="date"
            aria-label="自定义开始日期"
            value={customFrom}
            onChange={e => { setCustomFrom(e.target.value); if (customErr) setCustomErr(''); }}
            onKeyDown={customKeyDown}
          /></label>
          <span className="ff-to" aria-hidden="true">至</span>
          <label>结束日期<input
            type="date"
            aria-label="自定义结束日期"
            value={customTo}
            onChange={e => { setCustomTo(e.target.value); if (customErr) setCustomErr(''); }}
            onKeyDown={customKeyDown}
          /></label>
        </div>
        {customErr && <p className="ff-err" role="alert">{customErr}</p>}
        <div className="ff-custom-actions">
          <button type="button" className="cg-btn plain" onClick={() => { setCustomOpen(false); setCustomErr(''); }}>取消</button>
          <button type="button" className="cg-btn cg-primary" onClick={applyCustom}>应用</button>
        </div>
      </div>
    </div>

    <div
      ref={morePopRef}
      id={moreId}
      className="cg-pop ff-pop ff-more-pop"
      role="dialog"
      aria-label="更多筛选"
      tabIndex={-1}
      hidden={open !== 'more'}
    >
      <div className="cg-pop-head">
        <b>更多筛选</b>
        <button type="button" className="cg-pop-x" aria-label="关闭更多筛选" onClick={() => closePopover('more', true)}><Icon name="close" size={14}/></button>
      </div>
      <div className="cg-pop-body ff-more-body">
        <fieldset className="ff-set">
          <legend>观看与下载</legend>
          <label className="ff-field"><span>画质</span>
            <select aria-label="画质" title="按最高可用版本短边筛选" value={filter.quality} onChange={e => patchFilter({quality: e.target.value as CandidateFilter['quality']})}>
              {qualityOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
          <label className="ff-field"><span>画面方向</span>
            <select aria-label="画面方向" value={filter.orientation} onChange={e => patchFilter({orientation: e.target.value as CandidateFilter['orientation']})}>
              {orientationOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
          <label className="ff-field"><span>下载与观看</span>
            <select aria-label="下载与观看状态" title="下载与观看状态" value={filter.status} onChange={e => patchFilter({status: e.target.value as CandidateFilter['status']})}>
              {statusChoices.map(o => <option key={o.value} value={o.value}>{hideLocalRemote && o.value === 'any' ? '全部观看进度' : o.label}</option>)}
            </select>
          </label>
        </fieldset>

        <fieldset className="ff-set">
          <legend>大小（MiB）</legend>
          <div className="cg-pop-row">
            <label>最小<input type="number" min="0" step="any" inputMode="decimal" placeholder="不限" value={filter.minSize} onChange={e => patchFilter({minSize: e.target.value})}/></label>
            <label>最大<input type="number" min="0" step="any" inputMode="decimal" placeholder="不限" value={filter.maxSize} onChange={e => patchFilter({maxSize: e.target.value})}/></label>
          </div>
        </fieldset>

        <fieldset className="ff-set">
          <legend>时长（秒）</legend>
          <div className="cg-pop-row">
            <label>最短<input type="number" min="0" step="1" inputMode="numeric" placeholder="不限" value={filter.minDur} onChange={e => patchFilter({minDur: e.target.value})}/></label>
            <label>最长<input type="number" min="0" step="1" inputMode="numeric" placeholder="不限" value={filter.maxDur} onChange={e => patchFilter({maxDur: e.target.value})}/></label>
          </div>
        </fieldset>

        <fieldset className="ff-set">
          <legend>来源</legend>
          <label className="ff-field"><span>来源数量</span>
            <select aria-label="来源数量" value={filter.source} onChange={e => patchFilter({source: e.target.value as CandidateFilter['source']})}>
              {sourceOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>
        </fieldset>

        {indexed && <fieldset className="ff-set">
          <legend>索引筛选</legend>
          <div className="ff-field"><span>资源状态</span><StatusSelect value={settings.status} change={status => update({status})}/></div>
          <div className="ff-range">
            <span className="ff-sub">索引范围（字节 / 最短边 / 日期）</span>
            <RangeControls settings={settings} update={update}/>
          </div>
        </fieldset>}

        {feed.calendar != null && feed.calendar !== false && <fieldset className="ff-set">
          <legend>日期定位</legend>
          <div className="ff-calendar">{feed.calendar}</div>
        </fieldset>}

        {feed.history != null && feed.history !== false && <fieldset className="ff-set">
          <legend>同步收录</legend>
          <div className="ff-history">{feed.history}</div>
        </fieldset>}
      </div>
      <div className="ff-more-foot">
        <span className="ff-match" role="status">当前匹配 {visible} 项</span>
        <div className="ff-foot-actions">
          <button type="button" className="cg-btn plain" disabled={extraCount === 0} title="清空高级筛选和索引范围" onClick={clearAdvanced}>清空高级</button>
          <button type="button" className="cg-btn plain" disabled={!chips.length && !indexExtra} title="重置搜索与全部筛选条件" onClick={resetAll}>重置筛选</button>
          <button type="button" className="cg-btn cg-primary" onClick={() => closePopover('more', true)}>完成</button>
        </div>
      </div>
    </div>
  </div>;
}
