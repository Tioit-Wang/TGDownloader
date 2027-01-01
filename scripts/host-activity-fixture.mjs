// Real-host synthetic IPC fixture for T3g (Groups.tsx + activityBridge.ts + SyncCenter.tsx).
// Only synthetic account/root/data and in-memory IPC mocks. Never touches user config,
// network, real databases or the desktop runtime. Tauri boundary is aliased by the runner.
import React from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import '/src/App.css';
import '/src/Groups.css';
import Navigation from '/src/Navigation.tsx';
import Groups from '/src/Groups.tsx';

const h = React.createElement;
const ACCOUNT = 'T3G-host';
const ROOT = 'T3G-DEMO-ROOT';
const GENERATION = 7;
const PEER = '-201';
const SECOND = '-202';
const DEDUP_ID = 'durable:scan-41';
const MIGRATION_ID = 'cache:move-7';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clone = value => value === undefined ? value : JSON.parse(JSON.stringify(value));
const check = (ok, why) => { if (!ok) throw Error(why); return true; };
const norm = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const $ = selector => document.querySelector(selector);
const all = selector => Array.from(document.querySelectorAll(selector));
const textOf = target => norm((typeof target === 'string' ? $(target) : target)?.textContent);
const wait = async (fn, why, timeout = 9000) => {
  const started = performance.now();
  for (;;) {
    let value;
    try { value = fn(); } catch { value = undefined; }
    if (value) return value;
    if (performance.now() - started > timeout) throw Error('timeout: ' + why + '; body=' + norm(document.body.innerText).slice(0, 200));
    await sleep(12);
  }
};
const btnIn = (scope, label) => {
  const host = typeof scope === 'string' ? $(scope) : scope;
  if (!host) return null;
  return Array.from(host.querySelectorAll('button')).find(button => norm(button.textContent) === label) || null;
};
const clickBtn = (scope, label) => {
  const button = btnIn(scope, label);
  check(button, 'missing button ' + label);
  check(!button.disabled, 'disabled button ' + label);
  button.click();
  return button;
};
const panel = () => $('.sync-center .sc-panel');
const trigger = () => $('.sync-center .sc-trigger');
const card = id => $(`.sc-activity-item[data-activity-id="${id}"]`);
const kindChip = id => norm(card(id)?.querySelector('.sc-kind')?.textContent);
const cardOrder = () => all('.sc-activity-list .sc-activity-item').map(item => item.dataset.activityId);
const activityCardKinds = () => all('.sc-activity-list .sc-activity-item').map(item => ({id: item.dataset.activityId, kind: item.dataset.kind, category: item.dataset.category, destination: item.dataset.destination || null}));
const rateValues = () => all('.sc-panel .sc-rate-value').map(item => norm(item.textContent));
const alertText = () => textOf('.sc-panel [role=alert]');
const noteText = () => textOf('.sc-panel .sc-activity-note');
const statusLine = () => textOf('.sc-panel .sc-status-line');

let startedAt = performance.now();
const elapsed = () => Math.round(performance.now() - startedAt);

const calls = [];
const unexpected = [];
const activityLog = [];
const controlLog = [];
const jumpLog = [];

const tracking = {
  generation: GENERATION,
  groups: [{
    peer: PEER,
    dialog: {id: PEER, title: '合成群组·甲', username: 'demo_group', kind: 'group', protected: false, archived: false, favorite: false},
    removed: false, pinned: false, revision: 1, permission: 'allowed', trackedAt: 100, subscribed: false,
    everSubscribed: false, grantRevision: 0, rootEpoch: 1, pending: false, unread: 0, resources: 0, visited: 0, latest: 0,
  }],
};
tracking.groups.push({...tracking.groups[0], peer: SECOND,
  dialog: {...tracking.groups[0].dialog, id: SECOND, title: '合成群组·乙', username: 'demo_second'}});
const discoveryState = {
  generation: GENERATION, globalRevision: 1,
  global: {mode: 'media', quality: 'original', minBytes: null, maxBytes: null, minSeconds: null, maxSeconds: null, minHeight: null, include: [], exclude: [], directory: ''},
  groups: [],
};
const volume = {reserveGib: 5, status: {free: 1000000000000, reserve: 5368709120, committed: 0, requested: 0, allowed: true, warning: false, reason: null}, error: null};
const usage = {directory: 'T3G-preview-cache', total: 0, common: 0, managed: 0, playback: 0, index_payload: 0, index_shared: 0, warning: false, blocked: false, rows: []};

const F = {
  snapshotSeq: 0,
  visit: null, selected: null, offline: false, sample: null, highRates: false,
  feedSeq: 1,
  feed: null,
  hold: false,
  releaseControl: null,
  controlResponse: null,
  controlError: null,
  feedOverride: null,
  feedFail: false,
  rows: [{id: 1, state: 'downloading', peer: PEER, message: 1, bytes: 2048, path: 'demo/a.bin', attempt: 1, available: 0}, {id: 2, state: 'waiting', peer: PEER, message: 2, bytes: 1024, path: 'demo/b.bin', attempt: 1, available: 0}],
  reviewItems: [11,12].map(candidateId=>({candidateId, taskId:100+candidateId, revision:`fixture-${candidateId}`,
    incoming:{name:null,peer:PEER,message:490+candidateId,bytes:4096,width:1280,height:720,durationMs:42000},
    existing:{name:null,peer:PEER,message:300+candidateId,bytes:4050,width:1280,height:720,durationMs:42000},
    reasons:['时长接近','封面相似']})),
  totals: {discovered: 9, matched: 5, completed: 2, waiting: 3, duplicate: 1, review: 0, failed: 1, filtered: 0, withdrawn: 0},
  focusJump: false,
};

function initialFeed() {
  return {
    account: ACCOUNT, generation: GENERATION, sequence: 1, sampledAt: 1798563600000,
    entries: [
      {id: DEDUP_ID, kind: 'dedup', label: '查重扫描', group: '合成群组·甲', stage: '比对媒体指纹', done: 1500, total: 4800, unit: 'file', paused: false, allowed: ['pause'], reasons: []},
      {id: MIGRATION_ID, kind: 'migration', label: '缓存迁移', group: '合成群组·甲', stage: '复制预览缓存', done: 3145728, total: 12582912, unit: 'byte', paused: false, allowed: ['pause'], reasons: []},
    ],
  };
}
F.feed = initialFeed();

