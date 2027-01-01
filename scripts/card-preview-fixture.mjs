// Isolated browser fixture for the group video card preview (CandidateGrid + MediaHost).
// No Tauri IPC, backend, real account or daily data is touched; desktop.stream/videoUrl are fixtures.
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import MediaHost from '../src/MediaHost';
import CandidateGrid from '../src/CandidateGrid';
import {desktop} from '../src/desktop';
import {defaultView, defaultFilter} from '../src/candidateModel';
import {useMedia} from '../src/mediaContext';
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
  assert(!video.closest('[title]'), 'inline video must not inherit a metadata tooltip');
  eq(slot.querySelector('.cg-title').textContent, 'video-100.webm', 'card title retained during preview');
  assert(slot.querySelector('.candidate-open').getAttribute('aria-description')?.includes('video-100.webm'), 'video details accessible without a tooltip');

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
    if (rows.some(row => row.message_id === 104) && calls[4] === 1) throw '网络或引擎连接中断';
    return result;
  };
  try {
    // Keep the batch-level transport failure isolated even if viewport priority reorders cards.
    const slots = await mount({rows: makeRows().map((row,i) => ({...row, peer:i===4?'-8':row.peer, imageUrl: undefined, poster,
      ...(i===4?{retryCover:true,catalog:{remote:'unknown',local:'none',item:0,version:row.media_id}}:{})}))});
    const widths = () => [...slots].map(slot => slot.querySelector('.cg-face img')?.naturalWidth || 0);
    await wait(() => calls.every(Boolean), 'initial cover requests');
    await sleep(4700);
    eq(calls, [1, 2, 3, 1, 2], 'only transient or missing covers retry');
    const result = {widths: widths(), calls, saved};
    console.log('cover recovery', JSON.stringify(result));
    eq(result.widths, [320, 320, 0, 320, 320], 'no blurred poster on failed cover ' + JSON.stringify(calls));
    assert(!slots[2].querySelector('.cg-face img').hasAttribute('src') && slots[2].querySelector('.cg-fallback svg'), 'type icon replaces stripped JPEG');
    assert(calls[0] === 1 && calls[2] <= 3 && saved.length === 4 && saved.every(Boolean), 'bounded retry; save only full covers');
    return result;
  } finally {
    await unmount();
    Object.assign(desktop, original);
  }
}
window.__card = {coverRecovery, runMain, runReduced, pointerSetup, pointerState, pointerResolve, pointerPart, pointerVideoEvent, pointerResetStreams};

window.__card.groupSelection = async () => {
  const rows = makeRows(5);
  rows[2].downloadBlocked = 'unavailable';
  try {
    await mount({rows});
    const pick = () => [...stage.querySelectorAll('.candidate-slot[data-selected=true]')].map(e=>Number(e.dataset.message)).sort();
    const click = async selector => {stage.querySelector(selector).click();await frame();};
    const key = async value => {
      stage.querySelector('.cg-invert').dispatchEvent(new KeyboardEvent('keydown',{key:value,ctrlKey:true,bubbles:true,cancelable:true}));
      await frame();
    };
    await click('.cg-select-all');
    eq(pick(),[100,101,103,104],'skip blocked rows');
    await key('a');eq(pick().length,4,'repeat select all is idempotent');
    await click('.cg-invert');eq(pick(),[],'invert all');
    await click('[data-message="100"] .candidate-pick input');
    await key('i');eq(pick(),[101,103,104],'invert partial selection');
    const query = stage.querySelector('.cg-search-input');
    const filter = async (text,count) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(query,text);
      query.dispatchEvent(new Event('input',{bubbles:true}));
      await wait(()=>stage.querySelectorAll('.candidate-slot').length===count,'filtered selection');
    };
    await filter('#101',1);await click('.cg-invert');await filter('',5);
    eq(pick(),[103,104],'filtered inversion preserves hidden selection');
    await click('.cg-clear');eq(pick(),[],'clear all');
    return {selectable:4,blocked:1};
  } finally {await unmount();}
};

