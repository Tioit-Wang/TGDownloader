// Test-only Tauri boundary for T4a S4 / T5d manual save-copy UI.
// Pure synthetic rows and a temporary browser; no real account, disk, network or build output.
import {createElement as h, useState} from 'react';
import {createRoot} from 'react-dom/client';
import '../src/App.css';
import '../src/Groups.css';
import LinkPreview from '../src/LinkPreview.tsx';
import {useMedia} from '../src/mediaContext.ts';

const probe = window.probe = {
  rows: [], preview: null, previewCount: 1,
  calls: [], ipc: [], manualCalls: [], transfers: [], errors: [], nav: [],
  failManual: false, holdManual: false, releaseManual: null, failAction: null,
  manualRow: {line: 1, peer: '-1001000000501', message_id: 501, media_id: 'document:501', size: 1234, kind: 'video', title: '合成视频', path: '-1001000000501/501_document_501.mp4'},
};

function resetProbe() {
  probe.calls = [];
  probe.ipc = [];
  probe.manualCalls = [];
  probe.transfers = [];
  probe.errors = [];
  probe.nav = [];
  probe.preview = null;
  probe.previewCount = 1;
  probe.previewCalls = 0;
  probe.failManual = false;
  probe.holdManual = false;
  probe.releaseManual = null;
  probe.failAction = null;
}

window.__t4aInvoke = async (cmd, args = {}) => {
  probe.ipc.push(cmd);
  if (cmd === 'queue_action') {
    if (args.action === 'list') return {rows: structuredClone(probe.rows), changed: 0};
    const ids = [...(args.ids ?? [])];
    probe.calls.push([args.action, ids]);
    if (probe.failAction === args.action) {
      probe.failAction = null;
      throw Error('合成队列失败');
    }
    const next = {pause: 'paused', resume: 'waiting', cancel: 'cancelled', retry: 'waiting'}[args.action];
    probe.rows = probe.rows.map(row => ids.includes(row.id) ? {...row, state: next ?? row.state} : row);
    return {rows: structuredClone(probe.rows), changed: ids.length};
  }
  if (cmd === 'preview_links') {
    probe.previewCalls++;
    if (!probe.preview) throw Error('缺少合成预览');
    return structuredClone(probe.preview);
  }
  if (cmd === 'download_preview' || cmd === 'enqueue_group') {
    probe.manualCalls.push({cmd, args: structuredClone(args)});
    if (probe.holdManual) {
      probe.holdManual = false;
      await new Promise(resolve => { probe.releaseManual = resolve; });
    }
    if (probe.failManual) {
      probe.failManual = false;
      throw Error('合成手动提交失败');
    }
    return cmd === 'enqueue_group' ? args.choices.length : (args.indices?.length ?? probe.previewCount);
  }
  if (cmd === 'download_quota') {
    return {daily: 1_000_000_000, monthly: 10_000_000_000, start: 0, end: 0, today: 0, month: 0, confirmed: 0, day: '合成日', open: true};
  }
  if (cmd === 'preview_cache') return null;
  if (cmd === 'media_covers') {
    const row = mixedRows().find(item => item.state === 'downloading');
    const choice = args.choices?.[0];
    if (args.peer !== row.peer || args.choices?.length !== 1 || choice.message_id !== row.message ||
        choice.media_id !== row.media_id || choice.size !== row.bytes) {
      probe.errors.push('media_covers:invalid');
      throw Error('unexpected synthetic queue cover');
    }
    return [null];
  }
  if (cmd === 'media_page') {
    const filter = args.filter;
    const scope = JSON.stringify(['demo-user', 'demo-root']);
    if (!filter || filter.workspaceScope !== scope || !Number.isSafeInteger(filter.coverId) || filter.coverId <= 0) {
      probe.errors.push('media_page:invalid');
      throw Error('invalid synthetic media_page filter');
    }
    const row = probe.rows.find(item => item.id === filter.coverId && item.state === 'completed' && /\.(mp4|webm|mkv)$/i.test(item.path));
    if (!row) return {rows: [], more: false};
    return {rows: [{
      id: row.id, peer: row.peer, message: row.message, media_id: row.media_id,
      name: row.path.split('/').pop(), format: row.path.split('.').pop().toLowerCase(),
      bytes: row.bytes, finished: 0, favorite: false, durationMs: null,
      coverKey: row.id.toString(16).padStart(64, '0'),
    }], more: false};
  }
  if (cmd === 'transfer_policy') {
    probe.transfers.push(structuredClone(args));
    return null;
  }
  probe.errors.push(cmd);
  throw Error('unexpected IPC: ' + cmd);
};
window.__TAURI_INTERNALS__ = {invoke: (cmd, args) => window.__t4aInvoke(cmd, args)};

const root = createRoot(document.getElementById('root'));
const q = selector => document.querySelector(selector);
const qa = selector => [...document.querySelectorAll(selector)];
const text = node => node?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const wait = async (fn, label, timeout = 6000) => {
  const started = performance.now();
  for (;;) {
    let value;
    try { value = fn(); } catch { value = false; }
    if (value) return value;
    if (performance.now() - started > timeout) throw Error(`timeout: ${label}; body=${document.body.innerText.slice(-160)}`);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
};
const check = (value, label, detail = '') => { if (!value) throw Error(label + (detail ? ' ' + detail : '')); return true; };
const setInput = (element, value) => {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, value);
  element.dispatchEvent(new Event('input', {bubbles: true}));
};
const setSelect = (element, value) => {
  element.value = value;
  element.dispatchEvent(new Event('change', {bubbles: true}));
};

