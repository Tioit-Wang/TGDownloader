'use strict';
const token = location.hash.slice(1);
if (!/^[a-f0-9]{32}$/.test(token)) throw Error('Invalid player session');
const channel = new BroadcastChannel('tg-player-' + token);
const $ = selector => document.querySelector(selector);
let video = $('video'), gen = -1, dragging = false;
let heartbeat, pendingSeek, seekId = 0;
let surface, nativeFrame;
let pausedByUser = false;
let renderChrome;
window.connectPlayer = render => {
  renderChrome = render;
  post('ready');
  return post;
};
window.addEventListener('pagehide', () => surface?.dispose());
function bufferedAhead() {
  if (nativeFrame) return dragging || nativeFrame.waiting ? 0 : Math.max(0,nativeFrame.bufferedUntil-nativeFrame.position);
  if (dragging || video.paused || video.seeking || video.readyState < 3) return 0;
  try {
    const at = video.currentTime, ranges = video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      const end = ranges.end(i);
      if (ranges.start(i) <= at && at < end && Number.isFinite(end - at)) return end - at;
    }
  } catch { /* Source detached during sampling. */ }
  return 0;
}
const post = (type, value, revision) => channel.postMessage({type, value, revision, gen, seekId, time:nativeFrame?.position ?? video.currentTime,
  adaptive:nativeFrame?.adaptive,
  buffered:type === 'playing' || type === 'buffer' ? bufferedAhead() : 0,
  duration:nativeFrame?.duration ?? video.duration, rate:video.playbackRate, at:performance.now()});
