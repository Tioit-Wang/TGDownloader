import type {ReactNode} from 'react';

const glyphs: Record<string, ReactNode> = {
  play: <path d="M8 5.2v13.6L19 12 8 5.2z"/>,
  eye: <><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/></>,
  image: <><rect x="3" y="3" width="18" height="18" rx="2.5"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></>,
  video: <><rect x="2.5" y="4.5" width="19" height="15" rx="3"/><path d="M10 9l5 3-5 3V9z"/></>,
  gif: <><rect x="2.5" y="5" width="19" height="14" rx="3"/><path d="M10 10.2a2 2 0 1 0 0 3.6h.8v-1.9h-1M13.6 9.6v4.8M16.6 14.4v-4.8h2.6"/></>,
  audio: <><path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.4"/><circle cx="16.5" cy="16" r="2.4"/></>,
  file: <><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></>,
  star: <path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8L3.6 9.7l5.8-.8L12 3.6z"/>,
  check: <path d="M5 12.6l4.4 4.4L19 7.4"/>,
  search: <><circle cx="11" cy="11" r="7"/><path d="M20.2 20.2L16 16"/></>,
  close: <path d="M6 6l12 12M18 6L6 18"/>,
  grid: <><rect x="3" y="3" width="7.5" height="7.5" rx="1.8"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.8"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.8"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.8"/></>,
  list: <><path d="M8.5 6h11.5M8.5 12h11.5M8.5 18h11.5"/><circle cx="4.2" cy="6" r="1"/><circle cx="4.2" cy="12" r="1"/><circle cx="4.2" cy="18" r="1"/></>,
  sparkle: <><path d="M11 3.5l1.7 4.8 4.8 1.7-4.8 1.7L11 16.5l-1.7-4.8L4.5 10l4.8-1.7L11 3.5z"/><path d="M18.2 14.6l.6 1.7 1.7.6-1.7.6-.6 1.7-.6-1.7-1.7-.6 1.7-.6.6-1.7z"/></>,
  sliders: <><path d="M4 7h9.5M18.5 7H20M4 17h1.5M10.5 17H20"/><circle cx="16" cy="7" r="2.2"/><circle cx="8" cy="17" r="2.2"/></>,
  download: <><path d="M12 4v11"/><path d="M7 11l5 5 5-5"/><path d="M5 20h14"/></>,
  folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>,
  layers: <><path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3.5 12.2L12 16.8l8.5-4.6"/><path d="M3.5 16.2L12 20.8l8.5-4.6"/></>,
  clock: <><circle cx="12" cy="12" r="8.6"/><path d="M12 7.2v5l3.2 2"/></>,
  alert: <><path d="M12 4l9 16H3L12 4z"/><path d="M12 10v4"/><path d="M12 17v.5"/></>,
  chevron: <path d="M6.5 9.2l5.5 5.6 5.5-5.6"/>,
  select: <><rect x="3.5" y="3.5" width="17" height="17" rx="4"/><path d="M8 12.3l2.8 2.8L16 9.6"/></>,
  more: <><circle cx="5.5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="18.5" cy="12" r="1.2"/></>,
};

export type IconName = keyof typeof glyphs;

export function kindIcon(kind: 'video'|'image'|'gif'|'audio'|'file'): IconName {
  return kind;
}

export function Icon({name, size = 16, filled = false}: {name: IconName; size?: number; filled?: boolean}) {
  return <svg className="cg-ico" viewBox="0 0 24 24" width={size} height={size} fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={filled ? 1.3 : 1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{glyphs[name]}</svg>;
}
