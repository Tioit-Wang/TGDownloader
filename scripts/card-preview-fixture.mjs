// Isolated browser fixture for the group video card preview (CandidateGrid + MediaHost).
// No Tauri IPC, backend, real account or daily data is touched; desktop.stream/videoUrl are fixtures.
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import MediaHost from '../src/MediaHost';
import CandidateGrid from '../src/CandidateGrid';
import {desktop} from '../src/desktop';
import {defaultView, defaultFilter} from '../src/candidateModel';
import {serialized} from '../src/browseCache';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
async function wait(fn, label, timeout = 6000) {
  const started = performance.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (performance.now() - started > timeout) throw Error(`timeout: ${label}`);
    await sleep(12);
  }
}
function eq(actual, expected, label) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw Error(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}
function assert(value, label) { if (!value) throw Error(label); }

// Synthetic media element: never touches the network or real playback clock.
const mediaProto = HTMLMediaElement.prototype;
Object.defineProperty(mediaProto, 'src', {
  configurable: true,
  get() { return this.getAttribute('data-url') || ''; },
  set(value) { this.setAttribute('data-url', String(value)); },
});
mediaProto.play = async function () { this.__playCalled = true; };
mediaProto.pause = function () { this.__paused = true; };
mediaProto.load = function () {};

const streams = {open: [], closed: []};
let nextStreamId = 7001;
desktop.stream = (_proxy, _row, close, part) => {
  if (close !== undefined) {
    streams.closed.push(close);
    return Promise.resolve(0);
  }
  const entry = {part, resolve: null, reject: null};
  streams.open.push(entry);
  return new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
};
desktop.videoUrl = id => `fixture-media://${id}`;

const POSTER = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=';
function makeRows(count = 5) {
  return Array.from({length: count}, (_, i) => ({
    line: i + 1, peer: '-7', message_id: 100 + i, media_id: `document:${100 + i}`,
    size: 1000 * (i + 1), imageUrl: POSTER, path: `-7/video-${100 + i}.webm`,
    title: `video-${100 + i}.webm`, duration: 45, date: 1700000000 + i, kind: 'video',
  }));
}

let root, stage;
const gridScope = 'card-grid-test';
const trace = [];
const fact = (name, detail) => { trace.push(detail === undefined ? name : `${name}=${detail}`); };

async function unmount() {
  if (root) { root.unmount(); root = undefined; }
  document.body.replaceChildren();
  for (let round = 0; round < 4; round++) {
    for (const entry of streams.open) entry.reject?.(Error('fixture cleanup'));
    await sleep(30);
  }
  streams.open.length = 0;
  streams.closed.length = 0;
}
async function mount({delay = 160, width = 1200, cols = 5, layout = 'grid', rows} = {}) {
  if (root) root.unmount();
  document.body.replaceChildren();
  document.body.style.margin = '0';
  localStorage.clear();
  localStorage.setItem('tg-media-quality-v1', JSON.stringify({delay, enabled: true}));
  localStorage.setItem('tg-candidate-view-v1:' + gridScope, JSON.stringify({...defaultView, cols, layout, filter: {...defaultFilter}}));
  stage = document.createElement('div');
  stage.id = 'stage';
  stage.style.width = width + 'px';
  document.body.appendChild(stage);
  const list = rows || makeRows();
  root = createRoot(stage);
  root.render(h(MediaHost, {
    scope: '["test-user","demo-root"]', view: 'groups', proxy: '', jobs: [],
    download: async () => ({status: 'added', count: 0, message: 'ok'}),
  }, h(CandidateGrid, {
    group: true, scope: gridScope,
    result: {root: '/tmp/demo-root', rows: list, count: list.length, bytes: list.length * 1000, next: null},
    busy: false, enqueue: async () => ({status: 'added', count: 0, message: 'ok'}),
  })));
  await wait(() => stage.querySelectorAll('.candidate-slot').length === list.length, 'grid mount');
  await frame();
  for (const card of stage.querySelectorAll('.candidate')) for (const animation of card.getAnimations()) animation.finish();
  await frame();
  return stage.querySelectorAll('.candidate-slot');
}