function snapshotPayload() {
  F.snapshotSeq += 1;
  return {account: ACCOUNT, generation: GENERATION, sequence: F.snapshotSeq, paused: false,
    groups: tracking.groups.slice(0, F.selected ? 2 : 1).map(({peer, dialog}) => ({peer, name: dialog.title, indexed: peer === PEER ? 640 : 320, covers: 200, total: 1000, estimate: false, stage: 'safe', paused: false, reason: null, priority: false})),
    downloadBps: F.highRates ? 5242880 : 2516582, playbackBps: F.highRates ? 1048576 : 0,
    backgroundBps: F.highRates ? 2097152 : F.selected === SECOND ? 524288 : 1048576};
}
function bumpFeed(patch) {
  F.feedSeq += 1;
  F.feed = {...F.feed, sequence: F.feedSeq, entries: F.feed.entries.map(entry => patch[entry.id] ? {...entry, ...patch[entry.id]} : {...entry})};
  return clone(F.feed);
}
function confirmed(action, id) {
  const kind = id === DEDUP_ID ? 'dedup' : 'migration';
  const next = id === DEDUP_ID ? {paused: action === 'pause', allowed: ['pause', 'resume']} : {paused: action === 'pause', allowed: ['pause', 'resume']};
  return bumpFeed({[id]: {...next, ...(kind === 'dedup' && action === 'resume' ? {allowed: ['pause']} : {})}});
}

async function invokeMock(cmd, args = {}) {
  if (cmd === 'network_totals') return [0, 0];
  calls.push({cmd, args: clone(args), at: elapsed()});
  if (cmd === 'pick_root') {
    check(args.restore === true, 'pick_root restore');
    return {path: ROOT, free: 1000000000000};
  }
  if (cmd === 'tracking_list') {
    check(Object.keys(args).join() === 'account' && args.account === ACCOUNT, 'tracking_list payload');
    return clone(tracking);
  }
  if (cmd === 'tracking_manage' && F.visit && JSON.stringify(args) === JSON.stringify({account: ACCOUNT, generation: GENERATION,
    peer: F.visit, revision: 1, action: {kind: 'visit'}, proxy: '127.0.0.1:1'})) {
    F.selected = F.visit;
    F.visit = null;
    return clone(tracking);
  }
  if (cmd === 'sync_center') {
    check(Object.keys(args).sort().join() === 'account,action,generation,peer,root', 'sync_center keys');
    check(args.account === ACCOUNT && args.root === ROOT && args.generation === GENERATION && args.peer === null, 'sync_center scope');
    check(args.action === 'snapshot', 'sync_center write forbidden: ' + args.action);
    if (F.offline) throw Error('PRIVATE offline failure');
    const sample = snapshotPayload();
    F.sample = {sequence: sample.sequence, at: elapsed()};
    return sample;
  }
  if (cmd === 'idle_dispatch') {
    check(args.account === ACCOUNT && args.generation === GENERATION, 'idle_dispatch scope');
    return {idle: false, queued: 0, running: 0, cooling: false};
  }
  if (cmd === 'cadence_focus') {
    check(args.account === ACCOUNT && args.generation === GENERATION && (args.peer === null || args.peer === PEER || (F.selected === SECOND && args.peer === SECOND)), 'cadence_focus scope');
    return null;
  }
  if (cmd === 'cadence_head') {
    check((args.peer === PEER || args.peer === SECOND) && args.visit == null, 'cadence_head scope');
    return {root: ROOT, rows: [], count: 0, bytes: 0, newest: 0, next: null};
  }
  if (cmd === 'catalog_preferences') {
    check(args.account === ACCOUNT && args.root === ROOT && (args.peer === PEER || args.peer === SECOND), 'catalog_preferences scope');
    if (args.settings !== null && args.settings !== undefined) return clone(args.settings);
    return {category: 'media', sort: 'newest', filenameOnly: false, alwaysMedia: false};
  }
  if (cmd === 'catalog_feed') {
    check(args.account === ACCOUNT && args.root === ROOT && (args.peer === PEER || args.peer === SECOND), 'catalog_feed scope');
    return {root: ROOT, rows: [], count: 0, bytes: 0, newest: 0, next: null, anchor: null, gaps: [], cooling: false};
  }
  if (cmd === 'catalog_search') {
    check(args.account === ACCOUNT && args.root === ROOT && args.query && (args.query.peer === PEER || args.query.peer === SECOND) && args.query.limit === 1, 'catalog_search scope');
    return {rows: [], after: null, counts: {all: 0, video: 0, image: 0, gif: 0, files: 0}, matched: 0, complete: true, total: 0};
  }
  if (cmd === 'list_groups') {
    check(args.proxy === '127.0.0.1:1', 'list_groups proxy');
    return {me: {title: '合成账号', username: 'demo_account', avatar: null}, groups: []};
  }
  if (cmd === 'background_activity') {
    check(args.account === ACCOUNT && args.root === ROOT && args.generation === GENERATION, 'activity scope');
    const keys = Object.keys(args).sort().join();
    if (args.action === 'snapshot') {
      check(keys === 'account,action,generation,id,kind,root' && args.kind === null && args.id === null, 'activity snapshot payload ' + keys);
      activityLog.push({action: 'snapshot', at: elapsed()});
      if (F.gate) { F.gate.requested = true; await F.gate.promise; }
      if (F.feedFail) { F.feedFail = false; throw Error('PRIVATE feed failure'); }
      if (F.feedOverride) return clone(F.feedOverride);
      return clone(F.feed);
    }
    check((args.action === 'pause' || args.action === 'resume') && (args.kind === 'dedup' || args.kind === 'migration') && typeof args.id === 'string' && args.id, 'activity control payload ' + JSON.stringify(args));
    check(keys === 'account,action,generation,id,kind,root', 'activity control keys ' + keys);
    controlLog.push({args: clone(args), at: elapsed()});
    activityLog.push({action: args.action, kind: args.kind, id: args.id, at: elapsed()});
    if (F.hold) {
      await new Promise((resolve, reject) => { F.releaseControl = {resolve, reject}; });
      F.releaseControl = null;
      if (F.controlError) { const message = F.controlError; F.controlError = null; throw Error(message); }
      return clone(F.controlResponse ?? F.feed);
    }
    if (F.controlError) { const message = F.controlError; F.controlError = null; throw Error(message); }
    return confirmed(args.action, args.id);
  }
  if (cmd === 'discovery_activity') {
    const request = args.request;
    check(request && request.account === ACCOUNT && request.generation === GENERATION && request.result === 'discovered', 'discovery_activity payload');
    return {entries: [], next: null, snapshot: 1, totals: clone(F.totals)};
  }
  if (cmd === 'subscription_review') {
    check(Object.keys(args).sort().join() === 'account,request,root' && args.account === ACCOUNT && args.root === ROOT && args.request === null, 'subscription_review payload');
    return {items: clone(F.reviewItems)};
  }
  if (cmd === 'queue_action') {
    check(args.action === 'list' && Array.isArray(args.ids) && args.ids.length === 0, 'queue mutation forbidden');
    return {rows: clone(F.rows), changed: 0};
  }
  if (cmd === 'volume_settings') return clone(volume);
  if (cmd === 'preview_usage') {
    check(args.account === ACCOUNT && args.root === ROOT, 'preview_usage scope');
    return clone(usage);
  }
  if (cmd === 'preview_cache') return null;
  if (cmd === 'discovery_state') {
    check(args.account === ACCOUNT, 'discovery_state scope');
    return clone(discoveryState);
  }
  if (cmd === 'sharing_policy') {
    check(args.account === ACCOUNT && args.write === false, 'sharing_policy read only');
    return {global: 'mark', override: null, effective: 'mark', source: 'global'};
  }
  if (cmd === 'media_groups') return [];
  if (cmd === 'media_page') {
    check(args.filter && args.filter.workspaceScope === JSON.stringify([ACCOUNT, ROOT]), 'media_page scope');
    return {rows: [], more: false};
  }
  if (cmd === 'index_duration') return {added: 0, unknown: 0};
  if (cmd === 'bot_control') {
    check(args.action === 'status' && args.proxy === '', 'bot_control read only');
    return {running: false, status: '未启动'};
  }
  if (cmd === 'web_control') {
    check(args.action === 'status', 'web_control read only');
    return {running: false};
  }
  if (cmd === 'download_quota') {
    check(args.settings === null || args.settings === undefined, 'download_quota read only');
    return {daily: 1000000000, monthly: 10000000000, start: 0, end: 0, today: 0, month: 0, confirmed: 0, day: '合成日', open: true};
  }
  unexpected.push(cmd);
  throw Error('unexpected IPC ' + cmd);
}
window.fixture = {invoke: async (cmd, args) => {
  try { return await invokeMock(cmd, args); }
  catch (error) {
    const deniedStatus = cmd === 'bot_control' && args.action === 'status' && args.proxy === '127.0.0.1:1' && error.message === 'bot_control read only';
    if (!deniedStatus && !['PRIVATE offline failure', 'PRIVATE feed failure', 'PRIVATE control failure'].includes(error.message)) unexpected.push(`${cmd}: ${error.message}`);
    throw error;
  }
}};