const makeRow = (id, state, extra = {}) => ({
  id, peer: String(-1001000000000 - id), message: id * 10, media_id: 'document:' + id,
  bytes: 1024 * id, path: `demo/file-${id}.mp4`, attempt: 1, state, reason: null, available: 0,
  origin: 'manual', started: false, dedupMark: false, ...extra,
});
const idsOf = () => qa('.qc-card').map(node => Number(node.dataset.id)).join(',');
const card = id => q(`.qc-card[data-id="${id}"]`);
const tabs = () => qa('.qc-tab');
const tabByName = label => tabs().find(button => text(button.querySelector('.qc-tab-label')) === label);
const sourceChip = origin => q(`.qc-source-chip[data-origin="${origin}"]`);
const sourceCounts = () => Object.fromEntries(qa('.qc-source-chip').map(button => [button.dataset.origin, text(button.querySelector('.qc-source-count'))]));
const tabCounts = () => qa('.qc-tab-count').map(node => text(node)).join(',');
const selectedCount = () => Number(text(q('.queue-selected'))?.match(/\d+/)?.[0] ?? -1);
const resultCount = () => Number(text(q('.qc-result'))?.match(/\d+/)?.[0] ?? -1);
const batchButton = label => qa('.qc-batch-btn').find(button => text(button).startsWith(label));
const noticeText = () => text(q('.save-copy-notice'));
const alertText = () => text(q('[role="alert"]'));

let mountId = 0;
let manualKey = 0;
let manualProps = null;

async function renderTree(tree) {
  root.render(h('div', {className: 'desk'}, h('main', {className: 'desk-pane'}, tree)));
  await tick();
}
async function unmount() {
  root.render(null);
  await tick();
}

function ManualHost(props) {
  const [busy, setBusy] = useState(false);
  probe.setHostBusy = setBusy;
  return h(LinkPreview, {...props, busy, setBusy});
}
function ManualLauncher() {
  const media = useMedia();
  return h('button', {type: 'button', id: 'manual-download', onClick: () => { void media.download([probe.manualRow]); }}, '合成手动下载');
}
function manualTree(key, props) {
  return h(ManualHost, {key, ...props}, h(ManualLauncher));
}
function renderManual(directory = 'demo-root') {
  manualKey++;
  manualProps = {
    user: 'demo-user', directory, peers: [], enabled: true, proxy: '127.0.0.1:1',
    view: 'groups', category: '下载规则', settings: () => {}, navigate: view => probe.nav.push(view),
    searchText: '', localOnly: false,
  };
  return renderTree(manualTree('manual-' + manualKey, manualProps));
}
function rerenderManualDirectory(directory) {
  manualProps = {...manualProps, directory};
  return renderTree(manualTree('manual-' + manualKey, manualProps));
}
function queueTree(key) {
  return h(LinkPreview, {
    key, user: 'demo-user', directory: 'demo-root', peers: [], enabled: true, proxy: '',
    busy: false, setBusy: () => {}, view: 'queue', category: '传输与额度',
    settings: () => {}, navigate: () => {}, searchText: '', localOnly: false,
  });
}
async function openQueue(rows) {
  resetProbe();
  probe.rows = rows.map(row => ({...row}));
  await unmount();
  await renderTree(queueTree('queue-' + (++mountId)));
  await wait(() => q('#queue-title'), 'queue title');
  await wait(() => qa('.qc-card').length > 0 || q('.qc-empty'), 'queue rows');
}
async function openManual() {
  resetProbe();
  probe.rows = [];
  await unmount();
  await renderManual('demo-root');
  await wait(() => q('.save-copy-option') && q('#manual-download'), 'manual surface');
  await wait(() => !saveBox().disabled, 'save copy option enabled');
  // Let mount-only effects (workspace reset) settle before a scripted click, mirroring a real user.
  await new Promise(resolve => setTimeout(resolve, 60));
  await wait(() => !saveBox().disabled, 'save copy option still enabled');
}
const saveBox = () => q('.save-copy-option .save-copy-check');
const saveOption = () => q('.save-copy-option');

const mixedRows = () => [
  makeRow(101, 'waiting', {origin: 'manual', started: false, path: 'manual/wait.mp4'}),
  makeRow(102, 'waiting', {origin: 'history', started: false, path: 'history/wait.mp4'}),
  makeRow(103, 'waiting', {origin: 'subscription', started: false, path: 'subscription/wait.mp4'}),
  makeRow(104, 'downloading', {origin: 'subscription', started: true, path: 'subscription/live.mp4'}),
  makeRow(105, 'failed', {origin: 'bot', started: false, path: 'bot/fail.mp4', reason: 'Bot 提交已失效'}),
  makeRow(106, 'completed', {origin: undefined, started: undefined, dedupMark: undefined, path: 'legacy/done.mp4'}),
  makeRow(107, 'waiting', {origin: 'subscription', started: false, dedupMark: true, path: 'subscription/similar.mp4'}),
  makeRow(108, 'paused', {origin: 'subscription', started: true, path: 'subscription/paused.mp4', reason: '订阅授权已撤销'}),
  makeRow(109, 'completed', {origin: 'legacy', started: true, path: 'legacy/old-done.mp4'}),
  makeRow(110, 'cancelled', {origin: 'subscription', started: false, path: 'hidden/cancelled.mp4'}),
];