function paintSeek() {
  const seek = $('#seek');
  const duration = nativeFrame?.duration ?? video.duration;
  if (!Number.isFinite(duration) || duration <= 0) {
    seek.style.removeProperty('--track');
    return;
  }
  const pct = t => Math.min(100, Math.max(0, t / duration * 100)) + '%';
  const played = pct(dragging ? seek.valueAsNumber : (nativeFrame?.position ?? video.currentTime));
  const layers = [`linear-gradient(to right,#64dfcc ${played},transparent ${played})`];
  if (nativeFrame && nativeFrame.bufferedUntil > nativeFrame.position) {
    layers.push(`linear-gradient(to right,transparent ${played},#82939f ${played} ${pct(nativeFrame.bufferedUntil)},transparent 0)`);
  }
  const ranges = video.buffered;
  for (let i = 0; i < ranges.length; i++) {
    const a = pct(ranges.start(i)), b = pct(ranges.end(i));
    layers.push(`linear-gradient(to right,transparent ${a},#82939f ${a} ${b},transparent ${b})`);
  }
  seek.style.setProperty('--track', [...layers, 'rgba(255,255,255,.18)'].join(','));
}
function reset() {
  surface?.dispose();
  surface = nativeFrame = undefined;
  $('#seek').style.removeProperty('--track');
  clearInterval(heartbeat);
  pendingSeek = undefined;
  dragging = false;
  video.pause();
  video.removeAttribute('src');
  video.load();
  const next = video.cloneNode(false);
  video.replaceWith(next);
  video = next;
  $('img').removeAttribute('src');
}
function playVideo(el) {
  el.play().catch(error => {
    if (video === el && !pausedByUser && error.name !== 'AbortError') post('error');
  });
}
function prefs(s) {
  if (surface) {
    if (s.volume !== video.volume) surface.control('volume',s.volume);
    if (s.muted !== video.muted) surface.control('mute',Number(s.muted));
    if (s.speed !== video.playbackRate) surface.control('speed',s.speed);
  }
  video.volume = s.volume;
  video.muted = s.muted;
  video.playbackRate = s.speed;
}
channel.onmessage = ({data:s}) => {
  if (s.stop) { reset(); document.body.replaceChildren(); channel.close(); return; }
  if ('pause' in s) {
    if (s.gen !== gen) return;
    pausedByUser = s.pause;
    if (surface) surface.control('pause', Number(pausedByUser));
    else if (pausedByUser) video.pause();
    else if (video.readyState) playVideo(video);
    return;
  }
  if ('measure' in s) { if (s.gen === gen) surface?.measure(s.measure); return; }
  if (s.skipBuffer) { if (s.gen === gen && nativeFrame?.adaptive?.enhanced) surface?.control('skipBuffer',1); return; }
  if ('pinned' in s || 'playlist' in s || 'title' in s) renderChrome(s);
  if (s.reset) { reset(); gen = -1; }
  if ('title' in s) {
    const stage = $('main');
    stage.dataset.sideways = String(!!(s.turn % 2));
    stage.style.setProperty('--orientation', `scaleX(${s.mirror ? -1 : 1}) rotate(${(s.turn || 0) * 90}deg)`);
    $('output').textContent = s.note;
    $('#seek').max = s.duration;
    $('#seek').disabled = !s.duration;
    if (!dragging) $('#seek').value = s.time;
    prefs(s);
  }
  if ('image' in s) {
    if (s.image) {
      $('output').textContent = '';
      video.hidden = true;
      $('img').hidden = false;
      if ($('img').getAttribute('src') !== s.image) $('img').src = s.image;
    } else {
      $('img').hidden = true;
      $('img').removeAttribute('src');
      video.hidden = false;
    }
  }
  if ('seek' in s) {
    seekId = s.seekId;
    clearInterval(heartbeat);
    if (surface) { surface.control('seek',s.seek); post('seeking'); return; }
    if (video.readyState) video.currentTime = s.seek;
    else pendingSeek = s.seek;
  }
  if (!s.src) return;
  reset();
  gen = s.gen;
  pausedByUser = !!s.paused;
  seekId = 0;
  const el = video;
  // TimeRanges can change well before the throttled progress event.
  let previous = '';
  function syncRanges() {
    if (el !== video) return;
    if (el.networkState === HTMLMediaElement.NETWORK_LOADING && el.duration > 0) {
      const ranges = el.buffered;
      let signature = String(el.duration);
      for (let i = 0; i < ranges.length; i++) signature += `:${ranges.start(i)}:${ranges.end(i)}`;
      if (signature !== previous) {
        previous = signature;
        paintSeek();
      }
    }
    requestAnimationFrame(syncRanges);
  }
  requestAnimationFrame(syncRanges);
  for (const name of ['progress','loadeddata','durationchange','playing','timeupdate','seeking','seeked']) {
    el.addEventListener(name, () => { if (el === video) paintSeek(); });
  }
  for (const name of ['playing','seeking','waiting','ended','error','pause','timeupdate']) {
    el.addEventListener(name, () => {
      if (el !== video) return;
      if (name === 'pause' && (pausedByUser || !el.paused)) { clearInterval(heartbeat); return; }
      if (name !== 'timeupdate') clearInterval(heartbeat);
      if (name === 'playing') {
        if (el.paused || el.seeking) return;
        heartbeat = setInterval(() => {
          if (el === video && !dragging && !el.paused && !el.seeking) post('buffer');
        }, 1000);
        if (dragging) return;
      }
      if (name === 'timeupdate' && (el.paused || el.seeking || el.readyState < 2)) return;
      post(name);
    });
  }
  el.onloadedmetadata = () => {
    if (el !== video) return;
    const start = pendingSeek ?? s.start;
    if (start > 0) el.currentTime = start;
    post('frameReady');
    if (!pausedByUser) playVideo(el);
  };
  prefs(s);
  const fallback = () => {
    if (video !== el) return;
    pendingSeek ??= nativeFrame?.position;
    surface = nativeFrame = undefined;
    el.src = s.src;
  };
  if (!s.id || !window.tgdMpv || !window.__TAURI_INTERNALS__) return fallback();
  let last = 0;
  try {
    surface = window.tgdMpv.open($('canvas'), {
      id:s.id,start:s.start,volume:s.volume,muted:s.muted,speed:s.speed,paused:pausedByUser,
      remote:s.remote,bytes:s.bytes,bitrate:s.bitrate,level:s.level,throughput:s.throughput,
    }, state => {
      if (el !== video) return;
      const resumed = !nativeFrame || nativeFrame.waiting || nativeFrame.paused;
      nativeFrame = state;
      paintSeek();
      if (state.ended) { post('ended'); surface?.dispose(); return; }
      if (state.first) post('frameReady');
      if (state.paused || pausedByUser) return;
      if (state.waiting) {
        if (!resumed || state.first) post('waiting');
        else if (state.adaptive) post('recovery');
        return;
      }
      if (dragging) return;
      if (resumed || performance.now()-last > 900) {
        post(resumed ? 'playing' : 'buffer');
        last = performance.now();
      }
      post('timeupdate');
    }, fallback);
  } catch { fallback(); }
};
$('#seek').onchange = e => { dragging = false; post('seek', Number(e.target.value)); };
$('#seek').oninput = () => {
  if (!dragging) post('seeking');
  dragging = true;
  paintSeek();
};
$('#seek').onblur = () => { dragging = false; paintSeek(); };
$('main').onclick = e => {
  if (!e.target.closest('button') && ['video','audio'].includes(document.body.dataset.kind)) post('toggle');
};