let root = null;
let setViewFn = null;
function Host() {
  const [view, setView] = React.useState('groups');
  React.useEffect(() => { setViewFn = setView; }, []);
  return h('div', {className: 'desk'},
    h(Navigation, {active: view, onChange: setView}),
    h(Groups, {key: 'host', user: ACCOUNT, proxy: '127.0.0.1:1', view, navigate: setView, version: 'demo'}));
}
const hostView = view => { check(setViewFn, 'host mounted'); flushSync(() => setViewFn(view)); };
function mount() {
  root = createRoot(document.getElementById('root'));
  flushSync(() => root.render(h(Host)));
}

const artifacts = {
  synthetic: true,
  note: '正式宿主 Groups + activityBridge + SyncCenter 的合成 IPC 证据，非真实账号、网络或原生调度',
  host: {account: ACCOUNT, root: ROOT, generation: GENERATION, entry: 'src/Groups.tsx'},
  classification: [], controls: [], jumps: [], errors: {}, calls: [], timeline: [],
};
let traceList = [];
let traceMark = 0;
function trace(line) { traceList.push(line); }

async function openPanel() {
  if (panel()) return;
  const button = trigger();
  check(button, 'sync trigger missing');
  button.click();
  await wait(() => panel(), 'panel');
  await wait(() => panel().dataset.placed === 'true', 'panel placed');
}
async function scrollActivityTop() {
  const body = $('.sc-panel .sc-body');
  const section = $('.sc-panel .sc-activity');
  if (body && section) body.scrollTop = Math.max(0, section.offsetTop - 8);
  await sleep(40);
}
function noUnexpected() {
  check(unexpected.length === 0, 'unexpected IPC: ' + unexpected.join(','));
  const writes = calls.filter(call => call.cmd === 'sync_center' && call.args.action !== 'snapshot');
  check(writes.length === 0, 'sync_center writes: ' + writes.length);
  const queue = calls.filter(call => call.cmd === 'queue_action' && (call.args.action !== 'list' || call.args.ids.length !== 0));
  check(queue.length === 0, 'queue mutations: ' + queue.length);
}

const phases = {};

phases['host-boot'] = async () => {
  await wait(() => trigger(), 'SyncCenter mounted in real group column');
  await wait(() => textOf('.sc-trigger-summary').includes('1 群同步中'), 'sync snapshot rendered');
  await wait(() => trackingSnapshotSeen(), 'tracking_list generation applied');
  check(trigger().closest('.column-foot') === null && trigger().closest('.group-column') !== null, 'trigger mounted at column foot');
  const snapshotCall = calls.find(call => call.cmd === 'sync_center');
  check(snapshotCall && JSON.stringify(snapshotCall.args) === JSON.stringify({account: ACCOUNT, root: ROOT, generation: GENERATION, action: 'snapshot', peer: null}), 'sync_center snapshot payload');
  check(pickCall(), 'pick_root restore requested');
  check(!calls.some(call => call.cmd === 'background_activity'), 'background_activity only after user opens panel');
  check(!calls.some(call => call.cmd === 'discovery_activity' || call.cmd === 'subscription_review'), 'builtin read only when panel opens');
  check(textOf('.sc-mini-rate[data-kind="download"] b') === '2.4M/s', 'collapsed download rate');
  check($('.work-tools') && btnIn('.work-tools', '筛选规则 · 6 种'), 'workbench keeps .work-tools filter rules');
  check($('.work-tools .desk-seg') === null && btnIn('.work-tools', '群组媒体') === null && btnIn('.work-tools', '消息链接') === null, 'workbench media/message switch removed');
  check($('.save-copy-option') === null && !document.body.innerText.includes('另存一份'), 'workbench save-copy option removed');
  noUnexpected();
  trace('Host-A0 +' + elapsed() + 'ms real Groups mounted: pick_root restore + tracking_list generation ' + GENERATION + ', sync_center snapshot exact payload; background_activity not called while closed');
};
function pickCall() { return calls.find(call => call.cmd === 'pick_root' && call.args.restore === true); }
function trackingSnapshotSeen() { return calls.some(call => call.cmd === 'tracking_list' && call.args.account === ACCOUNT) && document.querySelector('.group-entry') !== null; }