function bindHover(slot, on) {
  for (const el of [slot.querySelector('.candidate'), slot.querySelector('.cg-face')]) {
    if (!el.__origMatches) el.__origMatches = el.matches.bind(el);
    el.matches = selector => selector === ':hover' ? on : el.__origMatches(selector);
  }
}
function enter(slot) {
  bindHover(slot, true);
  slot.querySelector('.cg-face').dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));
}
function leave(slot, {native = true} = {}) {
  bindHover(slot, false);
  const face = slot.querySelector('.cg-face');
  const card = slot.querySelector('.candidate');
  face.dispatchEvent(new MouseEvent('mouseout', {bubbles: true, relatedTarget: document.body}));
  if (native) card.dispatchEvent(new MouseEvent('mouseleave', {bubbles: false}));
}
function setVideoPaused(video, paused) {
  Object.defineProperty(video, 'paused', {configurable: true, value: paused});
}
function ringCenter(ring) {
  const r = ring.getBoundingClientRect();
  return {x: r.left + r.width / 2, y: r.top + r.height / 2};
}
function centerOf(el) {
  const r = el.getBoundingClientRect();
  return {x: r.left + r.width / 2, y: r.top + r.height / 2};
}
function captionInside(face, ring, caption) {
  const f = face.getBoundingClientRect(), r = ring.getBoundingClientRect(), c = caption.getBoundingClientRect();
  const eps = 1;
  assert(c.left >= f.left - eps && c.right <= f.right + eps, `caption horizontal overflow ${JSON.stringify({face: [f.left, f.right], caption: [c.left, c.right]})}`);
  assert(c.top >= r.bottom - eps, `caption not below ring ${r.bottom} -> ${c.top}`);
  assert(c.top >= f.top - eps && c.bottom <= f.bottom + eps, `caption vertical overflow ${JSON.stringify({face: [f.top, f.bottom], caption: [c.top, c.bottom]})}`);
  const speed = caption.querySelector('.cg-hover-speed');
  const sr = speed.getBoundingClientRect();
  assert(sr.left >= c.left - eps && sr.right <= c.right + eps, `speed outside caption ${JSON.stringify({speed: [sr.left, sr.right], caption: [c.left, c.right]})}`);
  assert(speed.scrollWidth <= speed.clientWidth + 1, `speed text clipped: ${speed.textContent}`);
  assert(caption.scrollWidth <= caption.clientWidth + 1, `caption clipped: ${caption.scrollWidth}>${caption.clientWidth}`);
  return {face: f, ring: r, caption: c};
}

