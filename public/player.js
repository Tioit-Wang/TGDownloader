'use strict';
const token = location.hash.slice(1);
if (!/^[a-f0-9]{32}$/.test(token)) throw Error('Invalid player session');
const channel = new BroadcastChannel('tg-player-' + token);
const $ = selector => document.querySelector(selector);
let video = $('video'), gen = -1, dragging = false;
let heartbeat, pendingSeek, seekId = 0;
function bufferedAhead() {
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
const post = (type, value) => channel.postMessage({type, value, gen, seekId, time:video.currentTime,
  buffered:type === 'playing' || type === 'buffer' ? bufferedAhead() : 0,
  duration:video.duration, rate:video.playbackRate, at:performance.now()});
function paintSeek() {
  const seek = $('#seek');
  const duration = video.duration;
  if (!Number.isFinite(duration) || duration <= 0) {
    seek.style.removeProperty('--track');
    return;
  }
  const pct = t => Math.min(100, Math.max(0, t / duration * 100)) + '%';
  const played = pct(dragging ? seek.valueAsNumber : video.currentTime);
  const layers = [`linear-gradient(to right,#64dfcc ${played},transparent ${played})`];
  const ranges = video.buffered;
  for (let i = 0; i < ranges.length; i++) {
    const a = pct(ranges.start(i)), b = pct(ranges.end(i));
    layers.push(`linear-gradient(to right,transparent ${a},#82939f ${a} ${b},transparent ${b})`);
  }
  seek.style.setProperty('--track', [...layers, 'rgba(255,255,255,.18)'].join(','));
}
function reset() {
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
function prefs(s) {
  video.volume = s.volume;
  video.muted = s.muted;
  video.playbackRate = s.speed;
  $('#volume').value = s.volume;
  $('#rate').value = s.speed;
  $('[data-action=mute]').ariaPressed = String(s.muted);
}
channel.onmessage = ({data:s}) => {
  if (s.stop) { reset(); document.body.replaceChildren(); channel.close(); return; }
  if ('pinned' in s) $('[data-action=pin]').ariaPressed = String(s.pinned);
  if (s.reset) { reset(); gen = -1; }
  if ('title' in s) {
    $('strong').textContent = s.title;
    $('[data-action=toggle]').textContent = s.paused ? '播放' : '暂停';
    $('output').textContent = s.note;
    $('#seek').max = s.duration;
    $('#seek').disabled = !s.duration;
    if (!dragging) $('#seek').value = s.time;
    prefs(s);
    if (s.image) {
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
    if (video.readyState) video.currentTime = s.seek;
    else pendingSeek = s.seek;
  }
  if (!s.src) return;
  reset();
  gen = s.gen;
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
    el.play().catch(() => { if (video === el) post('error'); });
  };
  el.src = s.src;
  prefs(s);
};
for (const b of document.querySelectorAll('button')) b.onclick = () => post(b.dataset.action);
for (const id of ['seek','rate','volume']) $('#' + id).onchange = e => { dragging = false; post(id, Number(e.target.value)); };
$('#seek').oninput = () => {
  if (!dragging) post('seeking');
  dragging = true;
  paintSeek();
};
$('#seek').onblur = () => { dragging = false; paintSeek(); };
$('main').onclick = () => post('toggle');
window.onkeydown = e => {
  if (e.target.closest('button,input,select')) return;
  if (e.key === ' ') post('toggle');
  if (e.key === 'Escape') post('dock');
};
post('ready');