async function phaseQueueMixed() {
  await openQueue(mixedRows());
  await wait(() => qa('.qc-card').length === 9, 'nine visible mixed cards');
  check(tabCounts() === '9,6,2,1', 'mixed tab counts ' + tabCounts());
  check(idsOf() === '101,102,103,104,105,106,107,108,109', 'mixed card ids ' + idsOf());
  const expected = {101: 'manual', 102: 'history', 103: 'subscription', 104: 'subscription', 105: 'bot', 106: 'legacy', 107: 'subscription', 108: 'subscription', 109: 'legacy'};
  for (const [id, origin] of Object.entries(expected)) {
    const badge = card(id)?.querySelector('.qc-origin');
    check(badge?.dataset.origin === origin, `origin normalized #${id} ${badge?.dataset.origin}`);
    check(text(badge).includes('来源') && text(badge).includes({manual: '手动', history: '历史', subscription: '订阅', bot: 'Bot', legacy: '旧记录'}[origin]), `origin label #${id} ${text(badge)}`);
  }
  check(card(106).querySelector('.qc-flag') === null, 'missing legacy fields do not invent flags');
  check(text(card(101).querySelector('.qc-flag-unstarted')) === '未起传', 'unstarted badge');
  check(text(card(104).querySelector('.qc-flag-started')) === '已起传', 'started badge');
  check(text(card(107).querySelector('.qc-flag-dedup')) === '疑似重复', 'dedup mark badge');
  check(card(103).querySelector('.qc-flag-dedup') === null, 'dedup false hidden');
  check(text(card(101).querySelector('.qc-dispatch')).includes('未派发原因') && text(card(101).querySelector('.qc-dispatch')).includes('手动任务'), 'manual waiting reason note');
  check(text(card(102).querySelector('.qc-dispatch')).includes('历史批量任务'), 'history waiting reason note');
  check(text(card(103).querySelector('.qc-dispatch')).includes('尚未起传') && text(card(103).querySelector('.qc-dispatch')).includes('订阅授权'), 'subscription waiting reason note');
  check(card(104).querySelector('.qc-dispatch') === null && card(104).querySelector('.qc-reason') === null, 'started downloading has no derived note');
  check(text(card(105).querySelector('.qc-reason')) === 'Bot 提交已失效' && card(105).querySelector('.qc-dispatch') === null, 'backend reason wins');
  check(text(card(108).querySelector('.qc-reason')) === '订阅授权已撤销' && card(108).querySelector('.qc-dispatch') === null, 'revoked subscription reason');
  check(card(106).querySelector('.qc-dispatch') === null && card(109).querySelector('.qc-dispatch') === null, 'completed rows have no dispatch note');
  check(sourceCounts().all === '9' && sourceCounts().manual === '1' && sourceCounts().history === '1' && sourceCounts().subscription === '4' && sourceCounts().bot === '1' && sourceCounts().legacy === '2', 'source counts ' + JSON.stringify(sourceCounts()));
  check(sourceChip('all').getAttribute('aria-pressed') === 'true', 'all sources selected initially');
  const search = q('.qc-search input[type="search"]');
  setInput(search, '手动');
  await wait(() => resultCount() === 1 && idsOf() === '101', 'search by origin label');
  setInput(search, '未起传');
  await wait(() => resultCount() === 6 && idsOf() === '101,102,103,105,106,107', 'search by started state ' + idsOf());
  setInput(search, '');
  await wait(() => resultCount() === 9, 'search cleared');
  sourceChip('subscription').click();
  await wait(() => resultCount() === 4 && idsOf() === '103,104,107,108', 'source filter subscription ' + idsOf());
  check(sourceChip('subscription').getAttribute('aria-pressed') === 'true' && sourceChip('all').getAttribute('aria-pressed') === 'false', 'source pressed state');
  check(tabCounts() === '4,4,0,0', 'tabs scoped by source ' + tabCounts());
  q('.qc-check-all input').click();
  await wait(() => selectedCount() === 4, 'select all in subscription');
  check(text(batchButton('暂停')) === '暂停 · 3', 'pause count in subscription ' + text(batchButton('暂停')));
  check(text(batchButton('取消')) === '取消 · 4', 'cancel count in subscription');
  sourceChip('all').click();
  await wait(() => resultCount() === 9 && selectedCount() === 4, 'selection survives source UNION only for still visible cards');
  sourceChip('subscription').click();
  await wait(() => resultCount() === 4, 'back to subscription');
  q('.qc-check-all input').click();
  await wait(() => selectedCount() === 0, 'clear selection');
  sourceChip('all').click();
  await wait(() => resultCount() === 9, 'back to all sources');
  check(qa('.qc-card').every(node => node.querySelector('.qc-media .qc-media-type') && node.querySelector('.qc-check input[type="checkbox"]')), 'cards keep media face and selection control');
  const box = id => card(id).querySelector('.qc-check input[type="checkbox"]');
  box(101).click();
  await wait(() => selectedCount() === 1, 'first card checkbox selected');
  box(103).click();
  await wait(() => selectedCount() === 2 && card(101).classList.contains('is-selected') && card(103).classList.contains('is-selected'), 'card checkbox multi-select');
  check(text(batchButton('暂停')) === '暂停 · 2' && text(batchButton('取消')) === '取消 · 2', 'multi-select batch scope ' + text(batchButton('暂停')) + ' ' + text(batchButton('取消')));
  box(101).click();
  await wait(() => selectedCount() === 1, 'first card checkbox cleared');
  box(103).click();
  await wait(() => selectedCount() === 0, 'card checkbox multi-select cleared');
  check(probe.errors.length === 0, 'unexpected IPC mixed ' + probe.errors.join(','));
  return 'mixed sources, origin labels, started/dedup badges, derived reasons, search/filter counts';
}