phases['host-open'] = async () => {
  await openPanel();
  await wait(() => card(DEDUP_ID) && card(MIGRATION_ID), 'durable dedup and migration entries');
  await wait(() => card('subscription-activity') && card('subscription-review') && card('download-queue'), 'builtin entries');
  await wait(() => calls.some(call => call.cmd === 'discovery_activity') && calls.some(call => call.cmd === 'subscription_review') && calls.some(call => call.cmd === 'queue_action'), 'builtin read contracts');
  const snapshotCall = calls.find(call => call.cmd === 'background_activity');
  check(snapshotCall && JSON.stringify(Object.keys(snapshotCall.args).sort()) === JSON.stringify(['account', 'action', 'generation', 'id', 'kind', 'root']), 'background_activity keys');
  check(snapshotCall && snapshotCall.args.action === 'snapshot' && snapshotCall.args.kind === null && snapshotCall.args.id === null, 'background_activity snapshot payload');
  check(snapshotCall && snapshotCall.args.account === ACCOUNT && snapshotCall.args.root === ROOT && snapshotCall.args.generation === GENERATION, 'background_activity snapshot scope');
  const order = cardOrder();
  check(JSON.stringify(order) === JSON.stringify([DEDUP_ID, MIGRATION_ID, 'subscription-activity', 'subscription-review', 'download-queue']), 'stable category order: ' + order.join(','));
  const kinds = activityCardKinds();
  check(JSON.stringify(kinds.map(item => item.category)) === JSON.stringify(['查重', '迁移', '订阅', '待确认', '下载']), 'category chips');
  check(kinds[0].kind === 'dedup' && kinds[0].destination === 'dedup' && kinds[1].kind === 'migration' && kinds[1].destination === 'migration', 'destinations');
  check(kindChip(DEDUP_ID) === '查重' && kindChip(MIGRATION_ID) === '迁移' && kindChip('subscription-activity') === '订阅' && kindChip('subscription-review') === '待确认' && kindChip('download-queue') === '下载', 'visible category labels');
  check(textOf(card(DEDUP_ID)).includes('1,500 个文件 / 4,800 个文件 · 31%'), 'dedup file progress');
  check(textOf(card(MIGRATION_ID)).includes('3.0 MB / 12.0 MB · 25%'), 'migration byte progress');
  check(textOf(card('subscription-activity')).includes('发现 9') && textOf(card('subscription-activity')).includes('失败 1'), 'subscription totals');
  check(textOf(card('subscription-review')).includes('2 项疑似重复等待人工决定'), 'review entry');
  check(textOf(card('download-queue')).includes('下载中 1 · 等待中 1'), 'queue summary');
  for (const [id, label] of [[DEDUP_ID, '查看查重'], [MIGRATION_ID, '查看迁移'], ['subscription-activity', '查看订阅'], ['subscription-review', '查看待确认'], ['download-queue', '查看下载']]) {
    check(btnIn(card(id), label), 'jump button ' + label);
  }
  check(btnIn(card(DEDUP_ID), '暂停') && btnIn(card(MIGRATION_ID), '暂停'), 'real controls enabled');
  check(btnIn(card('subscription-activity'), '暂停') === null, 'no invented subscription control');
  check(rateValues().join('|') === '2.4 MB/s|0 B/s|1.0 MB/s', 'three rate columns unchanged');
  noUnexpected();
  artifacts.classification = kinds.map((item, index) => ({order: index, id: item.id, kind: item.kind, category: item.category, destination: item.destination}));
  artifacts.timeline.push({at: elapsed(), event: 'host-open', order, categories: kinds.map(item => item.category)});
  trace('Host-A1 +' + elapsed() + 'ms real background_activity snapshot {action:snapshot,kind:null,id:null}; order ' + order.join(' > ') + '; chips 查重/迁移/订阅/待确认/下载; file vs byte progress; 5 jump buttons');
};

phases['host-narrow'] = async () => {
  await openPanel();
  await sleep(80);
  check(innerWidth === 340 && matchMedia('(prefers-reduced-motion: reduce)').matches, 'narrow emulation');
  const rect = panel().getBoundingClientRect();
  check(rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth + 1 && rect.bottom <= innerHeight + 1, 'panel within viewport');
  check(document.documentElement.scrollWidth <= innerWidth + 1, 'no page overflow');
  check(panel().scrollWidth <= panel().clientWidth + 1, 'panel no horizontal overflow');
  const panelRect = panel().getBoundingClientRect();
  for (const element of all('.sc-panel .sc-activity-item, .sc-panel .sc-rate, .sc-panel .sc-stat, .sc-panel .sc-foot')) {
    const box = element.getBoundingClientRect();
    check(box.left >= panelRect.left - 1 && box.right <= panelRect.right + 1, 'card outside panel');
    check(element.scrollWidth <= element.clientWidth + 1, 'card horizontal clip');
  }
  const jumps = all('.sc-panel .sc-jump');
  check(jumps.length === 5, 'five jump buttons rendered');
  for (const button of jumps) {
    check(button.getBoundingClientRect().height >= 27, 'jump touch height');
    const style = getComputedStyle(button);
    check(style.transitionDuration === '0s' && style.animationName === 'none', 'reduced motion jump');
  }
  check(all('.sc-panel .sc-btn, .sc-panel .sc-jump, .sc-panel .sc-settings').every(button => button.getBoundingClientRect().height >= 27), 'button heights');
  const buttons = all('.sc-panel button').filter(button => button.getClientRects().length > 0);
  check(buttons.every(button => button.getBoundingClientRect().height >= 27), 'all visible buttons >= 27px');
  trace('Host responsive +' + elapsed() + 'ms 340x640 reduced-motion: panel ' + Math.round(rect.width) + 'x' + Math.round(rect.height) + ', 5 jump buttons >=27px, no horizontal clip');
};

phases['host-jump-focus'] = async () => {
  await openPanel();
  const jump = $('.sc-panel .sc-jump');
  check(jump, 'jump button present');
  jump.focus();
  await sleep(40);
  const style = getComputedStyle(jump);
  check(document.activeElement === jump, 'jump focused');
  check(jump.matches(':focus-visible'), 'jump focus-visible');
  check(style.outlineStyle === 'solid' && parseFloat(style.outlineWidth) >= 2, 'jump focus ring ' + style.outlineStyle + ' ' + style.outlineWidth);
  trace('Host a11y: jump button keyboard focus-visible outline ' + style.outlineWidth + ' ' + style.outlineStyle);
};

phases['host-dedup-pause'] = async () => {
  await openPanel();
  F.hold = true;
  clickBtn(card(DEDUP_ID), '暂停');
  await wait(() => F.releaseControl, 'dedup pause pending');
  const request = controlLog[controlLog.length - 1].args;
  check(JSON.stringify(request) === JSON.stringify({account: ACCOUNT, root: ROOT, generation: GENERATION, action: 'pause', kind: 'dedup', id: DEDUP_ID}), 'dedup pause IPC: ' + JSON.stringify(request));
  check(textOf(btnIn(card(DEDUP_ID), '确认中…')) === '确认中…' && btnIn(card(DEDUP_ID), '确认中…').disabled, 'pending label disabled');
  check(card(DEDUP_ID).dataset.paused === 'false' && textOf(card(DEDUP_ID)).includes('1,500 个文件'), 'no optimistic dedup pause');
  check(btnIn(card(MIGRATION_ID), '暂停').disabled, 'other activity control locked while pending');
  check(statusLine() === '正在等待活动控制确认…', 'pending status line');
  check(card(MIGRATION_ID).dataset.paused === 'false' && textOf(card(MIGRATION_ID)).includes('3.0 MB'), 'migration untouched while dedup pending');
  F.controlResponse = confirmed('pause', DEDUP_ID);
  F.hold = false;
  F.releaseControl.resolve();
  await wait(() => card(DEDUP_ID).dataset.paused === 'true', 'dedup paused after confirm');
  check(textOf(card(DEDUP_ID)).includes('1,500 个文件 / 4,800 个文件 · 31%'), 'dedup checkpoint unchanged');
  check(textOf(card(DEDUP_ID)).includes('手动暂停') && btnIn(card(DEDUP_ID), '恢复'), 'dedup paused state');
  check(card(MIGRATION_ID).dataset.paused === 'false' && btnIn(card(MIGRATION_ID), '暂停'), 'migration still running');
  check(statusLine() === '已暂停「查重扫描」', 'dedup pause notice');
  check(rateValues().join('|') === '2.4 MB/s|0 B/s|1.0 MB/s', 'rates untouched after dedup pause');
  noUnexpected();
  artifacts.controls.push({category: 'dedup', ipc: request, pause: {checkpointDone: 1500, confirmed: true, optimistic: false}});
  trace('Host-A2 +' + elapsed() + 'ms dedup pause via real IPC {action:pause,kind:dedup,id:' + DEDUP_ID + '}; pending label, no optimistic switch, checkpoint 1,500 kept, migration + rates unchanged');
};