async function runMain() {
  // ---- threshold, loading at play-button centre, real speed, phases, leave ----
  let slots = await mount({delay: 160, width: 1200, cols: 5});
  let slot = slots[0];
  const face = slot.querySelector('.cg-face');
  const play = slot.querySelector('.candidate-play');
  assert(play && play.tagName === 'BUTTON' && play.getAttribute('aria-label') === '预览 video-100.webm', 'play button semantics');
  assert(play.innerHTML.includes('<svg'), 'play button has icon');
  const playCenter = centerOf(play);
  const playWidth = play.getBoundingClientRect().width;
  const field = getComputedStyle(play);
  eq(field.pointerEvents, 'none', 'play pointer-events base');
  eq(field.opacity, '0', 'play hidden before hover');
  eq(play.offsetWidth, 44, 'default play size');

  let releaseQueue;
  const queued = serialized(() => new Promise(resolve => { releaseQueue = resolve; }));
  const armedAt = performance.now();
  enter(slot);
  await sleep(70);
  assert(!face.querySelector('.cg-hover-loading'), 'loading appears before hover threshold');
  await wait(() => face.querySelector('.cg-hover-loading'), 'loading at threshold');
  const appearedAfter = performance.now() - armedAt;
  assert(appearedAfter >= 140, `loading not before threshold (${appearedAfter.toFixed(0)}ms)`);
  assert(appearedAfter < 900, `loading delayed past threshold (${appearedAfter.toFixed(0)}ms)`);
  fact('threshold-ms', Math.round(appearedAfter));

  const loading = face.querySelector('.cg-hover-loading');
  assert(loading.dataset.phase === 'prepare', 'initial phase prepare');
  assert(loading.dataset.state === 'loading', 'initial state loading');
  assert(loading.dataset.hasSpeed === 'false', 'initial speed flag false');
  eq(loading.querySelector('.cg-hover-phase').textContent, '准备中', 'initial phase text');
  eq(loading.querySelector('.cg-hover-speed').textContent, '暂无速度', 'initial honest speed');
  await sleep(180);
  const ring = loading.querySelector('.cg-hover-ring');
  const caption = loading.querySelector('.cg-hover-caption');
  const ringC = ringCenter(ring);
  captionInside(face, ring, caption);
  eq(getComputedStyle(play).display, 'none', 'play button hidden while loading');
  eq(getComputedStyle(ring, '::before').animationName, 'cg-spin', 'spinner animates');
  assert(Math.abs(ringC.x - playCenter.x) < 1 && Math.abs(ringC.y - playCenter.y) < 1, `loading not at play centre: play ${JSON.stringify(playCenter)} loading ${JSON.stringify(ringC)}`);
  assert(typeof releaseQueue === 'function', 'queue blocker did not start');
  releaseQueue();
  await queued;
  await wait(() => streams.open.length === 1, 'stream requested');
  eq(loading.dataset.phase, 'connecting', 'phase connecting');
  eq(loading.querySelector('.cg-hover-phase').textContent, '连接中', 'connecting label');
  assert(streams.open[0].part, 'meter part callback supplied');

  streams.open[0].resolve(nextStreamId++);
  const video = await wait(() => face.querySelector('video'), 'hover video element');
  eq(loading.dataset.phase, 'loading', 'phase loading');
  eq(loading.querySelector('.cg-hover-phase').textContent, '加载中', 'loading label');
  eq(video.getAttribute('data-url'), 'fixture-media://7001', 'video url');
  eq(video.getAttribute('crossorigin'), 'anonymous', 'video CORS');
  eq(getComputedStyle(play).display, 'none', 'play hidden while video exists');

  streams.open[0].part([1048576, 1000]);
  eq(loading.querySelector('.cg-hover-speed').textContent, '↓ 1.0 MB/s', 'real meter speed');
  eq(loading.dataset.hasSpeed, 'true', 'speed flag true');
  fact('real-speed', loading.querySelector('.cg-hover-speed').textContent);

  setVideoPaused(video, false);
  video.dispatchEvent(new Event('waiting'));
  eq(loading.dataset.phase, 'buffering', 'phase buffering');
  eq(loading.querySelector('.cg-hover-phase').textContent, '缓冲中', 'buffering label');
  eq(loading.dataset.state, 'loading', 'loading shown while buffering');
  assert(getComputedStyle(loading).display !== 'none', 'loading visible while buffering');
  eq(loading.querySelector('.cg-hover-speed').textContent, '↓ 1.0 MB/s', 'buffering keeps real speed');

  video.dispatchEvent(new Event('playing'));
  eq(loading.dataset.phase, 'playing', 'phase playing');
  eq(loading.dataset.state, 'playing', 'state playing');
  eq(getComputedStyle(loading).display, 'none', 'loading hidden while playing');
  eq(getComputedStyle(play).display, 'none', 'play hidden while inline video');

  video.dispatchEvent(new Event('seeking'));
  eq(loading.dataset.phase, 'buffering', 'seeking returns buffering');
  eq(loading.dataset.state, 'loading', 'buffering shows loading again');
  assert(getComputedStyle(loading).display !== 'none', 'loading visible after rebuffer');

  leave(slot);
  assert(!face.querySelector('.cg-hover-loading'), 'leave removes loading');
  assert(!face.querySelector('video'), 'leave removes video');
  await wait(() => streams.closed.includes(7001), 'leave releases stream');
  fact('phases', 'prepare>connecting>loading>buffering>playing>buffering');

  // ---- re-enter starts over: full threshold, fresh state, fresh meter ----
  await sleep(40);
  const reAt = performance.now();
  enter(slot);
  await sleep(80);
  assert(!face.querySelector('.cg-hover-loading'), 're-enter restarts threshold');
  await wait(() => face.querySelector('.cg-hover-loading'), 're-enter loading');
  assert(performance.now() - reAt >= 140, 're-enter did not wait full threshold');
  const second = face.querySelector('.cg-hover-loading');
  assert(['prepare', 'connecting'].includes(second.dataset.phase), 're-enter phase');
  eq(second.querySelector('.cg-hover-speed').textContent, '暂无速度', 're-enter does not inherit old speed');
  await wait(() => streams.open.length === 2, 're-enter stream');
  streams.open[1].resolve(7002);
  await wait(() => face.querySelector('video[data-url="fixture-media://7002"]'), 're-enter video');
  eq(second.querySelector('.cg-hover-speed').textContent, '暂无速度', 'no fabricated speed for new stream');
  leave(slot);
  await wait(() => streams.closed.includes(7002), 'second stream released');

  // ---- leave before threshold cancels without opening ----
  const openedBefore = streams.open.length;
  enter(slot);
  await sleep(70);
  leave(slot, {native: false});
  await sleep(240);
  assert(!face.querySelector('.cg-hover-loading'), 'early leave leaves no loading');
  eq(streams.open.length, openedBefore, 'early leave did not open stream');

  // ---- stale meter never fakes a speed ----
  enter(slot);
  await wait(() => face.querySelector('.cg-hover-loading'), 'stale-test loading');
  await wait(() => streams.open.length === 3, 'stale-test stream');
  streams.open[2].resolve(7003);
  await wait(() => face.querySelector('video'), 'stale-test video');
  streams.open[2].part([1048576, 1000]);
  const stale = face.querySelector('.cg-hover-loading');
  eq(stale.querySelector('.cg-hover-speed').textContent, '↓ 1.0 MB/s', 'stale-test initial speed');
  await sleep(2650);
  eq(stale.querySelector('.cg-hover-speed').textContent, '暂无速度', 'stale speed cleared');
  eq(stale.dataset.hasSpeed, 'false', 'stale speed flag cleared');
  leave(slot);
  await wait(() => streams.closed.includes(7003), 'stale-test released');

  // ---- local preview: no network speed exists ----
  const localRows = [{
    line: 1, peer: '-7', message_id: 201, media_id: 'document:201', localId: 4242,
    size: 900, imageUrl: POSTER, path: '-7/local-201.webm', title: 'local-201.webm', duration: 30, kind: 'video',
  }];
  const openedLocal = streams.open.length;
  let localSlots = await mount({delay: 120, rows: localRows, width: 900, cols: 3});
  let localSlot = localSlots[0];
  enter(localSlot);
  await wait(() => localSlot.querySelector('.cg-hover-loading'), 'local loading');
  const localVideo = await wait(() => localSlot.querySelector('.cg-face video'), 'local video');
  const localLoading = localSlot.querySelector('.cg-hover-loading');
  eq(localLoading.dataset.phase, 'local', 'local phase');
  eq(localLoading.querySelector('.cg-hover-phase').textContent, '本地', 'local label');
  eq(localLoading.querySelector('.cg-hover-speed').textContent, '暂无速度', 'local honest speed');
  eq(localVideo.getAttribute('data-url'), 'fixture-media://4242', 'local video url');
  eq(streams.open.length, openedLocal, 'local preview opened no network stream');
  setVideoPaused(localVideo, false);
  localVideo.dispatchEvent(new Event('playing'));
  eq(localLoading.dataset.state, 'playing', 'local playing hides loading');
  leave(localSlot);

  // ---- failure keeps a visible error and removes loading ----
  let errorSlots = await mount({delay: 120, rows: makeRows(2), width: 900, cols: 3});
  let errorSlot = errorSlots[0];
  const errorFace = errorSlot.querySelector('.cg-face');
  const openedBeforeError = streams.open.length;
  enter(errorSlot);
  await wait(() => errorFace.querySelector('.cg-hover-loading'), 'error loading');
  await wait(() => streams.open.length === openedBeforeError + 1, 'error stream');
  streams.open.at(-1).reject(Error('fixture stream refused'));
  const note = await wait(() => errorFace.querySelector('.media-preview-state'), 'error note');
  eq(note.textContent, '预览失败 · 点击重试', 'error message');
  assert(!errorFace.querySelector('.cg-hover-loading'), 'error removes loading');
  assert(!errorFace.querySelector('video'), 'error removes video');
  await wait(() => !errorFace.querySelector('.media-preview-state'), 'error note clears', 3000);
  assert(getComputedStyle(errorSlot.querySelector('.candidate-play')).display !== 'none', 'play button returns after error');
  leave(errorSlot);

  // ---- entering through the title then moving straight onto the play button still arms preview ----
  const skipSlots = await mount({delay: 150, width: 1000, cols: 4, rows: makeRows(2)});
  const skipSlot = skipSlots[0];
  const skipFace = skipSlot.querySelector('.cg-face');
  const skipPlay = skipSlot.querySelector('.candidate-play');
  const openedBeforeSkip = streams.open.length;
  bindHover(skipSlot, true);
  skipSlot.querySelector('.cg-body').dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));
  await sleep(70);
  assert(!skipFace.querySelector('.cg-hover-loading'), 'title hover must not start preview');
  skipPlay.dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));
  await sleep(70);
  assert(!skipFace.querySelector('.cg-hover-loading'), 'play hover skipped threshold');
  await wait(() => skipFace.querySelector('.cg-hover-loading'), 'loading from play hover');
  const skipLoading = skipFace.querySelector('.cg-hover-loading');
  assert(['prepare', 'connecting'].includes(skipLoading.dataset.phase), 'play-hover phase');
  eq(skipLoading.querySelector('.cg-hover-phase').textContent, skipLoading.dataset.phase === 'prepare' ? '准备中' : '连接中', 'play-hover label');
  eq(skipLoading.querySelector('.cg-hover-speed').textContent, '暂无速度', 'play-hover honest speed');
  await wait(() => streams.open.length === openedBeforeSkip + 1, 'play-hover stream');
  skipPlay.click();
  await wait(() => document.querySelector('.fp-root'), 'player opened from play button');
  assert(!skipFace.querySelector('.cg-hover-loading'), 'play click left loading after play hover');
  document.querySelector('.fp-btn-close')?.click();
  await wait(() => !document.querySelector('.fp-root'), 'player closed after play button');
  for (const entry of streams.open) entry.reject(Error('fixture cleanup'));
  await sleep(40);
  await unmount();

  // ---- responsive geometry: 3-8 cols, narrow cards and list layout ----
  const speeds = [[1048576, 1000], [100_000_000, 100]];
  let checks = 0;
  for (const [width, cols, layout, label] of [
    [1200, 5, 'grid', 'grid-1200-5'], [880, 5, 'grid', 'grid-880-5'], [1000, 7, 'grid', 'grid-1000-7'],
    [900, 8, 'grid', 'grid-900-8'], [620, 5, 'grid', 'grid-620-5'], [540, 5, 'grid', 'grid-540-5'],
    [800, 5, 'list', 'list-800'],
  ]) {
    const slotsN = await mount({delay: 100, width, cols, layout, rows: makeRows(4)});
    const s = slotsN[0];
    const f = s.querySelector('.cg-face');
    const p = s.querySelector('.candidate-play');
    assert(p, `missing play ${label}`);
    const pBox = p.getBoundingClientRect();
    const pSize = p.offsetWidth;
    assert(pSize > 20 && Math.abs(pBox.height - pBox.width) < 0.5, `play size ${label} ${pSize}`);
    assert(pBox.left >= f.getBoundingClientRect().left - 1 && pBox.right <= f.getBoundingClientRect().right + 1, `play overflow ${label}`);
    const pc = centerOf(p);
    const opened = streams.open.length;
    enter(s);
    await wait(() => f.querySelector('.cg-hover-loading'), `loading ${label}`);
    const ld = f.querySelector('.cg-hover-loading');
    const rg = ld.querySelector('.cg-hover-ring');
    const cp = ld.querySelector('.cg-hover-caption');
    await sleep(180);
    const rc = ringCenter(rg);
    assert(Math.abs(rc.x - pc.x) < 1 && Math.abs(rc.y - pc.y) < 1, `ring centre ${label}`);
    captionInside(f, rg, cp);
    await wait(() => streams.open.length === opened + 1, `stream ${label}`);
    const entry = streams.open.at(-1);
    entry.resolve(8000 + checks);
    await wait(() => f.querySelector('video'), `video ${label}`);
    for (const sample of speeds) {
      entry.part(sample);
      await frame();
      const shown = ld.querySelector('.cg-hover-caption');
      const ringNow = ld.querySelector('.cg-hover-ring');
      captionInside(f, ringNow, shown);
      const phase = shown.querySelector('.cg-hover-phase');
      if (getComputedStyle(phase).display === 'none') {
        assert(shown.querySelector('.cg-hover-speed').textContent.includes('MB/s'), `speed missing ${label}`);
      }
    }
    // Buffering label also fits at this width.
    const v = f.querySelector('video');
    setVideoPaused(v, false);
    v.dispatchEvent(new Event('waiting'));
    await frame();
    captionInside(f, rg, ld.querySelector('.cg-hover-caption'));
    fact(`layout-${label}`, `play=${pSize}px spin=${rg.offsetWidth}px`);
    leave(s);
    checks++;
  }
  // narrow card breakpoints actually shrink the play button
  const widths = {};
  for (const [w, cols] of [[1200, 5], [620, 5], [560, 8]]) {
    const sn = await mount({delay: 100, width: w, cols, rows: makeRows(2)});
    widths[`${w}px`] = sn[0].querySelector('.candidate-play').offsetWidth;
  }
  assert(widths['1200px'] > widths['560px'], `play size should adapt in narrow cards ${JSON.stringify(widths)}`);
  fact('play-widths', JSON.stringify(widths));

  await unmount();
  return {trace, checks};
}

