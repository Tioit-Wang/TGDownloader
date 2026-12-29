import {useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent} from 'react';
import {Icon, type IconName} from './CandidateIcons';
import {sourceOptions, type CandidateFilter} from './candidateModel';

export type MenuEntry =
  | {kind: 'item'; id: string; label: string; icon?: IconName; hint?: string; disabled?: boolean; pressed?: boolean; check?: boolean; onSelect: () => void}
  | {kind: 'heading'; id: string; label: string}
  | {kind: 'sep'; id: string};

const MARGIN = 8;
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));

export function ContextMenu({x, y, label, entries, onClose}: {x: number; y: number; label: string; entries: MenuEntry[]; onClose: () => void}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{left: number; top: number} | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const previousRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    previousRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const w = el.offsetWidth, h = el.offsetHeight;
    const left = clamp(x, MARGIN, window.innerWidth - w - MARGIN);
    let top = y;
    if (top + h > window.innerHeight - MARGIN) top = Math.max(MARGIN, y - h);
    top = clamp(top, MARGIN, window.innerHeight - h - MARGIN);
    setPos({left, top});
    el.focus({preventScroll: true});
    return () => {
      const previous = previousRef.current;
      const active = document.activeElement;
      if (previous && previous.isConnected && previous !== el && (!active || active === document.body || el.contains(active))) {
        previous.focus({preventScroll: true});
      }
    };
  }, [x, y, entries.length]);

  useEffect(() => {
    const onPointer = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeRef.current();
      }
    };
    const onLeave = () => closeRef.current();
    window.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onLeave, true);
    window.addEventListener('resize', onLeave);
    window.addEventListener('blur', onLeave);
    return () => {
      window.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onLeave, true);
      window.removeEventListener('resize', onLeave);
      window.removeEventListener('blur', onLeave);
    };
  }, []);

  function onKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    const root = ref.current;
    if (!root) return;
    const items = Array.from(root.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'));
    if (!items.length) return;
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[current < 0 || current === items.length - 1 ? 0 : current + 1].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[current <= 0 ? items.length - 1 : current - 1].focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0].focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1].focus();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      closeRef.current();
    }
  }

  return <div
    ref={ref}
    className="cg-menu"
    role="menu"
    aria-label={label}
    tabIndex={-1}
    style={pos ? {left: pos.left, top: pos.top} : {left: 0, top: 0, opacity: 0}}
    onKeyDown={onKeyDown}
    onContextMenu={e => e.preventDefault()}
  >
    {entries.map(entry => {
      if (entry.kind === 'sep') return <div key={entry.id} className="cg-menu-sep" role="separator"/>;
      if (entry.kind === 'heading') return <div key={entry.id} className="cg-menu-head" role="presentation">{entry.label}</div>;
      return <button
        key={entry.id}
        type="button"
        role="menuitem"
        className="cg-menu-item"
        disabled={entry.disabled}
        onClick={() => { closeRef.current(); entry.onSelect(); }}
      >
        <span className={entry.check ? 'cg-menu-icon cg-menu-check' : entry.pressed ? 'cg-menu-icon is-pressed' : 'cg-menu-icon'} aria-hidden="true">
          {entry.icon ? <Icon name={entry.icon} size={15} filled={entry.pressed === true && (entry.icon === 'star' || entry.icon === 'play')}/> : entry.check ? <Icon name="check" size={15}/> : null}
        </span>
        <span className="cg-menu-label">{entry.label}</span>
        {entry.hint && <span className="cg-menu-hint">{entry.hint}</span>}
      </button>;
    })}
  </div>;
}