async function phaseQueueCombined() {
  const rows = [
    makeRow(201, 'waiting', {origin: 'manual', started: false, path: 'manual/a.mp4'}),
    makeRow(202, 'waiting', {origin: 'subscription', started: false, path: 'subscription/b.mp4'}),
    makeRow(203, 'failed', {origin: 'subscription', started: true, path: 'subscription/fail.mp4', reason: '网络错误'}),
    makeRow(204, 'paused', {origin: 'subscription', started: false, path: 'subscription/paused.mp4', reason: '订阅暂停'}),
    makeRow(205, 'completed', {origin: 'subscription', started: true, path: 'subscription/done.mp4'}),
    makeRow(206, 'failed', {origin: 'bot', started: false, path: 'bot/fail.mp4', reason: 'Bot 提交失败'}),
    makeRow(207, 'waiting', {origin: 'history', started: false, path: 'history/a.mp4'}),
  ];
  await openQueue(rows);
  await wait(() => qa('.qc-card').length === 7, 'combined cards');
  tabByName('异常').click();
  await wait(() => resultCount() === 2 && idsOf() === '203,206', 'issue tab ' + idsOf());
  check(JSON.stringify(sourceCounts()) === JSON.stringify({all: '2', manual: '0', history: '0', subscription: '1', bot: '1', legacy: '0'}), 'source counts within issue tab ' + JSON.stringify(sourceCounts()));
  sourceChip('subscription').click();
  await wait(() => resultCount() === 1 && idsOf() === '203', 'issue + subscription ' + idsOf());
  check(sourceChip('subscription').getAttribute('aria-pressed') === 'true', 'combined source pressed');
  check(tabCounts() === '4,2,1,1', 'source scoped tabs ' + tabCounts());
  const search = q('.qc-search input[type="search"]');
  setInput(search, '网络');
  await wait(() => resultCount() === 1 && idsOf() === '203', 'combined search match');
  setInput(search, '不存在');
  await wait(() => !!q('.qc-empty-filter'), 'combined empty state');
  check(text(q('.qc-empty-title')) === '没有匹配的任务', 'empty title');
  const emptyText = text(q('.qc-empty-text'));
  check(emptyText.includes('且属于“异常”') && emptyText.includes('且来源为“订阅”'), 'empty explains combined filters: ' + emptyText);
  check(text(q('.qc-empty-filter button')) === '查看全部任务', 'reset action');
  // Leave a clean combined view for the screenshot, then reset and leave the empty state as well.
  setInput(search, '');
  await wait(() => resultCount() === 1 && idsOf() === '203', 'combined view restored');
  check(probe.errors.length === 0, 'unexpected IPC combined ' + probe.errors.join(','));
  return 'status + source + search combine with AND, empty explanation and reset affordance';
}

async function phaseQueueEmpty() {
  // Reuse the current combined mount: switch to a source/status pair with zero rows.
  tabByName('已完成').click();
  await wait(() => resultCount() === 1 && idsOf() === '205', 'completed subscription');
  sourceChip('bot').click();
  await wait(() => !!q('.qc-empty-filter'), 'empty combined source');
  check(text(q('.qc-empty-title')) === '没有符合来源与状态的任务', 'empty title with source');
  check(text(q('.qc-empty-text')).includes('来源为“Bot”'), 'empty source message ' + text(q('.qc-empty-text')));
  check(probe.errors.length === 0, 'unexpected IPC empty ' + probe.errors.join(','));
  return 'source/status empty state explains both filters and offers reset';
}