window.__card.queuePlayback = async () => {
  const {default: QueueCards} = await import('../src/QueueCards');
  const previous = {...desktop};
  const opened = [], closed = [], mutations = [];
  Object.assign(desktop, {
    available: () => true, covers: async () => [null], previewCache: async () => null,
    mediaPage: async () => { throw Error('no library in fixture'); },
    stream: async (_, row, close) => {
      if (close !== undefined) { closed.push(close); return 0; }
      opened.push([row.message_id, row.media_id, row.size]); return 811;
    },
  });
  const job = {id:31, peer:'-7', message:81, media_id:'document:12', path:'sample.mp4', bytes:8000000, state:'downloading', attempt:1, available:0};
  const render = (bytes, completed=false, paused=false) => {
    const jobs = [{...job, state:completed?'completed':paused?'paused':'downloading'}, {...job,id:32,path:'notes.pdf'}, {...job,id:33,state:'paused'}];
    root.render(h(MediaHost, {scope:'["demo","root"]',view:'queue',jobs,proxy:'',download:async()=>{}},
      h(QueueCards,{jobs, selected:new Set(), select:ids=>{if(ids.size)mutations.push('select');}, locked:false,
        running:!completed, act:()=>mutations.push('act'),remove:()=>mutations.push('remove'),
        progress:completed?[]:[{at:31,bytes,total:job.bytes,bps:100000}], receipts:[], now:1})));
  };
  try {
    stage = document.createElement('div'); document.body.appendChild(stage); root=createRoot(stage);
    render(800000);
    const button = await wait(()=>stage.querySelector('.qc-media-play'), 'active task play button');
    eq(stage.querySelectorAll('.qc-media-play').length,1,'exclude paused/non-video');
    stage.querySelector('[aria-label="下载列表视图"]').click();
    await wait(()=>stage.querySelector('.qc-list[data-layout=list]'),'list layout');
    eq(button.isConnected,true,'list reuses active task');
    button.click();
    await wait(()=>opened.length && document.querySelector('.fp-btn-close'),'open while downloading');
    eq(opened,[[81,'document:12',8000000]],'exact queue source');
    const video = await wait(()=>document.querySelector('.fp-root video[data-url="fixture-media://811"]'),'queue stream attached');
    // The fixture stores src in data-url to prevent real network requests.
    const attr = video.getAttribute.bind(video);
    video.getAttribute = key => key === 'src' ? video.src : attr(key);
    Object.defineProperties(video,{duration:{value:120}, currentTime:{value:0,writable:true}});
    // 边下边播共用同一浮动播放器：真实 video.buffered 呈不连续区间，空洞不补。
    const spansOf = () => [...document.querySelectorAll('.fp-root .fp-seek-loaded')].map(el => [Number(el.dataset.start), Number(el.dataset.end)]);
    Object.defineProperty(video,'buffered',{configurable:true, value:{length:2, start:i=>[0,70][i], end:i=>[30,85][i]}});
    video.dispatchEvent(new Event('loadedmetadata'));
    video.dispatchEvent(new Event('progress'));
    await wait(()=>spansOf().length===2,'queue segmented buffer');
    eq(spansOf(),[[0,30],[70,85]],'downloading player keeps real buffered ranges');
    const seek = await wait(()=>document.querySelector('.fp-seek[max="120"]:enabled'),'seek available');
    seek.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(seek,'72');
    seek.dispatchEvent(new Event('input',{bubbles:true}));
    seek.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
    await wait(()=>video.currentTime===72,'seek beyond downloaded progress');
    const played = () => parseFloat(document.querySelector('.fp-root .fp-seek-played')?.style.width || 'NaN');
    await wait(()=>Math.abs(played()-60)<.02,'played bar at 60%');
    eq(spansOf(),[[0,30],[70,85]],'seek leaves the unloaded hole unfilled');
    seek.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(seek,'15');
    seek.dispatchEvent(new Event('input',{bubbles:true}));
    seek.dispatchEvent(new PointerEvent('pointercancel',{bubbles:true}));
    await frame();eq(video.currentTime,72,'cancel scrub keeps previous position');
    stage.querySelector('[aria-label="下载网格视图"]').click();
    await wait(()=>stage.querySelector('.qc-list[data-layout=grid]'),'grid layout');
    eq(video.isConnected,true,'layout switch keeps decoder');
    eq(closed,[],'seek keeps stream open');
    render(4000000);
    await wait(()=>stage.querySelector('.qc-progress-text')?.textContent.includes('50%'),'progress while player open');
    document.querySelector('.fp-btn-close').click();
    await wait(()=>closed.includes(811),'release player only');
    render(6000000);
    await wait(()=>stage.querySelector('.qc-progress-text')?.textContent.includes('75%'),'progress after close');
    render(6000000,false,true);
    await wait(()=>!stage.querySelector('.qc-media-play'),'paused row ignores late progress');
    render(8000000,true);
    const local=await wait(()=>stage.querySelector('[title="本地播放"]'),'switch to local');
    local.click();
    await wait(()=>document.querySelector('.fp-root video')?.src==='fixture-media://31','completed source');
    eq(opened.length,1,'no remote reopen'); eq(mutations,[],'no queue mutation');
    return {progress:[10,50,75,100],opened:opened.length,closed:closed.length};
  } finally { await unmount(); Object.assign(desktop,previous); }
};