export function MoreFilters({anchor, value, onChange, onClose, onReset}: {
  anchor: HTMLElement;
  value: CandidateFilter;
  onChange: (patch: Partial<CandidateFilter>) => void;
  onClose: () => void;
  onReset: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{left: number; top: number} | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useLayoutEffect(() => {
    const place = () => {
      const panel = ref.current;
      if (!panel || !anchor.isConnected) return;
      const r = anchor.getBoundingClientRect();
      const w = panel.offsetWidth, h = panel.offsetHeight;
      const left = clamp(r.left, MARGIN, window.innerWidth - w - MARGIN);
      let top = r.bottom + 6;
      if (top + h > window.innerHeight - MARGIN && r.top - h - 6 >= MARGIN) top = r.top - h - 6;
      top = clamp(top, MARGIN, window.innerHeight - h - MARGIN);
      setPos(prev => prev && prev.left === left && prev.top === top ? prev : {left, top});
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    const first = ref.current?.querySelector<HTMLElement>('input, select');
    (first ?? ref.current)?.focus({preventScroll: true});
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [anchor]);

  useEffect(() => {
    const panel = ref.current;
    return () => {
      const active = document.activeElement;
      if (anchor.isConnected && (!active || active === document.body || (panel && panel.contains(active)))) {
        anchor.focus({preventScroll: true});
      }
    };
  }, [anchor]);

  useEffect(() => {
    const onPointer = (e: PointerEvent) => {
      const target = e.target as Node;
      if (ref.current && !ref.current.contains(target) && !anchor.contains(target)) closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeRef.current();
      }
    };
    window.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [anchor]);

  function dateChange(field: 'from' | 'to', raw: string) {
    const from = field === 'from' ? raw : value.from;
    const to = field === 'to' ? raw : value.to;
    onChange({[field]: raw, time: from || to ? 'custom' : 'all'});
  }

  return <div
    ref={ref}
    className="cg-pop"
    role="dialog"
    aria-label="更多筛选"
    tabIndex={-1}
    style={pos ? {left: pos.left, top: pos.top} : {left: 0, top: 0, opacity: 0}}
  >
    <div className="cg-pop-head">
      <b>更多筛选</b>
      <button type="button" className="cg-pop-x" aria-label="关闭更多筛选" onClick={() => closeRef.current()}><Icon name="close" size={14}/></button>
    </div>
    <div className="cg-pop-body">
      <fieldset>
        <legend>大小（MiB）</legend>
        <div className="cg-pop-row">
          <label>最小<input type="number" min="0" step="any" inputMode="decimal" placeholder="不限" value={value.minSize} onChange={e => onChange({minSize: e.target.value})}/></label>
          <label>最大<input type="number" min="0" step="any" inputMode="decimal" placeholder="不限" value={value.maxSize} onChange={e => onChange({maxSize: e.target.value})}/></label>
        </div>
      </fieldset>
      <fieldset>
        <legend>时长（秒）</legend>
        <div className="cg-pop-row">
          <label>最短<input type="number" min="0" step="1" inputMode="numeric" placeholder="不限" value={value.minDur} onChange={e => onChange({minDur: e.target.value})}/></label>
          <label>最长<input type="number" min="0" step="1" inputMode="numeric" placeholder="不限" value={value.maxDur} onChange={e => onChange({maxDur: e.target.value})}/></label>
        </div>
      </fieldset>
      <fieldset>
        <legend>来源</legend>
        <select className="cg-select" aria-label="来源数量" value={value.source} onChange={e => onChange({source: e.target.value as CandidateFilter['source']})}>
          {sourceOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </fieldset>
      <fieldset>
        <legend>自定义日期（自动切换到自定义时间）</legend>
        <div className="cg-pop-row">
          <label>从<input type="date" value={value.from} onChange={e => dateChange('from', e.target.value)}/></label>
          <label>到<input type="date" value={value.to} onChange={e => dateChange('to', e.target.value)}/></label>
        </div>
      </fieldset>
    </div>
    <p className="cg-pop-note">只筛选已加载内容；结果不足一屏时，底部加载标记会自动继续读取更早的媒体并套用当前条件。</p>
    <div className="cg-pop-foot">
      <button type="button" className="cg-btn soft" onClick={onReset}>重置全部筛选</button>
      <button type="button" className="cg-btn cg-primary" onClick={() => closeRef.current()}>完成</button>
    </div>
  </div>;
}