async function phaseQueueBatch() {
  const rows = [
    makeRow(301, 'waiting', {origin: 'manual', started: false, path: 'manual/wait.mp4'}),
    makeRow(302, 'waiting', {origin: 'history', started: false, path: 'history/wait.mp4'}),
    makeRow(303, 'waiting', {origin: 'subscription', started: false, path: 'subscription/wait.mp4'}),
    makeRow(304, 'waiting', {origin: 'bot', started: false, path: 'bot/wait.mp4'}),
    makeRow(305, 'waiting', {origin: 'legacy', started: false, path: 'legacy/wait.mp4'}),
    makeRow(306, 'failed', {origin: 'subscription', started: true, path: 'subscription/fail.mp4', reason: '网络错误'}),
    makeRow(307, 'paused', {origin: 'subscription', started: false, path: 'subscription/paused.mp4', reason: '用户暂停'}),
    makeRow(308, 'completed', {origin: 'manual', started: true, path: 'manual/done.mp4'}),
  ];
  await openQueue(rows);
  await wait(() => qa('.qc-card').length === 8, 'batch cards');
  q('.qc-check-all input').click();
  await wait(() => selectedCount() === 8, 'select all eight');
  sourceChip('subscription').click();
  await wait(() => resultCount() === 3 && idsOf() === '303,306,307' && selectedCount() === 3, 'source switch prunes selection ' + idsOf() + ' selected ' + selectedCount());
  check(text(batchButton('暂停')) === '暂停 · 1' && !batchButton('暂停').disabled, 'pause targets waiting subscription only ' + text(batchButton('暂停')));
  check(text(batchButton('重试')) === '重试 · 1', 'retry targets failed subscription only');
  check(q('.qc-batch').title.includes('当前来源、状态与搜索筛选'), 'batch scope title');
  batchButton('暂停').click();
  await wait(() => probe.calls.length === 1 && selectedCount() === 0, 'batch pause submitted');
  check(JSON.stringify(probe.calls[0]) === JSON.stringify(['pause', [303]]), 'batch pause strictly selected visible eligible ' + JSON.stringify(probe.calls[0]));
  tabByName('异常').click();
  sourceChip('subscription').click();
  await wait(() => resultCount() === 1 && idsOf() === '306', 'failed subscription only');
  q('.qc-check-all input').click();
  await wait(() => selectedCount() === 1, 'select failed subscription');
  check(text(batchButton('重试')) === '重试 · 1' && text(batchButton('取消')) === '取消 · 1', 'failed batch counts');
  const retry = batchButton('重试');
  check(!retry.disabled, 'retry enabled');
  retry.click();
  await wait(() => probe.calls.length === 2, 'retry submitted');
  check(JSON.stringify(probe.calls[1]) === JSON.stringify(['retry', [306]]), 'retry targets only selected visible ' + JSON.stringify(probe.calls[1]));
  // Menu scope: selection spans subscription rows; hidden origins never reach the popup.
  tabByName('全部').click();
  sourceChip('subscription').click();
  await wait(() => resultCount() === 3 && idsOf() === '303,306,307', 'subscription rows after retry ' + idsOf());
  q('.qc-check-all input').click();
  await wait(() => selectedCount() === 3, 'select subscription rows');
  check(!!card(303).querySelector('.qc-media'), 'card media face present before menu');
  card(303).querySelector('.qc-media').dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 320, clientY: 260}));
  await wait(() => !!q('.task-popup[open]'), 'menu open');
  check(text(q('.task-popup[open] .qc-menu-title')) === '已选 3 项', 'menu uses selected visible intersection ' + text(q('.task-popup[open] .qc-menu-title')));
  const pauseItem = qa('.task-popup[open] .qc-menu-item').find(button => text(button).startsWith('暂停'));
  const resumeItem = qa('.task-popup[open] .qc-menu-item').find(button => text(button).startsWith('继续'));
  check(pauseItem && text(pauseItem) === '暂停1' && !pauseItem.disabled, 'menu pause only eligible selected ' + text(pauseItem));
  check(resumeItem && text(resumeItem) === '继续2' && !resumeItem.disabled, 'menu resume counts selected paused rows only ' + text(resumeItem));
  const callsBefore = probe.calls.length;
  sourceChip('bot').click();
  await wait(() => !q('.task-popup[open]') && resultCount() === 1 && idsOf() === '304', 'source switch closes anchored menu');
  check(selectedCount() === 0, 'selection pruned when anchor disappears');
  check(probe.calls.length === callsBefore, 'no stray batch after source switch');
  sourceChip('subscription').click();
  await wait(() => resultCount() === 3, 'leave batch view on subscription filter');
  q('.qc-check-all input').click();
  await wait(() => selectedCount() === 3, 'leave selected subscription for screenshot');
  const more = card(303).querySelector('.qc-more');
  check(!!more && !more.disabled, 'card more button reachable');
  more.click();
  await wait(() => !!q('.task-popup[open]') && text(q('.task-popup[open] .qc-menu-title')) === '已选 3 项', 'more button menu scope');
  q('.task-popup[open]').dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
  await wait(() => !q('.task-popup[open]') && document.activeElement === more, 'more button menu closes and restores focus');
  check(probe.errors.length === 0, 'unexpected IPC batch ' + probe.errors.join(','));
  return 'batch/menu IDs are restricted to selected rows inside combined filters';
}

async function phaseQueueNarrow() {
  await openQueue(mixedRows());
  await wait(() => qa('.qc-card').length === 9, 'narrow cards');
  const overflow = () => {
    const card = q('.qc-card');
    const chips = q('.qc-sources');
    return {
      doc: document.documentElement.scrollWidth,
      view: window.innerWidth,
      cards: text(q('.queue-cards')) && q('.queue-cards').scrollWidth,
      cardsClient: q('.queue-cards').clientWidth,
      sources: chips.scrollWidth,
      sourcesClient: chips.clientWidth,
      cardWidth: card.getBoundingClientRect().width,
      cardRight: Math.max(...qa('.qc-card').map(node => node.getBoundingClientRect().right)),
    };
  };
  const metrics = overflow();
  check(metrics.doc <= metrics.view && metrics.cards <= metrics.cardsClient && metrics.sources <= metrics.sourcesClient && metrics.cardRight <= metrics.view, 'narrow overflow ' + JSON.stringify(metrics));
  check(qa('.qc-source-chip').every(button => button.getBoundingClientRect().width > 0), 'source chips visible at 360px');
  check(q('.qc-sourcebar .qc-origin') && q('.qc-dispatch'), 'narrow keeps source row and dispatch note');
  const narrowBox = card(101).querySelector('.qc-check input[type="checkbox"]');
  narrowBox.click();
  await wait(() => selectedCount() === 1 && card(101).classList.contains('is-selected'), 'narrow checkbox selects card');
  const narrowMore = card(101).querySelector('.qc-more');
  narrowMore.click();
  await wait(() => !!q('.task-popup[open]'), 'narrow more opens menu');
  const menuRect = q('.task-popup[open]').getBoundingClientRect();
  check(menuRect.left >= 0 && menuRect.top >= 0 && menuRect.right <= window.innerWidth && menuRect.bottom <= window.innerHeight, 'narrow menu stays inside viewport ' + JSON.stringify(menuRect));
  q('.task-popup[open]').dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
  await wait(() => !q('.task-popup[open]'), 'narrow menu closes');
  narrowBox.click();
  await wait(() => selectedCount() === 0, 'narrow selection clears');
  check(probe.errors.length === 0, 'unexpected IPC narrow ' + probe.errors.join(','));
  return '360px layout keeps source controls and cards within the viewport';
}