// 在线与边下边播共用 FloatingPlayer：真实 video.buffered 分段进度条（不连续区间、跳转不填洞、切换清空、键盘与拖动保留）。
window.__card.bufferBar = async () => {
  const previous = {...desktop};
  const opened = [], closed = [];
  let media, streamId = 9000;
  Object.assign(desktop, {
    available: () => true, covers: async () => [null], previewCache: async () => null,
    mediaPage: async () => { throw Error('no library in fixture'); },
    videoUrl: id => `fixture-media://${id}`,
    stream: async (_, row, close) => {
      if (close !== undefined) { closed.push(close); return 0; }
      opened.push(row.message_id);
      return ++streamId;
    },
  });
  function Access() { media = useMedia(); return h('span', null); }
  const rows = [1, 2].map(i => ({
    peer: '-7', message_id: 90 + i, media_id: `document:${90 + i}`, size: 1000000 * i,
    path: `-7/bar-${i}.mp4`, title: `bar-${i}.mp4`, duration: i === 1 ? 120 : 60, kind: 'video',
  }));
  const ranges = (...list) => ({length: list.length, start: i => list[i][0], end: i => list[i][1]});
  const near = (actual, expected, label) => assert(Math.abs(actual - expected) < .02, `${label}: ${actual} != ${expected}`);
  const spansOf = () => [...document.querySelectorAll('.fp-root .fp-seek-loaded')].map(el => ({
    start: Number(el.dataset.start), end: Number(el.dataset.end),
    left: parseFloat(el.style.left), width: parseFloat(el.style.width),
  }));
  const pairs = () => spansOf().map(s => [s.start, s.end]);
  const played = () => parseFloat(document.querySelector('.fp-root .fp-seek-played')?.style.width || 'NaN');
  const setValue = (input, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', {bubbles: true}));
  };
  const tune = (video, duration) => {
    const attr = video.getAttribute.bind(video);
    video.getAttribute = key => key === 'src' ? video.src : attr(key);
    Object.defineProperties(video, {
      duration: {value: duration, configurable: true},
      currentTime: {value: 0, writable: true, configurable: true},
    });
    return video;
  };
  const buffer = (video, list) => {
    Object.defineProperty(video, 'buffered', {configurable: true, value: ranges(...list)});
    video.dispatchEvent(new Event('progress'));
  };
  try {
    stage = document.createElement('div'); document.body.appendChild(stage); root = createRoot(stage);
    root.render(h(MediaHost, {scope: '["demo","bar"]', view: 'queue', jobs: [], proxy: '', download: async () => ({status: 'added', count: 0})}, h(Access)));
    await wait(() => media, 'media context');
    media.open(rows[0], rows);
    const video = tune(await wait(() => document.querySelector('.fp-root video[data-url="fixture-media://9001"]'), 'first stream'), 120);
    video.dispatchEvent(new Event('loadedmetadata'));
    await wait(() => document.querySelector('.fp-root .fp-seek[max="120"]:enabled'), 'seek ready');

    Object.defineProperty(video, 'networkState', {configurable: true, value: 2});
    Object.defineProperty(video, 'buffered', {configurable: true, value: ranges([0, 10], [70, 70.005])});
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    eq(pairs(), [[0, 10], [70, 70.005]], 'subpixel range painted before delayed progress event');
    // 1. Non-contiguous real buffered ranges render as separate segments over the unloaded base.
    buffer(video, [[0, 10], [25, 40]]);
    await wait(() => spansOf().length === 2 && spansOf()[1].end === 40, 'two buffered segments');
    let spans = spansOf();
    eq(pairs(), [[0, 10], [25, 40]], 'real discontinuous ranges');
    near(spans[0].left, 0, 'segment 1 left');
    near(spans[0].width, 10 / 120 * 100, 'segment 1 width');
    near(spans[1].left, 25 / 120 * 100, 'segment 2 left');
    near(spans[1].width, 15 / 120 * 100, 'segment 2 width');
    assert(spans[0].left + spans[0].width < spans[1].left - 1, 'gap between ranges stays unloaded');
    const trackBox = document.querySelector('.fp-root .fp-seek-track').getBoundingClientRect();
    const inputBox = document.querySelector('.fp-root .fp-seek').getBoundingClientRect();
    const segBoxes = [...document.querySelectorAll('.fp-root .fp-seek-loaded')].map(el => el.getBoundingClientRect());
    const scale = trackBox.height / 4;
    assert(trackBox.height > 3.5 && trackBox.width > 100, `track box ${trackBox.width}x${trackBox.height}`);
    assert(inputBox.height > 17 && Math.abs((trackBox.left - inputBox.left) - 6 * scale) < .3 && Math.abs((trackBox.right - inputBox.right) + 6 * scale) < .3, 'track inset matches thumb travel');
    assert(Math.abs(segBoxes[0].width - trackBox.width * 10 / 120) < 1, 'segment 1 pixel width');
    assert(Math.abs((segBoxes[1].left - trackBox.left) - trackBox.width * 25 / 120) < 1, 'segment 2 pixel left');
    assert(segBoxes[0].right < segBoxes[1].left - 1, 'unloaded gap has real pixel width');
    const trackColor = getComputedStyle(document.querySelector('.fp-root .fp-seek-track')).backgroundColor;
    const loadedColor = getComputedStyle(document.querySelector('.fp-root .fp-seek-loaded')).backgroundColor;
    const playedColor = getComputedStyle(document.querySelector('.fp-root .fp-seek-played')).backgroundColor;
    eq([trackColor, loadedColor, playedColor],
      ['rgba(255, 255, 255, 0.18)', 'rgba(226, 238, 247, 0.5)', 'rgb(100, 223, 204)'], 'unloaded / buffered / played contrast');
    eq(document.querySelector('.fp-root .fp-seek').getAttribute('aria-label'), '播放进度', 'range input keeps its semantics');

    // 2. Played progress is independent from buffered; seeking past data never fills the hole.
    video.currentTime = 40;
    video.dispatchEvent(new Event('timeupdate'));
    await wait(() => Math.abs(played() - 40 / 120 * 100) < .02, 'played progress follows currentTime');
    video.currentTime = 72;
    video.dispatchEvent(new Event('seeking'));
    video.dispatchEvent(new Event('timeupdate'));
    await wait(() => Math.abs(played() - 60) < .02, 'played progress jumps to seek target');
    eq(pairs(), [[0, 10], [25, 40]], 'seek alone invents no loaded range');
    buffer(video, [[0, 10], [70, 85]]);
    await wait(() => spansOf()[1]?.start === 70, 'post-seek ranges follow video.buffered');
    spans = spansOf();
    eq(pairs(), [[0, 10], [70, 85]], 'new segment starts at real data, not at the seek barrier');
    near(spans[1].left, 70 / 120 * 100, 'post-seek segment left');
    near(spans[1].width, 15 / 120 * 100, 'post-seek segment width');
    assert(spans[0].left + spans[0].width < spans[1].left - 1, 'unloaded hole 10-70 stays visible');

    // 3. Arrows navigate in floating mode; fullscreen ArrowRight seeks five seconds.
    document.querySelector('.fp-head button[aria-label="全屏"]').click();
    await wait(() => document.querySelector('.fp-root[data-mode="full"]'), 'fullscreen before keyboard seek');
    window.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', cancelable: true}));
    await wait(() => video.currentTime === 77, 'keyboard seek');
    await wait(() => Math.abs(played() - 77 / 120 * 100) < .02, 'played progress follows keyboard seek');
    eq(pairs(), [[0, 10], [70, 85]], 'keyboard seek keeps real spans');
    const input = document.querySelector('.fp-root .fp-seek');
    input.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}));
    setValue(input, '96');
    await wait(() => Math.abs(played() - 80) < .02, 'drag previews played position');
    eq(pairs(), [[0, 10], [70, 85]], 'drag keeps real spans');
    input.dispatchEvent(new PointerEvent('pointercancel', {bubbles: true}));
    await wait(() => Math.abs(played() - 77 / 120 * 100) < .02, 'cancel restores played position');
    eq(video.currentTime, 77, 'cancel keeps seek position');
    input.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}));
    setValue(input, '96');
    input.dispatchEvent(new PointerEvent('pointerup', {bubbles: true}));
    await wait(() => video.currentTime === 96, 'drag commits seek');
    await wait(() => Math.abs(played() - 80) < .02, 'played progress after drag commit');

    // 4. Switching to the next item clears all loaded segments and starts from zero.
    document.querySelector('.fp-controls button[aria-label="下一项"]').click();
    await wait(() => spansOf().length === 0, 'switch clears loaded spans');
    eq(played(), 0, 'switch resets played progress');
    await wait(() => closed.includes(9001), 'switch releases the previous stream');
    const second = tune(await wait(() => document.querySelector('.fp-root video[data-url="fixture-media://9002"]'), 'second stream'), 60);
    eq(video.isConnected, false, 'previous decoder detached');
    Object.defineProperty(second, 'buffered', {configurable: true, value: ranges([0, 15])});
    second.dispatchEvent(new Event('loadedmetadata'));
    await wait(() => spansOf().length === 1, 'second item buffer');
    eq(pairs(), [[0, 15]], 'new item shows only its own ranges');
    near(spansOf()[0].width, 25, 'second item segment geometry');
    eq(played(), 0, 'second item starts unplayed');

    document.querySelector('.fp-btn-close').click();
    await wait(() => !document.querySelector('.fp-root'), 'player closed');
    return {segments: [2, 2, 1], opened, closed: closed.length};
  } finally { await unmount(); Object.assign(desktop, previous); }
};

