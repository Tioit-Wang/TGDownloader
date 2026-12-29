'use strict';
const token = location.hash.slice(1);
if (!/^[a-f0-9]{32}$/.test(token)) throw Error('Invalid player session');
const channel = new BroadcastChannel('tg-player-' + token);
const $ = selector => document.querySelector(selector);
let video = $('video'), gen = -1, dragging = false;
const post = (type, value) => channel.postMessage({type, value, gen, time:video.currentTime,
  duration:video.duration, rate:video.playbackRate, at:performance.now()});
function reset() {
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
  if ('seek' in s && video.readyState) video.currentTime = s.seek;
  if (!s.src) return;
  reset();
  gen = s.gen;
  const el = video;
  for (const name of ['playing','seeking','waiting','ended','error','pause','timeupdate']) {
    el.addEventListener(name, () => {
      if (el !== video) return;
      if (name === 'timeupdate' && (el.paused || el.seeking || el.readyState < 2)) return;
      post(name);
    });
  }
  el.onloadedmetadata = () => {
    if (el !== video) return;
    if (s.start > 0) el.currentTime = s.start;
    el.play().catch(() => { if (video === el) post('error'); });
  };
  el.src = s.src;
  prefs(s);
};
for (const b of document.querySelectorAll('button')) b.onclick = () => post(b.dataset.action);
for (const id of ['seek','rate','volume']) $('#' + id).onchange = e => { dragging = false; post(id, Number(e.target.value)); };
$('#seek').oninput = () => { dragging = true; };
$('#seek').onblur = () => { dragging = false; };
$('main').onclick = () => post('toggle');
window.onkeydown = e => {
  if (e.target.closest('button,input,select')) return;
  if (e.key === ' ') post('toggle');
  if (e.key === 'Escape') post('dock');
};
post('ready');