async function phaseManualDefault() {
  await openManual();
  check(!saveBox().checked && saveOption().dataset.checked === 'false', 'default unchecked');
  const body = text(saveOption());
  check(body.includes('另存一份') && body.includes('仅本次手动下载') && body.includes('不修改全局或群的去重策略') && body.includes('自动复位'), 'copy option wording');
  q('#manual-download').click();
  await wait(() => probe.manualCalls.length === 1, 'default manual call');
  const {cmd, args} = probe.manualCalls[0];
  check(cmd === 'enqueue_group', 'default uses enqueue_group');
  check(!('saveCopy' in args) || args.saveCopy === false, 'default omits saveCopy or false', JSON.stringify(args));
  check(args.group === probe.manualRow.peer && args.root === 'demo-root' && args.proxy === '127.0.0.1:1', 'enqueue_group scope');
  check(JSON.stringify(args.choices) === JSON.stringify([{message_id: 501, media_id: 'document:501', size: 1234}]), 'enqueue_group choices ' + JSON.stringify(args.choices));
  await wait(() => probe.nav.includes('queue'), 'default navigates queue');
  check(!saveBox().checked && !q('.save-copy-notice'), 'default stays unchecked without notice');
  check(probe.errors.length === 0, 'unexpected IPC manual default ' + probe.errors.join(','));
  return 'enqueue_group keeps saveCopy false/omitted';
}

async function phaseManualCopyStart() {
  await openManual();
  saveBox().click();
  await wait(() => saveBox().checked, 'checkbox checked');
  check(saveOption().dataset.checked === 'true', 'checked visual state');
  check(text(q('.save-copy-state')).includes('已开启') && text(q('.save-copy-state')).includes('自动复位'), 'checked state text ' + text(q('.save-copy-state')));
  check(probe.errors.length === 0, 'unexpected IPC manual copy start ' + probe.errors.join(','));
  return 'checking save copy shows single-use state';
}

async function phaseManualCopySubmit() {
  check(saveBox().checked, 'precondition checked');
  probe.holdManual = true;
  probe.manualCalls = [];
  q('#manual-download').click();
  await wait(() => probe.manualCalls.length === 1 && saveBox().disabled, 'locked during submit');
  check(text(q('.save-copy-state')).includes('正在处理当前请求'), 'busy hint ' + text(q('.save-copy-state')));
  const {cmd, args} = probe.manualCalls[0];
  check(cmd === 'enqueue_group' && args.saveCopy === true, 'saveCopy true passed');
  check(JSON.stringify(args.choices) === JSON.stringify([{message_id: 501, media_id: 'document:501', size: 1234}]), 'checked choices');
  check(args.group === probe.manualRow.peer && args.root === 'demo-root', 'checked scope');
  probe.releaseManual();
  await wait(() => !saveBox().checked && !!q('.save-copy-notice'), 'reset after success');
  check(!saveBox().disabled, 'enabled after success');
  check(saveOption().dataset.checked === 'false', 'unchecked visual state');
  check(noticeText().includes('已提交另存一份请求（1 项）') && noticeText().includes('已复位'), 'success notice ' + noticeText());
  check(text(q('.queue-notice')).includes('另存一份独立副本'), 'queue notice mentions copy');
  check(probe.nav.includes('queue'), 'success still navigates queue');
  check(probe.errors.length === 0, 'unexpected IPC manual copy submit ' + probe.errors.join(','));
  return 'saveCopy=true once, locked while submitting, reset with status notice on success';
}

async function phaseManualFailure() {
  await openManual();
  saveBox().click();
  await wait(() => saveBox().checked, 'checked before failure');
  probe.failManual = true;
  q('#manual-download').click();
  await wait(() => alertText().includes('合成手动提交失败'), 'error alert');
  check(saveBox().checked && !saveBox().disabled, 'failure keeps checked option enabled for retry');
  check(!q('.save-copy-notice'), 'failure does not show reset notice');
  check(probe.manualCalls.length === 1 && probe.manualCalls[0].args.saveCopy === true, 'failure kept saveCopy true');
  check(probe.errors.length === 0, 'unexpected IPC manual failure ' + probe.errors.join(','));
  return 'failed submit keeps checked option and reports error';
}