async function runReduced() {
  assert(matchMedia('(prefers-reduced-motion: reduce)').matches, 'reduced motion media emulation missing');
  const slots = await mount({delay: 100, width: 900, cols: 4, rows: makeRows(2)});
  const slot = slots[0], face = slot.querySelector('.cg-face');
  const play = slot.querySelector('.candidate-play');
  eq(getComputedStyle(play).transitionDuration, '0s', 'reduced motion disables play transition');
  enter(slot);
  await wait(() => face.querySelector('.cg-hover-loading'), 'reduced loading');
  const loading = face.querySelector('.cg-hover-loading');
  const ring = loading.querySelector('.cg-hover-ring');
  eq(getComputedStyle(loading).animationName, 'none', 'reduced motion disables entrance');
  eq(getComputedStyle(ring, '::before').animationName, 'cg-spin', 'spinner still conveys loading');
  assert(getComputedStyle(ring, '::before').animationDuration === '1.6s', 'reduced spinner slows to 1.6s');
  await wait(() => streams.open.length === 1, 'reduced stream queued');
  leave(slot);
  streams.open[0].reject(Error('fixture cleanup'));
  await sleep(40);
  await unmount();
  return {trace};
}

// ---- real mouse (CDP Input) scenario helpers ----
async function pointerSetup() {
  const slots = await mount({delay: 800, width: 1000, cols: 4, rows: makeRows(3)});
  const slot = slots[0];
  const face = slot.querySelector('.cg-face');
  const play = slot.querySelector('.candidate-play');
  const fr = face.getBoundingClientRect(), pr = play.getBoundingClientRect();
  return {
    face: {left: fr.left, top: fr.top, right: fr.right, bottom: fr.bottom},
    play: {x: pr.left + pr.width / 2, y: pr.top + pr.height / 2},
    outside: {x: 4, y: 4},
    facePoint: {x: fr.left + 14, y: fr.top + 14},
    titlePoint: (() => { const r = slot.querySelector('.cg-title').getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2}; })(),
  };
}
function pointerState() {
  const slot = document.querySelector('.candidate-slot');
  const face = slot.querySelector('.cg-face');
  const play = slot.querySelector('.candidate-play');
  const loading = face.querySelector('.cg-hover-loading');
  const ps = getComputedStyle(play);
  return {
    playOpacity: Number(ps.opacity),
    playDisplay: ps.display,
    playPointerEvents: ps.pointerEvents,
    playTransform: ps.transform,
    playBackgroundColor: ps.backgroundColor,
    playBackgroundImage: ps.backgroundImage,
    loading: loading ? {
      phase: loading.dataset.phase, state: loading.dataset.state, hasSpeed: loading.dataset.hasSpeed,
      phaseText: loading.querySelector('.cg-hover-phase').textContent,
      speedText: loading.querySelector('.cg-hover-speed').textContent,
      display: getComputedStyle(loading).display,
    } : null,
    video: !!face.querySelector('video'),
    streamsOpen: streams.open.length,
    streamsClosed: streams.closed.slice(),
    hasPlayer: !!document.querySelector('.fp-root'),
  };
}
async function pointerResetStreams() {
  for (const entry of streams.open) entry.reject?.(Error('fixture cleanup'));
  await sleep(40);
  streams.open.length = 0;
  streams.closed.length = 0;
  return true;
}
function pointerResolve() {
  const entry = streams.open.at(-1);
  if (!entry || !entry.resolve) throw Error('no pending stream');
  entry.resolve(9100 + streams.open.length);
  return true;
}
function pointerPart(bytes, ms) {
  streams.open.at(-1).part([bytes, ms]);
  return true;
}
function pointerVideoEvent(type) {
  const video = document.querySelector('.candidate-slot .cg-face video');
  if (!video) throw Error('no hover video');
  setVideoPaused(video, false);
  video.dispatchEvent(new Event(type));
  return true;
}