phases['host-dedup-resume'] = async () => {
  await openPanel();
  F.hold = true;
  clickBtn(card(DEDUP_ID), '恢复');
  await wait(() => F.releaseControl, 'dedup resume pending');
  const request = controlLog[controlLog.length - 1].args;
  check(request.action === 'resume' && request.kind === 'dedup' && request.id === DEDUP_ID && request.account === ACCOUNT && request.root === ROOT && request.generation === GENERATION, 'dedup resume IPC');
  F.controlResponse = confirmed('resume', DEDUP_ID);
  F.hold = false;
  F.releaseControl.resolve();
  await wait(() => card(DEDUP_ID).dataset.paused === 'false' && btnIn(card(DEDUP_ID), '暂停'), 'dedup resumed');
  check(textOf(card(DEDUP_ID)).includes('1,500 个文件'), 'dedup resumes from checkpoint 1,500');
  check(statusLine() === '已恢复「查重扫描」', 'dedup resume notice');
  bumpFeed({[DEDUP_ID]: {done: 1560}});
  await clickRefresh();
  await wait(() => textOf(card(DEDUP_ID)).includes('1,560 个文件 / 4,800 个文件 · 32%'), 'dedup advanced 1,500 -> 1,560');
  check(textOf(card(MIGRATION_ID)).includes('3.0 MB / 12.0 MB · 25%'), 'migration untouched while dedup resumed');
  check(rateValues().join('|') === '2.4 MB/s|0 B/s|1.0 MB/s', 'rates untouched after dedup resume');
  artifacts.controls.push({category: 'dedup', resume: {ipc: request, done: 1500, nextDone: 1560}});
  trace('Host-A2 +' + elapsed() + 'ms dedup resume continues from 1,500 -> 1,560; migration 3.0 MB unchanged; playback 0 B/s and background 1.0 MB/s unchanged');
};
async function clickRefresh() {
  const button = $('.sc-head button[aria-label="刷新同步状态"]');
  check(button && !button.disabled, 'refresh button');
  const before = calls.filter(call => call.cmd === 'background_activity' && call.args.action === 'snapshot').length;
  button.click();
  await wait(() => calls.filter(call => call.cmd === 'background_activity' && call.args.action === 'snapshot').length > before, 'activity re-read after refresh');
}

phases['host-migration-pause'] = async () => {
  await openPanel();
  F.hold = true;
  clickBtn(card(MIGRATION_ID), '暂停');
  await wait(() => F.releaseControl, 'migration pause pending');
  const request = controlLog[controlLog.length - 1].args;
  check(JSON.stringify(request) === JSON.stringify({account: ACCOUNT, root: ROOT, generation: GENERATION, action: 'pause', kind: 'migration', id: MIGRATION_ID}), 'migration pause IPC');
  check(card(MIGRATION_ID).dataset.paused === 'false', 'no optimistic migration pause');
  F.controlResponse = confirmed('pause', MIGRATION_ID);
  F.hold = false;
  F.releaseControl.resolve();
  await wait(() => card(MIGRATION_ID).dataset.paused === 'true', 'migration paused after confirm');
  check(textOf(card(MIGRATION_ID)).includes('3.0 MB / 12.0 MB · 25%') && btnIn(card(MIGRATION_ID), '恢复'), 'migration pause checkpoint');
  check(textOf(card(MIGRATION_ID)).includes('手动暂停'), 'migration manual pause reason');
  check(card(DEDUP_ID).dataset.paused === 'false' && textOf(card(DEDUP_ID)).includes('1,560 个文件'), 'dedup keeps running while migration paused');
  check(rateValues().join('|') === '2.4 MB/s|0 B/s|1.0 MB/s', 'rates untouched after migration pause');
  check(statusLine() === '已暂停「缓存迁移」', 'migration pause notice');
  noUnexpected();
  artifacts.controls.push({category: 'migration', pause: {ipc: request, checkpointBytes: 3145728, confirmed: true, optimistic: false}});
  trace('Host-A2 +' + elapsed() + 'ms migration pause via real IPC {action:pause,kind:migration,id:' + MIGRATION_ID + '}; checkpoint 3.0 MB kept; dedup and rates unaffected; no queue or sync_center write');
};

phases['host-migration-resume'] = async () => {
  await openPanel();
  F.hold = true;
  clickBtn(card(MIGRATION_ID), '恢复');
  await wait(() => F.releaseControl, 'migration resume pending');
  const request = controlLog[controlLog.length - 1].args;
  check(request.action === 'resume' && request.kind === 'migration' && request.id === MIGRATION_ID, 'migration resume IPC');
  F.controlResponse = confirmed('resume', MIGRATION_ID);
  F.hold = false;
  F.releaseControl.resolve();
  await wait(() => card(MIGRATION_ID).dataset.paused === 'false' && btnIn(card(MIGRATION_ID), '暂停'), 'migration resumed');
  check(textOf(card(MIGRATION_ID)).includes('3.0 MB / 12.0 MB · 25%'), 'migration resumes from checkpoint 3.0 MB');
  bumpFeed({[MIGRATION_ID]: {done: 3250585}});
  await clickRefresh();
  await wait(() => textOf(card(MIGRATION_ID)).includes('3.1 MB / 12.0 MB · 25%'), 'migration advanced 3.0 -> 3.1 MB');
  check(textOf(card(DEDUP_ID)).includes('1,560 个文件'), 'dedup stays 1,560 after migration resume');
  check(rateValues().join('|') === '2.4 MB/s|0 B/s|1.0 MB/s', 'copy does not raise network rates');
  noUnexpected();
  artifacts.controls.push({category: 'migration', resume: {ipc: request, bytes: 3145728, nextBytes: 3250585, backgroundBps: 1048576, copyNotNetwork: true}});
  trace('Host-A2 +' + elapsed() + 'ms migration resume 3.0 MB -> 3.1 MB; dedup stays 1,560; background still 1.0 MB/s (copy not network)');
};

