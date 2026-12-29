import {useEffect, useState, type ReactNode} from 'react';
import {
  getThemePreference,
  initTheme,
  resolveTheme,
  setThemePreference,
  subscribeTheme,
  type ResolvedTheme,
  type ThemePreference,
} from './theme';

const iconProps = {
  viewBox: '0 0 24 24',
  width: 14,
  height: 14,
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
  focusable: false,
};

const OPTIONS: {value: ThemePreference; label: string; title: string; icon: ReactNode}[] = [
  {value: 'light', label: '浅色', title: '浅色主题', icon: <svg {...iconProps}><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>},
  {value: 'dark', label: '深色', title: '深色主题', icon: <svg {...iconProps}><path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5 8.5 8.5 0 1 0 20.5 14.2z"/></svg>},
  {value: 'system', label: '系统', title: '跟随系统主题', icon: <svg {...iconProps}><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>},
];

/** 明暗主题切换：浅色、深色或跟随系统；偏好只在用户点击时写入本地存储。 */
export default function ThemeSwitch() {
  const [pref, setPref] = useState<ThemePreference>(() => getThemePreference());
  const [resolved, setResolved] = useState<ResolvedTheme>(() => resolveTheme());

  useEffect(() => {
    initTheme();
    const refresh = () => {
      setPref(getThemePreference());
      setResolved(resolveTheme());
    };
    const unsubscribe = subscribeTheme(refresh);
    const media = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    media?.addEventListener?.('change', refresh);
    return () => {
      unsubscribe();
      media?.removeEventListener?.('change', refresh);
    };
  }, []);

  function choose(value: ThemePreference) {
    setThemePreference(value);
    setPref(value);
    setResolved(resolveTheme(value));
  }

  return <div className="theme-switch" role="group" aria-label="外观主题">
    {OPTIONS.map(option => {
      const title = option.value === 'system'
        ? `跟随系统主题（当前${resolved === 'dark' ? '深色' : '浅色'}）`
        : option.title;
      return <button key={option.value} type="button" className="theme-option" title={title} aria-label={option.title} aria-pressed={pref === option.value} onClick={() => choose(option.value)}>
        {option.icon}
        <span className="theme-label">{option.label}</span>
      </button>;
    })}
  </div>;
}