async function coverRecovery() {
  const original = {covers: desktop.covers, previewCache: desktop.previewCache};
  const canvas = document.createElement('canvas');
  const jpeg = width => { canvas.width = width; return canvas.toDataURL('image/jpeg').split(',')[1]; };
  const poster = jpeg(32), full = jpeg(320), calls = [0, 0, 0, 0, 0];
  const saved = [];
  desktop.previewCache = async (_, key, value) => {
    if (value) saved.push(value.split(',')[1] === full);
    return value || null;
  };
  desktop.covers = async (_, peer, rows) => {
    const result = rows.map(row => {
      const i = row.message_id - 100;
      calls[i]++;
      return i === 2 || (i === 1 && calls[i] === 1) ? null : full;
    });
    if (rows.some(row => row.message_id === 104) && calls[4] === 1) throw Error('temporary');
    return result;
  };
  try {
    const slots = await mount({rows: makeRows().map(row => ({...row, imageUrl: undefined, poster}))});
    const widths = () => [...slots].map(slot => slot.querySelector('.cg-face img')?.naturalWidth || 0);
    await wait(() => calls.every(Boolean), 'initial cover requests');
    await sleep(4700);
    eq(calls, [1, 2, 3, 1, 2], 'only transient or missing covers retry');
    const result = {widths: widths(), calls, saved};
    console.log('cover recovery', JSON.stringify(result));
    eq(result.widths, [320, 320, 32, 320, 320], 'cover fallback and recovery ' + JSON.stringify(calls));
    assert(calls[0] === 1 && calls[2] <= 3 && saved.length === 4 && saved.every(Boolean), 'bounded retry; save only full covers');
    return result;
  } finally {
    await unmount();
    Object.assign(desktop, original);
  }
}
window.__card = {coverRecovery, runMain, runReduced, pointerSetup, pointerState, pointerResolve, pointerPart, pointerVideoEvent, pointerResetStreams};