phases['host-errors'] = async () => {
  await openPanel();
  // 1) Control confirmation returns another account: keep prior state and sanitize.
  F.hold = true;
  clickBtn(card(DEDUP_ID), '暂停');
  await wait(() => F.releaseControl, 'foreign control pending');
  F.controlResponse = {...F.feed, account: '9999', generation: GENERATION, sequence: F.feedSeq + 5};
  F.hold = false;
  F.releaseControl.resolve();
  await wait(() => alertText().includes('活动控制未确认：账号或会话已改变'), 'foreign control rejected');
  check(card(DEDUP_ID).dataset.paused === 'false', 'foreign control does not change state');
  check(!document.body.innerText.includes('9999'), 'foreign account id not rendered');
  // 2) Transport failure: generic sanitized message, prior state kept.
  F.hold = true;
  clickBtn(card(DEDUP_ID), '暂停');
  await wait(() => F.releaseControl, 'failed control pending');
  const rejected = F.releaseControl;
  F.hold = false;
  rejected.reject(new Error('PRIVATE control failure'));
  await wait(() => alertText().includes('操作未确认，已保留原状态，请重试。'), 'failed control message');
  check(!textOf('.sc-panel').includes('PRIVATE'), 'error sanitized');
  check(card(DEDUP_ID).dataset.paused === 'false' && btnIn(card(DEDUP_ID), '暂停'), 'failed control keeps prior state');
  await clickRefresh();
  await wait(() => !$('.sc-panel [role=alert]'), 'refresh clears alert');
  // 2b) Activity read failure keeps previous entries and shows a sanitized note.
  F.feedFail = true;
  await clickRefresh();
  await wait(() => noteText().includes('后台活动读取失败，稍后自动重试。'), 'feed failure note');
  check(!textOf('.sc-panel').includes('PRIVATE'), 'feed failure sanitized');
  check(textOf(card(DEDUP_ID)).includes('1,560 个文件'), 'previous feed retained on read failure');
  await clickRefresh();
  await wait(() => !$('.sc-panel .sc-activity-note'), 'feed failure note cleared after retry');
  check(textOf(card(DEDUP_ID)).includes('1,560 个文件'), 'feed restored after retry');
  // 3) Foreign feed snapshot is ignored, previous entries stay.
  F.feedOverride = {...F.feed, account: '9999', sequence: F.feedSeq + 9};
  await clickRefresh();
  await wait(() => noteText().includes('后台活动来源与当前账号不匹配'), 'foreign feed note');
  check(card(DEDUP_ID) && textOf(card(DEDUP_ID)).includes('1,560 个文件'), 'previous feed retained on foreign response');
  check(!textOf('.sc-panel').includes('9999'), 'foreign account not shown in feed');
  // 4) Stale sequence is dropped silently.
  F.feedOverride = {...F.feed, sequence: 1};
  await clickRefresh();
  await sleep(160);
  check(textOf(card(DEDUP_ID)).includes('1,560 个文件'), 'stale feed not applied');
  // 5) Recovery.
  F.feedOverride = null;
  bumpFeed({[DEDUP_ID]: {done: 1620}});
  await clickRefresh();
  await wait(() => textOf(card(DEDUP_ID)).includes('1,620 个文件 / 4,800 个文件 · 33%'), 'feed recovered');
  check(!$('.sc-panel .sc-activity-note'), 'feed note cleared after recovery');
  noUnexpected();
  artifacts.errors = {foreignControl: '活动控制未确认：账号或会话已改变', transportControl: '操作未确认，已保留原状态，请重试', readFailure: '后台活动读取失败，稍后自动重试', foreignFeed: '后台活动来源与当前账号不匹配，已忽略', staleFeed: 'ignored', noOptimistic: true, sanitized: true};
  trace('Host-A3 +' + elapsed() + 'ms errors: foreign control, failed transport and read failure keep prior state with sanitized text and recover on refresh; foreign feed ignored with note; stale sequence dropped; final dedup 1,620');
};

async function backToGroups() {
  if (panel()) backToGroups.close?.();
  hostView('groups');
  await wait(() => trigger() && trigger().getBoundingClientRect().width > 100, 'group column visible');
  await sleep(80);
}
async function closePanelIfOpen() {
  if (!panel()) return;
  const close = $('.sc-panel button[aria-label="关闭同步中心"]');
  if (close) { close.click(); await wait(() => !panel(), 'panel closed'); }
}

phases['host-jump-subscription'] = async () => {
  await openPanel();
  await wait(() => card('subscription-activity'), 'subscription card ready');
  clickBtn(card('subscription-activity'), '查看订阅');
  await wait(() => !panel(), 'panel closes on jump');
  await wait(() => $('.desk-pane')?.dataset.view === 'settings', 'host view settings');
  const pressed = all('.settings-top .desk-seg button').find(button => button.getAttribute('aria-pressed') === 'true');
  check(textOf(pressed) === '下载规则', 'subscription jump selects 下载规则');
  await wait(() => $('.discovery'), 'real DiscoverySettings mounted');
  check(textOf('.discovery h2') === '订阅下载', 'subscription destination heading');
  check(calls.some(call => call.cmd === 'discovery_state'), 'real subscription settings read');
  jumpLog.push({from: 'subscription-activity', destination: 'settings/下载规则', view: 'settings', category: textOf(pressed)});
  trace('Host-J1 +' + elapsed() + 'ms 查看订阅 -> 设置 › 下载规则 (real DiscoverySettings reads discovery_state); panel closed');
};

phases['host-jump-migration'] = async () => {
  await backToGroups();
  await openPanel();
  await wait(() => card(MIGRATION_ID), 'migration card ready');
  clickBtn(card(MIGRATION_ID), '查看迁移');
  await wait(() => !panel(), 'panel closes on jump');
  await wait(() => $('.desk-pane')?.dataset.view === 'settings', 'host view settings');
  const pressed = all('.settings-top .desk-seg button').find(button => button.getAttribute('aria-pressed') === 'true');
  check(textOf(pressed) === '媒体目录', 'migration jump selects 媒体目录');
  await wait(() => textOf('.preview-settings .ps-path').includes('T3G-preview-cache'), 'real PreviewSettings usage loaded');
  check(textOf('.preview-settings .ps-migrate strong').includes('迁移'), 'real migration block visible');
  jumpLog.push({from: MIGRATION_ID, destination: 'settings/媒体目录', view: 'settings', category: textOf(pressed)});
  trace('Host-J2 +' + elapsed() + 'ms 查看迁移 -> 设置 › 媒体目录 的缓存迁移 (preview_usage loaded for real workspace)');
};

phases['host-jump-dedup'] = async () => {
  await backToGroups();
  await openPanel();
  await wait(() => card(DEDUP_ID), 'dedup card ready');
  const before = calls.filter(call => call.cmd === 'media_page').length;
  clickBtn(card(DEDUP_ID), '查看查重');
  await wait(() => !panel(), 'panel closes on jump');
  await wait(() => $('.desk-pane')?.dataset.view === 'library', 'host view library');
  await wait(() => $('.media-library'), 'real MediaLibrary mounted');
  await wait(() => calls.filter(call => call.cmd === 'media_page').length > before, 'real media_page read in library');
  check(calls.filter(call => call.cmd === 'media_page').every(call => call.args.filter.workspaceScope === JSON.stringify([ACCOUNT, ROOT])), 'library read scoped to workspace');
  jumpLog.push({from: DEDUP_ID, destination: 'library', view: 'library', category: '媒体库'});
  trace('Host-J3 +' + elapsed() + 'ms 查看查重 -> 媒体库 (real MediaLibrary + scoped media_page read)');
};

