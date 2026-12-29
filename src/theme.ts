export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

const STORAGE_KEY = 'tgd.theme';
const listeners = new Set<() => void>();
let watching = false;

function systemQuery(): MediaQueryList | null {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;
}

/** 读取外观偏好；不写入任何存储，加载阶段保持存储为空。 */
export function getThemePreference(): ThemePreference {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    if (value === 'light' || value === 'dark' || value === 'system') return value;
  } catch {
    /* 存储不可用时按跟随系统处理 */
  }
  return 'system';
}

export function resolveTheme(pref: ThemePreference = getThemePreference()): ResolvedTheme {
  if (pref === 'light' || pref === 'dark') return pref;
  return systemQuery()?.matches ? 'dark' : 'light';
}

export function applyTheme(pref: ThemePreference = getThemePreference()): ResolvedTheme {
  const resolved = resolveTheme(pref);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.dataset.theme = resolved;
    root.dataset.themePreference = pref;
    root.style.colorScheme = resolved;
  }
  return resolved;
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emit() {
  listeners.forEach(listener => listener());
}

/** 仅在用户明确选择主题时写入本机偏好。 */
export function setThemePreference(pref: ThemePreference): ResolvedTheme {
  try {
    if (pref === 'system') window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, pref);
  } catch {
    /* 存储不可用时仅当前会话生效 */
  }
  const resolved = applyTheme(pref);
  emit();
  return resolved;
}

export function initTheme(): ResolvedTheme {
  const resolved = applyTheme();
  if (!watching) {
    watching = true;
    systemQuery()?.addEventListener?.('change', () => {
      if (getThemePreference() === 'system') {
        applyTheme('system');
        emit();
      }
    });
  }
  return resolved;
}