async function phaseManualRetry() {
  check(saveBox().checked, 'failure precondition');
  probe.manualCalls = [];
  probe.failManual = false;
  q('#manual-download').click();
  await wait(() => probe.manualCalls.length === 1 && !saveBox().checked && !!q('.save-copy-notice'), 'retry success reset');
  check(!q('[role="alert"]'), 'error cleared after retry');
  check(probe.manualCalls[0].args.saveCopy === true, 'retry still carries saveCopy');
  check(text(q('.save-copy-notice')).includes('已复位'), 'retry notice');
  check(probe.errors.length === 0, 'unexpected IPC manual retry ' + probe.errors.join(','));
  return 'retry succeeds with saveCopy and resets';
}

async function phaseManualReset() {
  await openManual();
  saveBox().click();
  await wait(() => saveBox().checked, 'checked before workspace change');
  await rerenderManualDirectory('demo-root-2');
  await wait(() => q('.save-copy-option') && !saveBox().checked, 'workspace change resets');
  check(!q('.save-copy-notice'), 'workspace change clears notice');
  saveBox().click();
  await wait(() => saveBox().checked, 'checked before reopen');
  await renderManual('demo-root-2');
  await wait(() => q('.save-copy-option') && !saveBox().checked, 'reopen resets');
  check(!q('.save-copy-notice') && saveOption().dataset.checked === 'false', 'reopen clears notice and visual state');
  check(probe.errors.length === 0, 'unexpected IPC manual reset ' + probe.errors.join(','));
  return 'workspace change and reopen/remount reset the option';
}

const previewPayload = ticket => ({
  ticket, root: 'demo-root', bytes: 1234, count: 1, next: null,
  rows: [{
    line: 1, peer: '-1001000000501', message_id: 501, media_id: 'document:501', size: 1234,
    width: 1280, height: 720, kind: 'video', title: '合成视频', path: '-1001000000501/501_document_501.mp4',
    variants: [{media_id: 'document:501', size: 1234, width: 1280, height: 720}],
  }],
});

async function preparePreview(ticket) {
  probe.preview = previewPayload(ticket);
  const messageTab = qa('.desk-seg button').find(button => text(button) === '消息链接');
  check(messageTab, 'message tab button');
  messageTab.click();
  const area = await wait(() => q('textarea'), 'message textarea');
  setInput(area, 'https://t.me/demo/501');
  const previewButton = await wait(() => {
    const button = qa('button').find(node => text(node) === '预览链接');
    return button && !button.disabled ? button : null;
  }, 'preview button enabled');
  previewButton.click();
  await wait(() => !!q('.candidate-check'), 'candidate rendered');
  q('.candidate-check').click();
  const go = await wait(() => { const b = q('.cg-sel-go'); return b && !b.disabled ? b : null; }, 'selection bar ready');
  go.click();
  const dialog = await wait(() => q('dialog.cg-dialog'), 'confirm dialog');
  return dialog;
}

async function confirmPreview(dialog) {
  const confirm = qa('button', dialog).find(button => text(button) === '确认入队');
  check(confirm && !confirm.disabled, 'confirm button enabled');
  confirm.click();
  await wait(() => probe.manualCalls.length === 1, 'download preview call');
  return probe.manualCalls[0];
}

async function phasePreviewDefault() {
  await openManual();
  const dialog = await preparePreview('ticket-default');
  check(!saveBox().checked, 'preview default unchecked');
  const {cmd, args} = await confirmPreview(dialog);
  check(cmd === 'download_preview', 'default preview command');
  check(!('saveCopy' in args) || args.saveCopy === false, 'default download_preview keeps saveCopy false', JSON.stringify(args));
  check(args.ticket === 'ticket-default' && args.proxy === '127.0.0.1:1' && args.indices.length === 1, 'download_preview args');
  await wait(() => probe.nav.includes('queue'), 'preview enqueue navigates queue');
  check(!saveBox().checked && !q('.save-copy-notice'), 'default preview leaves option unchecked');
  check(probe.errors.length === 0, 'unexpected IPC preview default ' + probe.errors.join(','));
  return 'download_preview keeps saveCopy false/omitted';
}

async function phasePreviewCopy() {
  await openManual();
  saveBox().click();
  await wait(() => saveBox().checked, 'checked before preview');
  const dialog = await preparePreview('ticket-copy');
  check(saveBox().checked, 'option stays checked through tab switch and preview');
  const {cmd, args} = await confirmPreview(dialog);
  check(cmd === 'download_preview' && args.saveCopy === true, 'download_preview saveCopy true');
  check(args.ticket === 'ticket-copy' && args.proxy === '127.0.0.1:1' && args.indices.length === 1, 'download_preview copy args');
  await wait(() => !saveBox().checked && !!q('.save-copy-notice'), 'preview success resets option');
  check(noticeText().includes('已提交另存一份请求（1 项）') && noticeText().includes('已复位'), 'preview reset notice ' + noticeText());
  check(probe.errors.length === 0, 'unexpected IPC preview copy ' + probe.errors.join(','));
  return 'download_preview saveCopy=true resets after success';
}