phases['host-jump-download'] = async () => {
  await backToGroups();
  await openPanel();
  await wait(() => card('download-queue'), 'download card ready');
  clickBtn(card('download-queue'), '查看下载');
  await wait(() => !panel(), 'panel closes on jump');
  await wait(() => $('.desk-pane')?.dataset.view === 'queue', 'host view queue');
  await wait(() => textOf('#queue-title') === '下载中心', 'real download center view');
  const topTabs = all('.qc-tabs > .qc-tab').filter(button => !button.closest('.queue-cards')).map(textOf).join(',');
  check(topTabs === '下载任务,消息链接,待确认', 'download center tabs ' + topTabs);
  check(!$('.queue-primary') && !$('.queue-btn-ghost') && !$('.queue-controls'), 'manual run and refresh controls removed');
  check(!document.body.innerText.includes('执行队列') && !document.body.innerText.includes('暂未读取队列'), 'legacy queue copy removed');
  check(!calls.some(call => call.cmd === 'run_queue' || call.cmd === 'run'), 'background scheduling never calls run_queue');
  jumpLog.push({from: 'download-queue', destination: 'queue', view: 'queue', category: '下载中心'});
  trace('Host-J4 +' + elapsed() + 'ms 查看下载 -> 下载中心 (real download center view, tabs 下载任务/消息链接/待确认, no manual run/refresh, queue_action only list)');
};

phases['host-jump-review'] = async () => {
  await backToGroups();
  await openPanel();
  await wait(() => card('subscription-review'), 'review card ready');
  clickBtn(card('subscription-review'), '查看待确认');
  await wait(() => !panel(), 'panel closes on jump');
  await wait(() => $('.desk-pane')?.dataset.view === 'queue', 'host view queue');
  await wait(() => textOf('#queue-title') === '下载中心', 'download center view for review');
  jumpLog.push({from: 'subscription-review', destination: 'queue', view: 'queue', category: '下载中心'});
  await wait(() => $('.review-panel[aria-label="订阅待确认"]') && document.querySelectorAll('.review-panel article').length===2 && all('.qc-tabs > .qc-tab').filter(button => !button.closest('.queue-cards')).some(button => button.getAttribute('aria-selected') === 'true' && textOf(button) === '待确认'), 'review tab and both native review cards active');
  trace('Host-J5 +' + elapsed() + 'ms 查看待确认 -> 下载中心 / 待确认');
};

async function switchPeer(peer) {
  const title = tracking.groups.find(g => g.peer === peer).dialog.title;
  const old = tracking.groups.find(g => g.peer !== peer).dialog.title;
  const button = all('.group-entry .group-open').find(b => b.title === title);
  check(button && !button.disabled && panel(), 'group button and open panel');
  F.gate = Promise.withResolvers();
  F.visit = peer;
  button.click();
  await wait(() => F.selected === peer && textOf('.work-header h1') === title && button.closest('.group-entry').dataset.active === 'true', 'real group selection');
  await wait(() => F.gate.requested && panel() && !card(DEDUP_ID) && !card(MIGRATION_ID), 'peer switch clears old activity before new reply');
  check(!textOf('.sc-activity').includes(old), 'no old activity while loading');
  // The bridge snapshot is workspace-wide, not peer-filtered. Supply the next
  // synthetic workspace feed only after observing the host clear the old one.
  bumpFeed({[DEDUP_ID]: {group: title}, [MIGRATION_ID]: {group: title}});
  F.gate.resolve();
  F.gate = null;
  await wait(() => [DEDUP_ID, MIGRATION_ID].every(id => textOf(card(id)).includes(title)), 'new activity ownership');
  await clickRefresh();
  const rates = `2.4 MB/s|0 B/s|${peer === SECOND ? '512 KB/s' : '1.0 MB/s'}`;
  await wait(() => rateValues().join('|') === rates && textOf('.sc-current bdi') === title, 'current label and independent rates');
  check(all('.sc-group[data-current=true]').map(el => el.dataset.peer).join() === peer && !textOf('.sc-activity').includes(old), 'current peer and stale activity cleared');
  noUnexpected();
  artifacts.timeline.push({event:'G1', at:elapsed(), peer, title, clearedBeforeReply:true, rates:rateValues(), activity:textOf('.sc-activity')});
  trace(`G1 ${title} selected, previous feed cleared before response, ${rates}`);
}
phases['host-switch'] = async () => {
  await backToGroups();
  await openPanel();
  await wait(() => card(DEDUP_ID) && card(MIGRATION_ID), 'prior cards');
  await switchPeer(PEER);
  await switchPeer(SECOND);
};
phases['host-return'] = () => switchPeer(PEER);

