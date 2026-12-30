// 浏览器端设计验证夹具：只加载真实 React 组件，全部桌面 IPC 用本文件内的模拟对象替换。
// 不读取任何真实账号、凭据、本地文件或网络服务；数据均为明确标记的演示数据。
export default async function designFixture(mode = 'workspace') {
  const React = window.React = (await import('/node_modules/.vite/deps/react.js')).default;
  const {createRoot} = (await import('/node_modules/.vite/deps/react-dom_client.js')).default;
  const {desktop} = await import('/src/desktop.ts');
  const theme = await import('/src/theme.ts');
  const {default: App} = await import('/src/App.tsx');

  theme.initTheme();

  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  const flush = async (frames = 2) => {
    for (let i = 0; i < frames; i++) await new Promise(resolve => requestAnimationFrame(() => resolve()));
  };
  const wait = async (check, label, timeout = 6000) => {
    const started = performance.now();
    while (performance.now() - started < timeout) {
      let value;
      try { value = check(); } catch { value = undefined; }
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw Error(`timeout waiting for ${label}; visible=${document.body.innerText.slice(0, 240).replace(/\s+/g, ' ')}`);
  };

  const folder = {path: 'D:\\TelegramDownloads\\demo-fixture', free: 123456789012};
  const groupRows = [
    {id: '-1000000000001', title: '演示数据 · 设计验证超级群组名称很长用于检查窄窗口中的换行与省略显示', username: 'demo_fixture_group_with_a_rather_long_username_for_wrap_checks', kind: 'supergroup', archived: false, protected: false, favorite: true},
    {id: '-1000000000002', title: '演示数据 · 受保护频道', username: null, kind: 'channel', archived: true, protected: true, favorite: false},
    {id: '-1000000000003', title: '演示数据 · 普通群', username: 'demo_plain_group', kind: 'group', archived: false, protected: false, favorite: false},
  ];
  const now = Math.floor(Date.now() / 1000);
  const jobRows = [
    {id: 1, peer: '-1000000000001', message: 101, state: 'waiting', path: 'D:\\TelegramDownloads\\demo-fixture\\demo-group\\演示数据_很长很长很长很长很长很长很长很长的文件名_用于验证队列路径在窄窗口自动换行而不产生横向滚动_2026-12-28.jpg', bytes: 12345678, reason: null, attempt: 0, available: 0},
    {id: 2, peer: '-1000000000002', message: 102, state: 'paused', path: 'D:\\TelegramDownloads\\demo-fixture\\demo-group\\paused-demo.mp4', bytes: 98765432, reason: '演示数据：模拟磁盘余量不足', attempt: 1, available: 0},
    {id: 3, peer: '-1000000000003', message: 103, state: 'failed', path: 'D:\\TelegramDownloads\\demo-fixture\\demo-group\\failed-demo.webm', bytes: 45678, reason: '演示数据：模拟网络失败', attempt: 3, available: 0},
    {id: 4, peer: '-1000000000004', message: 104, state: 'cooldown', path: 'D:\\TelegramDownloads\\demo-fixture\\demo-group\\cooldown-demo.mp4', bytes: 22222, reason: null, attempt: 0, available: now + 3600},
    {id: 5, peer: '-1000000000005', message: 105, state: 'completed', path: 'D:\\TelegramDownloads\\demo-fixture\\demo-group\\completed-demo.jpg', bytes: 333333, reason: null, attempt: 1, available: 0},
  ];
  const canvas = document.createElement('canvas');
  canvas.width = 2;
  canvas.height = 2;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#087868';
  ctx.fillRect(0, 0, 2, 2);
  const png = canvas.toDataURL('image/png');
  const mediaRows = Array.from({length: 18}, (_, i) => ({
    id: i + 1,
    peer: '-1000000000001',
    message: 200 + i,
    name: i % 4 === 0 ? `演示数据_超长文件名_${'x'.repeat(36)}_${i}.jpg` : i % 4 === 1 ? `演示图片_${i}.png` : `demo_${i}.jpg`,
    format: i % 3 === 0 ? 'jpg' : i % 3 === 1 ? 'png' : 'webp',
    bytes: 100000 + i * 12345,
    finished: 1700000000 + i * 3600,
    favorite: i % 5 === 0,
    durationMs: null,
  }));
  const counts = n => ({ok: n, failed: 1, percent: Math.round(n / (n + 1) * 100), bytes: n * 1234567, saved: n * 12345});
  const report = {
    day: Array.from({length: 20}, (_, i) => ({label: `2026-12-${String(i + 1).padStart(2, '0')}`, counts: counts(5 + i)})),
    month: [{label: '2026-12', counts: counts(42)}],
    source: [{label: '演示数据 · 名称很长的来源群组用于核对表格内部滚动', counts: counts(40)}],
    format: [{label: 'JPG', counts: counts(12)}, {label: 'PNG', counts: counts(8)}],
    queue: {waiting: 1, paused: 1, failed: 1, cooldown: 1, completed: 1},
    total: counts(42),
    free: 123456789012,
    missing: 0,
    recent: [{name: `演示数据_${'y'.repeat(28)}.jpg`, finished: 1700000000, bytes: 1234567}],
  };
  const subscription = {
    id: 1,
    revision: 1,
    peer: '-1000000000001',
    paused: false,
    root: folder.path,
    options: {layout: '{group}/{file}', mode: 'recent', ascending: false, count: 5, formats: ['jpg', 'png', 'webp', 'mp4', 'webm', 'mkv'], minBytes: 0, maxBytes: 8589934592},
    schedule: null,
    runs: [{started: 1700000000, finished: 1700000010, result: '完成', added: 3, revision: 1}],
  };
  const calls = {queueList: 0, groups: 0, mediaPage: 0, stats: 0};

  Object.assign(desktop, {
    available: () => mode !== 'web',
    networkTotals: async () => window.__networkIdle ?? [Math.round(performance.now()*2097.152), Math.round(performance.now()*32.768)],
    startup: async () => ['0.1.0', mode === 'login' ? null : 'DEMO-ACCOUNT', mode === 'login' ? null : '127.0.0.1:10080', false],
    saveProxy: async (_account,proxy) => proxy,
    discardLogin: async () => false,
    login: async () => {},
    answer: async () => {},
    testProxy: async () => 42,
    folder: async () => folder,
    groups: async () => { calls.groups++; return {groups:groupRows,me:{title:'样例账号',username:'sample',avatar:null}}; },
    favorite: async () => {},
    queue: async (action, ids) => {
      if (action === 'list') { calls.queueList++; return {rows: jobRows, changed: 0}; }
      return {rows: jobRows, changed: ids.length};
    },
    quota: async () => ({daily: 20000000000, monthly: 600000000000, start: 0, end: 0, today: 1200000000, month: 4500000000, confirmed: 3400000000, day: '2026-12-28', open: true}),
    subscriptions: async () => [subscription],
    schedule: async () => [subscription],
    scan: async () => ({added: 0, limited: 0}),
    cancelScan: async () => true,
    bot: async () => ({running: false, status: '演示模拟：未启动，不含真实凭据'}),
    web: async () => ({running: false}),
    stats: async () => { calls.stats++; return report; },
    mediaPage: async () => { calls.mediaPage++; return {rows: mediaRows, more: false}; },
    mediaAction: async (_id, action) => action === 'thumb' ? png : '',
    indexDuration: async () => ({added: 0, unknown: 0}),
    repair: async () => 0,
    openMessage: async () => {},
    preview: async () => ({rows: [], bytes: 0, count: 0}),
    enqueue: async () => 0,
    remove: async () => false,
    run: async () => 0,
    videoUrl: () => '',
  });

  document.body.replaceChildren();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  if (mode === 'network') {
    const {default:Navigation} = await import('/src/Navigation.tsx');
    root.render(React.createElement('div',{className:'desk'},React.createElement(Navigation,{active:'groups',onChange:()=>{}})));
    await wait(()=>$('.desk-rail .rail-network'),'network rail');
    return {mode};
  }
  root.render(React.createElement(App));

  const isVisible = el => {
    if (!el || el.closest('[hidden]')) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden';
  };
  const rect = el => {
    const r = el.getBoundingClientRect();
    return {left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom), width: Math.round(r.width), height: Math.round(r.height)};
  };
  const overlap = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1.5 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1.5;

  function checkLayout() {
    const W = window.innerWidth;
    const H = window.innerHeight;
    const issues = [];
    const de = document.documentElement;
    if (de.scrollWidth > W + 1) issues.push(`document scrollWidth ${de.scrollWidth} > ${W}`);
    if (document.body.scrollWidth > W + 1) issues.push(`body scrollWidth ${document.body.scrollWidth} > ${W}`);
    const containers = ['.app-shell', '.app-chrome', '.app-bar', '.app-nav', '.desktop-main', '.login-card', '.web-card', '.groups', '.groups aside', '.groups article', '.view-panel:not([hidden])', '.queue', '.queue-list', '.media-library', '.media-grid-scroll', '.history-panel', '.groupList'];
    for (const selector of containers) {
      for (const el of $$(selector)) {
        if (!isVisible(el)) continue;
        if (el.scrollWidth > el.clientWidth + 1) issues.push(`${selector} content overflow ${el.scrollWidth}>${el.clientWidth}`);
        const r = rect(el);
        if (r.left < -1 || r.right > W + 1) issues.push(`${selector} rect ${r.left}..${r.right} outside 0..${W}`);
      }
    }
    const panels = $$('.view-panel').filter(isVisible);
    if (panels.length > 1) issues.push(`${panels.length} view panels visible`);
    if ($('.app-nav')) {
      if (panels.length !== 1) issues.push(`expected 1 visible panel, got ${panels.length}`);
      const active = $('.app-nav .nav-item[aria-current="page"]');
      const expected = active ? ({'群组与频道': 'groups', '媒体库': 'library', '下载队列': 'activity', '历史与订阅': 'activity'})[active.textContent.trim()] : null;
      if (!active || panels[0]?.dataset.panel !== expected) issues.push(`active nav ${active?.textContent.trim()} does not match panel ${panels[0]?.dataset.panel}`);
      const navItems = $$('.app-nav .nav-item').filter(isVisible);
      if (navItems.length !== 4) issues.push(`expected 4 nav items, got ${navItems.length}`);
      for (const item of navItems) {
        const r = rect(item);
        if (r.left < -1 || r.right > W + 1) issues.push(`nav item outside viewport ${item.textContent.trim()}`);
        if (item.scrollWidth > item.clientWidth + 1) issues.push(`nav item clipped ${item.textContent.trim()} ${item.scrollWidth}>${item.clientWidth}`);
      }
      for (let i = 0; i < navItems.length; i++) for (let j = i + 1; j < navItems.length; j++) {
        if (overlap(rect(navItems[i]), rect(navItems[j]))) issues.push(`nav items overlap ${i}/${j}`);
      }
    }
    const barChildren = $$('.app-bar > *').filter(isVisible);
    for (let i = 0; i < barChildren.length; i++) for (let j = i + 1; j < barChildren.length; j++) {
      if (overlap(rect(barChildren[i]), rect(barChildren[j]))) issues.push(`app-bar children overlap ${i}/${j}`);
    }
    const headerChildren = $$('.web-app header > *').filter(isVisible);
    for (let i = 0; i < headerChildren.length; i++) for (let j = i + 1; j < headerChildren.length; j++) {
      if (overlap(rect(headerChildren[i]), rect(headerChildren[j]))) issues.push(`web header children overlap ${i}/${j}`);
    }
    const aside = $('.groups aside');
    const article = $('.groups article');
    if (isVisible(aside) && isVisible(article) && overlap(rect(aside), rect(article))) issues.push('aside/article overlap');
    const chrome = $('.app-chrome');
    const main = $('.desktop-main');
    if (isVisible(chrome) && isVisible(main) && rect(chrome).bottom > rect(main).top + 1.5) issues.push(`chrome overlaps main ${rect(chrome).bottom}>${rect(main).top}`);
    if ($('.app-chrome')) {
      for (const child of $$('.app-bar > *, .app-nav .nav-item').filter(isVisible)) {
        const r = rect(child);
        if (r.left < -1 || r.right > W + 1) issues.push(`chrome child outside viewport ${child.className}`);
      }
    }
    const controls = $$('button, input:not([type=hidden]), select, textarea, summary, [tabindex]').filter(isVisible).filter(el => !el.closest('dialog:not([open])'));
    for (const control of controls) {
      const r = rect(control);
      if (r.left < -1 || r.right > W + 1) issues.push(`control outside viewport ${control.tagName}.${control.className} ${r.left}..${r.right}`);
      if (r.width <= 0 || r.height <= 0) issues.push(`control has zero size ${control.tagName}.${control.className}`);
    }
    const labels = $$('button, summary, legend, .brand-name, .status-pill, .theme-label, .queue-hint, .queue-sub, .media-hint, .groups aside p, .groups article > p').filter(isVisible);
    for (const label of labels) {
      const style = getComputedStyle(label);
      if (label.scrollWidth > label.clientWidth + 1 && style.overflow !== 'visible' && style.textOverflow !== 'ellipsis') {
        issues.push(`text clipped ${label.tagName}.${label.className} ${label.scrollWidth}>${label.clientWidth}`);
      }
    }
    return {ok: issues.length === 0, issues, viewport: {width: W, height: H, dpr: window.devicePixelRatio}, scrollWidth: de.scrollWidth, view: $('[data-view]')?.dataset.view ?? null, activePanel: panels[0]?.dataset.panel ?? null, title: document.title};
  }

  function parseColor(value) {
    const match = String(value).replace('#', '').match(/^([0-9a-f]{6})$/i) || null;
    if (match) return [parseInt(match[1].slice(0, 2), 16), parseInt(match[1].slice(2, 4), 16), parseInt(match[1].slice(4, 6), 16)];
    const rgb = String(value).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    return rgb ? [+rgb[1], +rgb[2], +rgb[3]] : null;
  }
  function luminance(rgb) {
    const c = rgb.map(v => {
      const x = v / 255;
      return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  function contrast(a, b) {
    const la = luminance(a);
    const lb = luminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }
  function contrastReport() {
    const cs = getComputedStyle(document.documentElement);
    const variable = name => parseColor(cs.getPropertyValue(name).trim());
    const pairs = [
      ['--ink', '--surface'], ['--ink', '--bg'], ['--ink-soft', '--surface'],
      ['--ink-muted', '--surface'], ['--ink-muted', '--surface-muted'],
      ['--ink-faint', '--surface'], ['--ink-faint', '--surface-muted'],
      ['--accent-ink', '--surface'], ['--accent-ink', '--accent-soft'],
      ['--on-accent', '--accent'], ['--danger', '--danger-soft'], ['--danger', '--surface'],
      ['--warn', '--warn-soft'], ['--warn', '--surface'], ['--info', '--info-soft'], ['--info', '--surface'],
      ['--neutral', '--neutral-soft'], ['--neutral-muted', '--neutral-soft-muted'],
      ['--hero-ink', '--hero-to'], ['--hero-muted', '--hero-to'],
    ];
    const largePairs = [['--hero-tag', '--hero-to'], ['--focus', '--bg'], ['--focus', '--surface'], ['--focus-hero', '--hero-to']];
    const results = [];
    for (const [fg, bg] of pairs) {
      const a = variable(fg);
      const b = variable(bg);
      if (!a || !b) { results.push({pair: `${fg}/${bg}`, ratio: 0, min: 4.5, ok: false}); continue; }
      const ratio = contrast(a, b);
      results.push({pair: `${fg}/${bg}`, ratio: Math.round(ratio * 100) / 100, min: 4.5, ok: ratio >= 4.5});
    }
    for (const [fg, bg] of largePairs) {
      const a = variable(fg);
      const b = variable(bg);
      if (!a || !b) { results.push({pair: `${fg}/${bg}`, ratio: 0, min: 3, ok: false}); continue; }
      const ratio = contrast(a, b);
      results.push({pair: `${fg}/${bg}`, ratio: Math.round(ratio * 100) / 100, min: 3, ok: ratio >= 3});
    }
    return results;
  }
  function themeState() {
    const rootStyle = getComputedStyle(document.documentElement);
    const colorOf = (selector, property) => {
      const el = $(selector);
      return el ? getComputedStyle(el)[property] : null;
    };
    return {
      theme: document.documentElement.dataset.theme,
      preference: document.documentElement.dataset.themePreference,
      stored: window.localStorage.getItem('tgd.theme'),
      storageLength: window.localStorage.length,
      inlineColorScheme: document.documentElement.style.colorScheme,
      bodyBg: colorOf('body', 'backgroundColor'),
      barColor: colorOf('.app-bar', 'color'),
      cardBg: colorOf('.groups', 'backgroundColor') ?? colorOf('.login-card', 'backgroundColor'),
      inputBg: colorOf('.groups input, .login-card input', 'backgroundColor'),
      queueBg: colorOf('.queue', 'backgroundColor'),
      libraryBg: colorOf('.media-library', 'backgroundColor'),
      pressed: $$('.theme-option[aria-pressed="true"]').map(el => el.getAttribute('aria-label')),
      systemTitle: $('.theme-option[aria-label="跟随系统主题"]')?.title ?? null,
      contrasts: contrastReport(),
      colorScheme: rootStyle.colorScheme,
    };
  }
  async function clickTheme(label) {
    const button = $(`.theme-option[aria-label="${label}"]`);
    if (!button) throw Error(`missing theme option ${label}`);
    button.click();
    await flush(2);
    return themeState();
  }
  async function activate(view) {
    const buttons = $$('.app-nav .nav-item');
    const index = {groups: 0, library: 1, queue: 2, history: 3}[view];
    if (!buttons[index]) throw Error(`missing nav button ${view}`);
    if (buttons[index].getAttribute('aria-current') !== 'page') {
      buttons[index].click();
      await flush(3);
    }
    return buttons[index].getAttribute('aria-current');
  }

  const api = {mode, calls, checkLayout, themeState, clickTheme, activate, wait, flush, isVisible, rect, theme};
  window.__design = api;

  if (mode === 'workspace') {
    await wait(() => $('.app-nav .nav-item') && $('.groups'), 'workspace shell');
    await flush(3);
    api.showLogin = async () => {
      root.unmount();
      host.remove();
      Object.assign(desktop, {startup: async () => ['0.1.0', null, null, false]});
      const loginHost = document.body.appendChild(document.createElement('div'));
      const loginRoot = createRoot(loginHost);
      loginRoot.render(React.createElement(App));
      await wait(() => $('.login-card') && $('.theme-switch'), 'login card');
      await flush(3);
      return {
        status: $('.status-pill')?.textContent ?? '',
        fields: $$('.login-card input').map(input => input.name || input.type),
        buttons: $$('.login-card button').map(button => button.textContent.trim()),
        nav: !!$('.app-nav'),
        heading: $('.login-card h1')?.textContent ?? '',
      };
    };
    const refs = {};
    api.prepareAll = async () => {
      const folderButton = $$('.groups aside button').find(button => button.textContent.includes('选择媒体目录'));
      folderButton.click();
      await wait(() => $('.groups aside .path')?.textContent.includes('demo-fixture'), 'folder path');
      const readButton = $$('.groups aside button').find(button => button.textContent.includes('读取群组'));
      readButton.click();
      await wait(() => $$('.group-entry').length === groupRows.length, 'group rows');
      await wait(() => $$('.queue-row').length === jobRows.length, 'queue rows');
      for (const details of $$('.groups aside details')) {
        if (!details.open) details.querySelector(':scope > summary')?.click();
      }
      const groupDetails = $('.group-entry details');
      if (groupDetails && !groupDetails.open) groupDetails.querySelector('summary').click();
      await activate('queue');
      await wait(() => $('.queue-row'), 'visible queue');
      const preview = $$('details.links').find(details => details.textContent.includes('消息链接预览'));
      const overview = $$('details.links').find(details => details.textContent.includes('下载概览与统计'));
      if (preview && !preview.open) preview.querySelector('summary').click();
      if (overview && !overview.open) overview.querySelector('summary').click();
      await wait(() => $('table tbody tr'), 'overview stats');
      await activate('library');
      await wait(() => $('.media-library[open] .media-card .media-thumb-img'), 'media cards and thumbnails');
      await activate('history');
      const readSubs = $$('button').find(button => button.textContent.includes('读取本机订阅'));
      readSubs.click();
      await wait(() => $('.history-panel details summary')?.textContent.includes('群 -1000000000001'), 'subscription entry');
      const subDetails = $('.history-panel details');
      if (subDetails && !subDetails.open) subDetails.querySelector('summary').click();
      await flush(3);
      await activate('groups');
      await flush(2);
      refs.queue = $('.queue');
      refs.library = $('.media-library');
      refs.history = $('.history-panel');
      refs.preview = preview;
      refs.overview = overview;
      return {
        groups: $$('.group-entry').length,
        queueRows: $$('.queue-row').length,
        mediaCards: $$('.media-card:not(.media-skeleton-card)').length,
        mediaImgs: $$('.media-thumb-img').length,
        subscriptions: $$('.history-panel details').length,
        overviewRows: $$('table tbody tr').length,
        queueListCalls: calls.queueList,
      };
    };
    api.state = () => {
      const active = $('.app-nav .nav-item[aria-current="page"]');
      return {
        activeLabel: active?.textContent.trim() ?? '',
        panels: $$('.view-panel').map(panel => ({panel: panel.dataset.panel, hidden: panel.hidden, visible: isVisible(panel)})),
        sameQueue: refs.queue === $('.queue') && !!refs.queue,
        sameLibrary: refs.library === $('.media-library') && !!refs.library,
        sameHistory: refs.history === $('.history-panel') && !!refs.history,
        queueListCalls: calls.queueList,
        queueRows: $$('.queue-row').length,
        mediaCards: $$('.media-card:not(.media-skeleton-card)').length,
        libraryOpen: !!$('.media-library[open]'),
        activeElement: document.activeElement?.textContent?.trim() ?? '',
        activeIsCurrent: document.activeElement?.getAttribute?.('aria-current') ?? null,
        focusVisible: !!document.activeElement?.matches?.(':focus-visible'),
        focusOutline: document.activeElement ? {
          width: getComputedStyle(document.activeElement).outlineWidth,
          style: getComputedStyle(document.activeElement).outlineStyle,
          color: getComputedStyle(document.activeElement).outlineColor,
        } : null,
        viewPanel: $('.view-panel:not([hidden])')?.dataset.panel ?? null,
      };
    };
    api.motion = () => {
      const panel = $('.view-panel:not([hidden])');
      const nav = $('.app-nav .nav-item');
      const themeOption = $('.theme-option');
      return {
        panelAnimation: panel ? getComputedStyle(panel).animationName : null,
        navTransition: nav ? getComputedStyle(nav).transitionDuration : null,
        themeTransition: themeOption ? getComputedStyle(themeOption).transitionDuration : null,
        reduced: matchMedia('(prefers-reduced-motion: reduce)').matches,
      };
    };
    api.focusNav = index => {
      const buttons = $$('.app-nav .nav-item');
      buttons[index].focus();
      return buttons[index].textContent.trim();
    };
    api.keyNav = key => {
      const el = document.activeElement;
      el.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}));
    };
  }
  if (mode === 'login') {
    await wait(() => $('.login-card') && $('.theme-switch'), 'login card');
    await flush(3);
  }
  return {mode, theme: document.documentElement.dataset.theme};
}