async function phaseTransferPolicy() {
  resetProbe();
  probe.rows = [];
  const transferKey = 'desktop.transfer.v1';
  localStorage.removeItem(transferKey);
  await unmount();
  const treeKey = 'transfer-' + (++mountId);
  const element = () => h(LinkPreview, {
    key: treeKey, user: 'demo-user', directory: 'demo-root', peers: [], enabled: true, proxy: '',
    busy: false, setBusy: () => {}, view: 'settings', category: '传输与额度',
    settings: () => {}, navigate: () => {}, searchText: '', localOnly: false,
  });
  await renderTree(element());
  const fieldset = await wait(() => q('fieldset.queue-run:has(option[value="unlimited"])'), 'transfer settings fieldset');
  const selects = [...fieldset.querySelectorAll('select')];
  const rateInput = fieldset.querySelector('input[type="number"]');
  check(selects.length === 3 && rateInput, 'transfer controls present');
  await wait(() => true, 'tick');
  await new Promise(resolve => setTimeout(resolve, 30));
  check(probe.transfers.length === 0, 'fixture/browser mode sends no transfer_policy');
  setSelect(selects[1], '8');
  await wait(() => selects[1].value === '8', 'connections updated');
  await new Promise(resolve => setTimeout(resolve, 30));
  check(probe.transfers.length === 0, 'fixture mode still sends no transfer_policy');
  // Simulated real runtime marker only for this phase: isTauri + Tauri metadata, never in host fixtures.
  window.isTauri = true;
  window.__TAURI_INTERNALS__.metadata = {currentWindow: {label: 'main'}, currentWebview: {label: 'main'}};
  setSelect(selects[0], '3');
  await wait(() => probe.transfers.length === 1, 'native transfer_policy call');
  check(JSON.stringify(probe.transfers[0]) === JSON.stringify({files: 3, connections: 8, bps: 10000000}), 'native args ' + JSON.stringify(probe.transfers[0]));
  setInput(rateInput, '2.5');
  await wait(() => probe.transfers.length === 2, 'rate transfer_policy update');
  check(JSON.stringify(probe.transfers[1]) === JSON.stringify({files: 3, connections: 8, bps: 2500000}), 'rate args ' + JSON.stringify(probe.transfers[1]));
  setSelect(selects[2], 'unlimited');
  await wait(() => probe.transfers.length === 3, 'unlimited transfer_policy update');
  check(JSON.stringify(probe.transfers[2]) === JSON.stringify({files: 3, connections: 8, bps: 0}), 'unlimited args ' + JSON.stringify(probe.transfers[2]));
  setSelect(selects[2], 'custom');
  await wait(() => probe.transfers.length === 4, 'custom limit transfer_policy update');
  check(JSON.stringify(probe.transfers[3]) === JSON.stringify({files: 3, connections: 8, bps: 2500000}), 'custom restored args ' + JSON.stringify(probe.transfers[3]));
  setInput(rateInput, '0');
  await wait(() => rateInput.getAttribute('aria-invalid') === 'true', 'invalid rate flagged');
  const sent = probe.transfers.length;
  await new Promise(resolve => setTimeout(resolve, 40));
  check(probe.transfers.length === sent, 'invalid rate not sent');
  delete window.__TAURI_INTERNALS__.metadata;
  window.isTauri = false;
  setInput(rateInput, '4');
  await wait(() => rateInput.value === '4', 'valid rate restored');
  await new Promise(resolve => setTimeout(resolve, 40));
  check(probe.transfers.length === sent, 'non-native mode sends no new transfer_policy');
  localStorage.removeItem(transferKey);
  delete window.isTauri;
  check(probe.errors.length === 0, 'unexpected IPC transfer ' + probe.errors.join(','));
  return 'transfer_policy only in real Tauri marker with valid files/connections/bps and updates';
}

window.t4a = {
  async phase(name) {
    switch (name) {
      case 'queueMixed': return phaseQueueMixed();
      case 'queueCombined': return phaseQueueCombined();
      case 'queueEmpty': return phaseQueueEmpty();
      case 'queueBatch': return phaseQueueBatch();
      case 'queueNarrow': return phaseQueueNarrow();
      case 'manualDefault': return phaseManualDefault();
      case 'manualCopyStart': return phaseManualCopyStart();
      case 'manualCopySubmit': return phaseManualCopySubmit();
      case 'manualFailure': return phaseManualFailure();
      case 'manualRetry': return phaseManualRetry();
      case 'manualReset': return phaseManualReset();
      case 'previewDefault': return phasePreviewDefault();
      case 'previewCopy': return phasePreviewCopy();
      case 'transferPolicy': return phaseTransferPolicy();
      default: throw Error('unknown phase ' + name);
    }
  },
  async releaseManual() {
    const release = probe.releaseManual;
    probe.releaseManual = null;
    if (typeof release === 'function') release();
    return true;
  },
  focusSearch() {
    const search = q('.qc-search input[type="search"]');
    search?.focus();
    return !!search;
  },
  keyboardState() {
    const active = document.activeElement;
    const style = active ? getComputedStyle(active) : null;
    return {
      tag: active?.tagName,
      cls: typeof active?.className === 'string' ? active.className : '',
      pressed: active?.getAttribute?.('aria-pressed'),
      outlineStyle: style?.outlineStyle,
      outlineWidth: style?.outlineWidth,
    };
  },
  reducedMotionState() {
    const chip = q('.qc-source-chip');
    const card = q('.qc-card');
    const option = q('.save-copy-option');
    return {
      reduce: matchMedia('(prefers-reduced-motion: reduce)').matches,
      chipTransition: chip ? getComputedStyle(chip).transitionDuration : null,
      cardAnimation: card ? getComputedStyle(card).animationName : null,
      optionTransition: option ? getComputedStyle(option).transitionDuration : null,
    };
  },
  errors: () => [...probe.errors],
};
window.t4aReady = true;