const platform = {kind:'platform', text:'平台冷却中，剩余 40 秒'};
const network = {kind:'network', text:'网络不可用，等待重连'};
const manual = {kind:'manual', text:'手动暂停'};
function reasons(id, expected) {
  const chips = [...card(id).querySelectorAll('.sc-reason')];
  check(chips.length === expected.length && expected.every(r => chips.some(c => c.dataset.reasonKind === r.kind && textOf(c).includes(r.text))), `reason chips ${id}: ${textOf(card(id))}`);
  return chips.map(c => c.dataset.reasonKind);
}
async function control(id, action, dedup, migration) {
  const kind = id === DEDUP_ID ? 'dedup' : 'migration';
  const before = controlLog.length;
  F.hold = true;
  clickBtn(card(id), action === 'pause' ? '暂停' : '恢复');
  await wait(() => F.releaseControl && btnIn(card(id), '确认中…')?.disabled, 'pending control');
  const ipc = controlLog.at(-1).args;
  check(controlLog.length === before + 1 && JSON.stringify(ipc) === JSON.stringify({account:ACCOUNT, root:ROOT, generation:GENERATION, action, kind, id}), 'single scoped control');
  check(card(id).dataset.paused === String(action === 'resume'), 'no optimistic flip');
  F.controlResponse = confirmed(action, id);
  F.hold = false;
  F.releaseControl.resolve();
  await wait(() => card(id).dataset.paused === String(action === 'pause'), 'confirmed control');
  for (const [key, paused, checkpoint] of [[DEDUP_ID,dedup,'1,620 个文件'],[MIGRATION_ID,migration,'3.1 MB']]) {
    check(card(key).dataset.paused === String(paused) && btnIn(card(key), paused ? '恢复' : '暂停')?.disabled === false && textOf(card(key)).includes(checkpoint), 'independent checkpoint ' + key);
  }
  check(rateValues().join('|') === '2.4 MB/s|0 B/s|1.0 MB/s', 'controls leave rates unchanged');
  artifacts.timeline.push({event:'G6', at:elapsed(), ipc, dedup, migration, checkpoints:F.feed.entries.map(e => e.done)});
}
phases['host-both'] = async () => {
  bumpFeed({[DEDUP_ID]: {reasons:[platform]}});
  await clickRefresh();
  await wait(() => textOf(card(DEDUP_ID)).includes(platform.text), 'platform wait');
  await control(DEDUP_ID,'pause',true,false);
  reasons(DEDUP_ID,[platform,manual]);
  await control(MIGRATION_ID,'pause',true,true);
  reasons(MIGRATION_ID,[manual]);
  bumpFeed({[DEDUP_ID]: {reasons:[platform,network]}});
  await clickRefresh();
  await wait(() => textOf(card(DEDUP_ID)).includes(network.text), 'additional network wait');
  artifacts.timeline.push({event:'G2', at:elapsed(), reasons:reasons(DEDUP_ID,[manual,platform,network])});
  trace('G2/G6 both paused, manual + platform + network');
};
phases['host-one'] = async () => {
  await control(DEDUP_ID,'resume',false,true);
  reasons(MIGRATION_ID,[manual]);
  artifacts.timeline.push({event:'G2-resume', at:elapsed(), reasons:reasons(DEDUP_ID,[platform,network])});
  trace('G2/G6 dedup resume removed only manual; migration still paused');
};
phases['host-other'] = async () => {
  await control(DEDUP_ID,'pause',true,true);
  await control(MIGRATION_ID,'resume',true,false);
  reasons(MIGRATION_ID,[]);
  reasons(DEDUP_ID,[manual,platform,network]);
  trace('G6 migration resume left dedup paused with all reasons');
};
phases['host-expire'] = async () => {
  await control(DEDUP_ID,'resume',false,false);
  F.highRates = true;
  await clickRefresh();
  const fresh = ['5.0 MB/s','1.0 MB/s','2.0 MB/s'];
  await wait(() => rateValues().join() === fresh.join(), 'fresh rates');
  const sample = F.sample;
  F.offline = true;
  await clickRefresh();
  await wait(() => alertText().includes('无法读取同步状态'), 'offline error');
  check(!textOf(panel()).includes('PRIVATE'), 'sanitized offline alert');
  await sleep(Math.max(0, sample.at + 5850 - elapsed()));
  const freshAgeMs = elapsed() - sample.at;
  check(freshAgeMs < 6000 && rateValues().join() === fresh.join() && $('.sc-rates').dataset.stale === 'false', 'still fresh just before threshold');
  await wait(() => $('.sc-rates').dataset.stale === 'true', 'default 6s expiry', 1600);
  const at = elapsed(), sampleAgeMs = at - sample.at;
  const mini = all('.sc-mini-rate b').map(textOf);
  check(F.sample === sample && sampleAgeMs >= 6000 && sampleAgeMs < 7000, 'last successful sample clock');
  check(rateValues().join() === '—,—,—' && mini.join() === '—,—,—' && textOf(panel()).includes('采样已过期'), 'all rates expired');
  check(fresh.every(value => !textOf(document.body).includes(value)) && !textOf(document.body).includes('PRIVATE'), 'old values and private errors hidden');
  artifacts.expiry = {sample, at, sampleAgeMs, freshAgeMs, staleAfterMs:6000, fresh, rates:rateValues(), mini, reasons:reasons(DEDUP_ID,[platform,network])};
  noUnexpected();
  trace(`G2/G3/G7 fresh at ${freshAgeMs}ms; expired at ${sampleAgeMs}ms from successful response, six dashes, waits retained`);
};
phases['host-recover'] = async () => {
  F.offline = F.highRates = false;
  bumpFeed({[DEDUP_ID]: {reasons:[]}});
  await clickRefresh();
  await wait(() => !alertText() && rateValues().join('|') === '2.4 MB/s|0 B/s|1.0 MB/s' && !card(DEDUP_ID).querySelector('.sc-reason'), 'online recovery');
  trace('G3 fresh sample restored all rates');
};

phases['host-final'] = async () => {
  await backToGroups();
  await openPanel();
  await wait(() => card(DEDUP_ID) && card(MIGRATION_ID), 'activity entries after jumps');
  check(card(DEDUP_ID).dataset.paused === 'false' && card(MIGRATION_ID).dataset.paused === 'false', 'activity state after navigation');
  check(JSON.stringify(cardOrder()) === JSON.stringify([DEDUP_ID, MIGRATION_ID, 'subscription-activity', 'subscription-review', 'download-queue']), 'category order stable after controls and navigation: ' + cardOrder().join(','));
  check(textOf(card(DEDUP_ID)).includes('1,620 个文件'), 'latest dedup progress retained after jumps');
  noUnexpected();
  const allowed = new Set(['pick_root', 'tracking_list', 'sync_center', 'idle_dispatch', 'cadence_focus', 'cadence_head', 'catalog_preferences', 'catalog_feed', 'catalog_search', 'list_groups', 'background_activity', 'discovery_activity', 'subscription_review', 'queue_action', 'volume_settings', 'preview_usage', 'preview_cache', 'discovery_state', 'sharing_policy', 'media_groups', 'media_page', 'index_duration', 'bot_control', 'web_control', 'download_quota']);
  // Only the three one-shot, exact visit payloads above are permitted outside the baseline.
  artifacts.visits = calls.filter(c => c.cmd === 'tracking_manage').map(c => c.args);
  check(artifacts.visits.map(args => args.peer).join() === [PEER, SECOND, PEER].join(), 'visit order');
  allowed.add('tracking_manage');
  const used = [...new Set(calls.map(call => call.cmd))];
  check(used.every(cmd => allowed.has(cmd)), 'only expected commands: ' + used.join(','));
  const controls = controlLog.map(item => item.args);
  check(controls.length >= 4 && controls.every(args => args.account === ACCOUNT && args.root === ROOT && args.generation === GENERATION && ['pause', 'resume'].includes(args.action)), 'control payload log');
  artifacts.calls = used.map(cmd => ({cmd, count: calls.filter(call => call.cmd === cmd).length}));
  artifacts.controlsLog = controls;
  artifacts.jumps = jumpLog;
  artifacts.commands = calls.map(call => call.cmd);
  artifacts.activityLog = activityLog.reduce((counts, item) => { counts[item.action] = (counts[item.action] || 0) + 1; return counts; }, {});
  artifacts.timeline.push({at: elapsed(), event: 'host-final', controls: controls.length, jumps: jumpLog.length});
  trace(`Host-A4 +${elapsed()}ms final: ${calls.length} IPC calls across ${used.length} commands; ${artifacts.visits.length} scoped visits; ${controls.length} background_activity controls; ${jumpLog.length} host jumps; zero sync_center/queue writes`);
};

window.test = async phase => {
  const fn = phases[phase];
  if (!fn) throw Error('unknown phase ' + phase);
  try {
    await fn();
  } catch (error) {
    trace('FAIL ' + phase + ' ' + String(error && error.message || error).slice(0, 200));
    traceMark = traceList.length;
    throw Error(phase + ' ' + (error && error.message || error));
  }
  const lines = traceList.slice(traceMark);
  traceMark = traceList.length;
  return lines;
};
window.getTrace = () => traceList.slice();
window.getArtifacts = () => clone(artifacts);
window.hostTest = {mount, calls, unexpected, artifacts};

mount();