window.__card.frameFallback = async () => {
  const previous = {...desktop};
  const calls = [], saved = [], closed = [];
  let finish;
  const canvas = document.createElement('canvas'); canvas.width=320; canvas.height=180;
  const rows = makeRows(1).map(row=>({...row,imageUrl:undefined,size:8000000}));
  Object.assign(desktop,{
    covers:async()=>[{frame:true}], previewCache:async(_,key,value)=>{if(value)saved.push(value);return saved[0]||null;},
    previewFrame:async(_,row,visit,id)=>{
      if(id!==undefined){closed.push(id);return 0;}
      calls.push(row.message_id);return new Promise(resolve=>{finish=resolve});
    },
  });
  try {
    await mount({rows}); await wait(()=>finish,'missing cover opens a bounded frame');
    await unmount(); finish(615); await wait(()=>closed.includes(615),'close stale frame');
    eq(saved,[],'late open cannot overwrite another poster');
    finish=undefined;
    const slots=await mount({rows});await wait(()=>finish,'second open');finish(616);
    const v=await wait(()=>document.querySelector('video[data-url="fixture-media://616"]'),'dedicated frame video');
    Object.defineProperties(v,{videoWidth:{value:320},videoHeight:{value:180}});
    const proto=CanvasRenderingContext2D.prototype, draw=proto.drawImage;
    try { proto.drawImage=function(){draw.call(this,canvas,0,0)};v.dispatchEvent(new Event('loadeddata')); }
    finally {proto.drawImage=draw;}
    await wait(()=>saved.length===1&&closed.includes(616)&&slots[0].querySelector('img')?.naturalWidth===320,'persist clear frame');
    await unmount();const again=await mount({rows});
    await wait(()=>again[0].querySelector('img')?.naturalWidth===320,'cached frame restored');
    eq(calls,[100,100],'cache hit never reopens video');
    return {frames:closed.length,cached:saved.length};
  } finally {await unmount();Object.assign(desktop,previous);}
};
