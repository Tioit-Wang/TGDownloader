import {StrictMode, createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import MediaHost from '../src/MediaHost';
import IdleLimit from '../src/IdleLimit';
import {useMedia} from '../src/mediaContext';
import {desktop} from '../src/desktop';
import {startSignal, bufferedAhead, bufferedSpans} from '../src/playbackSignal';

const trace = [], samples = [], calls = [], saves = [];
const $ = selector => document.querySelector(selector);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function check(name, actual, expected = true) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error(`${name}: ${JSON.stringify(actual)}`);
  trace.push({name, actual: structuredClone(actual)});
}
async function wait(fn, label) {
  for (let i = 0; i < 200; i++) { if (fn()) return; await sleep(20); }
  throw Error(`timeout ${label}`);
}
const last = () => samples.at(-1);
let failSave = true, policy = {mode:'auto', kib:512};
window.__TAURI_INTERNALS__ = {async invoke(cmd, args) {
  if (cmd === 'report_playback') { samples.push(args.sample); return; }
  if (cmd === 'idle_limit') return policy;
  if (cmd === 'set_idle_limit') {
    if (failSave) {failSave = false; throw Error('injected');}
    saves.push(args.limit); return policy = args.limit;
  }
  calls.push(cmd); throw Error('unexpected command');
}};
const rows = [1,2].map(i => ({peer:'-1', message_id:i, media_id:`document:${i}`, path:`${i}.webm`, duration:45, size:120}));
let media;
function Access() { media = useMedia(); return h('button', {id:'hover'}, 'preview'); }
const tree = createRoot($('#root'));
const press = (key, ctrlKey=false) => window.dispatchEvent(new KeyboardEvent('keydown',{key,ctrlKey,cancelable:true}));
const fire = (video, type) => video.dispatchEvent(new Event(type));
const ranges = {length:2,start:i=>[0,30][i],end:i=>[14,40][i]};
function fakeFrame(el) {
  Object.defineProperties(el, {
    currentTime:{value:4,writable:true}, buffered:{value:ranges}, readyState:{value:4},
    paused:{value:false,writable:true}, ended:{value:false,writable:true}, duration:{value:45},
  });
  fire(el,'loadedmetadata'); fire(el,'play'); fire(el,'playing');
}
window.exercisePlayback = async () => {
  try {
    const web = startSignal(); web.playing(); web.end();
    check('A1 Web IPC', samples.length, 0);
    window.isTauri = true;
    // This suite drives HTMLMediaElement events; native frames use unified-e2e.
    desktop.embeddedVideo = () => false;
    check('A2 spans + gap + boundary', [4,14,20,30,42].map(currentTime=>bufferedAhead({buffered:ranges,currentTime})), [10,0,0,10,0]);
    check('A2 merged + clamped spans', bufferedSpans({buffered:{length:3,start:i=>[0,10,60][i],end:i=>[10,25,130][i]}},120), [{start:0,end:25},{start:60,end:120}]);
    check('A2 empty spans for broken ranges', bufferedSpans({buffered:{length:1,start:()=>NaN,end:()=>NaN}},120), []);
    const opens = [], released = [];
    desktop.stream = async (_proxy,_row,close) => {
      if (close) { released.push(close); return 0; }
      const active = new Map();
      for (const s of samples) {
        if (s.phase === 'ended') active.delete(s.session); else active.set(s.session,s.phase);
      }
      opens.push([...active.values()].join(',')); return 9000+opens.length;
    };
    // Real browser media clock with a generated twelve-second mono PCM silence clip.
    const wav = new DataView(new ArrayBuffer(44+12*8000));
    function text(offset, value) { [...value].forEach((ch,i)=>wav.setUint8(offset+i,ch.charCodeAt(0))); }
    text(0,'RIFF'); text(8,'WAVEfmt '); text(36,'data');
    for (const [k,v] of [[4,wav.byteLength-8],[16,16],[24,8000],[28,8000],[40,wav.byteLength-44]]) wav.setUint32(k,v,true);
    for (const [k,v] of [[20,1],[22,1],[32,1],[34,8]]) wav.setUint16(k,v,true);
    new Uint8Array(wav.buffer,44).fill(128);
    const url = URL.createObjectURL(new Blob([wav],{type:'audio/wav'}));
    desktop.videoUrl = () => url;
    tree.render(h(StrictMode,null,h(MediaHost,{scope:'sandbox',view:'groups',proxy:'',jobs:[],download:()=>calls.push('download')},h(Access))));
    await wait(()=>$('#hover'),'StrictMode mount');
    const clickAt = performance.now();
    media.open(rows[1],rows);
    await wait(()=>last()?.phase==='playing' && $('.fp-video')?.currentTime>0,'real playing');
    const movie = $('.fp-video');
    check('A1 real PCM buffer >= 8s',last().buffered>=8);
    check('A4 real sample default reserve',last().reserve,8);
    trace.push({syntheticPcmClickToObservedPlaybackMs:Math.round(performance.now()-clickAt),buffered:last().buffered});
    const playingSession=last().session,src=movie.getAttribute('src');
    press(' '); await wait(()=>movie.paused && last()?.phase==='ended','real pause');
    const frozen=movie.currentTime;await sleep(120);
    check('A2 pause keeps decoder and freezes position',[movie.getAttribute('src')===src,!!src,movie.currentTime===frozen,movie.readyState>=2,released.length],[true,true,true,true,0]);
    press(' '); await wait(()=>!movie.paused && last()?.phase==='playing'&&movie.currentTime>frozen,'real resume');
    check('A2 resume renews signal without reopening',[last().session!==playingSession,opens.length],[true,1]);
    movie.currentTime=11.85;
    await wait(()=>movie.ended || !movie.hasAttribute('src'),'real ended');
    await wait(()=>last()?.phase==='ended','real seal');
    check('A2 natural end + StrictMode', [opens,released.length],[['connecting'],1]);
    tree.render(null); await wait(()=>!$('#hover'),'unmount');
    URL.revokeObjectURL(url);
    opens.length = released.length = 0;
    // Synthetic decoder: no requests or playback clocks, only DOM media events.
    Object.defineProperty(HTMLMediaElement.prototype,'src',{set(value){this.setAttribute('data-url',value);this.getAttribute = name => name === 'src' ? value : Element.prototype.getAttribute.call(this,name);this.hasAttribute = name => name === 'src' || Element.prototype.hasAttribute.call(this,name);}});
    HTMLMediaElement.prototype.load = function() {};
    HTMLMediaElement.prototype.play = async function() {};
    HTMLMediaElement.prototype.pause = function() {};
    desktop.videoUrl = () => 'synthetic';
    localStorage.setItem('tg-media-quality-v1', JSON.stringify({delay:100}));
    tree.render(h(MediaHost,{scope:'sandbox',view:'groups',proxy:'',jobs:[],download:()=>calls.push('download')},h(Access)));
    await wait(() => $('#hover'), 'mount');
    const hover = $('#hover'); hover.matches = selector => selector === ':hover';
    media.hover(rows[0],hover);
    await wait(() => hover.querySelector('video'), 'hover');
    const preview = hover.querySelector('video');
    check('A1 hover before stream', opens, ['connecting']);
    fakeFrame(preview);
    check('A1 hover playing', last().buffered, 10);
    check('A4 hover default reserve', last().reserve, 8);
    const before = samples.length;
    media.open(rows[0],rows);
    check('A1 synchronous click then hover end', samples.slice(before).map(s=>s.phase), ['connecting','ended']);
    await wait(() => $('.fp-video[data-url]'), 'open');
    const first = $('.fp-video');
    const started = performance.now();
    await sleep(120);
    check('A1 delayed frame no playing', samples.slice(before).some(s=>s.phase==='playing'),false);
    fakeFrame(first);
    check('A2 first frame',last().buffered,10);
    check('A4 first frame default reserve',last().reserve,8);
    trace.push({syntheticFrameDelayMs:Math.round(performance.now()-started)});
    const id = last().session;
    await wait(() => samples.filter(s=>s.session===id && s.phase==='playing').length>=4,'heartbeat');
    check('A2 heartbeat elapsed >= 3s', performance.now()-started >= 3000);
    first.currentTime = 20; fire(first,'seeking');
    check('A2 seek immediate', [last().phase,last().buffered],['waiting',0]);
    fire(first,'playing'); check('A2 gap',last().buffered,0);
    fire(first,'waiting'); check('A2 waiting', last().phase,'waiting');
    press('ArrowRight',true);
    await wait(() => $('.fp-video[data-url]') && $('.fp-video')!==first, 'source change');
    const second = $('.fp-video'), count = samples.length;
    first.ended=true; for (const name of ['playing','ended','error','waiting']) fire(first,name);
    check('A2 retired element ignored', [samples.length===count,$('.fp-video')===second],[true,true]);
    fakeFrame(second);
    check('A2 unique replacement',last().session!==id);
    press(' '); await wait(()=>last().phase==='ended','pause');
    const stopped = samples.length;
    await sleep(1050); check('A2 pause stops heartbeats',samples.length,stopped);
    const sealedSession=last().session;
    press(' '); await wait(()=>last().phase==='connecting'&&last().session!==sealedSession,'resume');
    check('A2 all protective opens, retained resume', opens, Array(3).fill('connecting'));
    fire(second,'playing');await wait(()=>last().phase==='playing','resumed heartbeat');
    fire(second,'error'); await wait(()=>last().phase==='ended','error end');
    tree.render(h(IdleLimit));
    await wait(() => $('.idle-limit select'), 'policy read');
    const select = $('.idle-limit select'), save = $('.idle-limit button');
    check('A3 default', select.value,'auto');
    for (const mode of ['custom','off','unlimited','auto']) {
      select.value=mode; select.dispatchEvent(new Event('change',{bubbles:true})); await sleep(30);
      if(mode==='custom') {
        const input = $('.idle-limit input');
        for(const value of ['0','102401','1.5','102400','1']) {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);
          input.dispatchEvent(new Event('input',{bubbles:true})); await sleep(20);
          check(`A3 validation ${value}`,save.disabled,!['102400','1'].includes(value));
        }
        save.click(); await wait(()=>$('.idle-limit [role=alert]'),'failure');
        check('A3 failed save preserved', [policy.mode,input.value],['auto','1']);
      }
      save.click(); await wait(()=>policy.mode===mode && $('.idle-limit [role=status]'),'save');
    }
    check('A3 four saves',saves.map(x=>[x.mode,x.kib]),['custom','off','unlimited','auto'].map(mode=>[mode,1]));
    check('A1–3 unrelated commands', calls, []);
    check('A1–2 released streams',released.length,opens.length);
    const bridge = startSignal();
    bridge.playing(first);
    bridge.playing(12.5);
    check('A2 detached fresh buffer', [last().phase,last().buffered], ['playing',12.5]);
    const handedOff = samples.length;
    await sleep(1100);
    check('A2 detached silence never replays a stale heartbeat', samples.length, handedOff);
    check('A4 default reserve', last().reserve, 8);
    bridge.reserve(60);
    check('A4 high reserve keeps buffered', [last().phase,last().buffered,last().reserve], ['playing',12.5,60]);
    bridge.reserve(10000);
    check('A4 reserve clamped to 512', [last().reserve,last().buffered], [512,12.5]);
    bridge.reserve(-5);
    check('A4 reserve clamped to 0', [last().reserve,last().buffered], [0,12.5]);
    bridge.reserve(NaN);
    check('A4 reserve restores default 8', [last().reserve,last().buffered], [8,12.5]);
    for (const bad of [-1, NaN, Infinity]) bridge.playing(bad);
    check('A2 invalid native sample protects', samples.slice(-3).map(s=>s.buffered), [0,0,0]);
    bridge.waiting();
    check('A2 detached waiting', [last().phase,last().buffered], ['waiting',0]);
    bridge.end(); bridge.playing(24);
    check('A2 detached late heartbeat rejected',last().phase,'ended');
    const sealed = samples.length;
    bridge.reserve(128);
    check('A4 ended ignores expired reserve', [samples.length,last().phase,last().reserve], [sealed,'ended',8]);
    const sessions = [...new Set(samples.map(s=>s.session))];
    check('A2 fully ordered and sealed', sessions.every(id=>{
      const list=samples.filter(s=>s.session===id);
      return id.length>0 && id.length<=128 && list[0].phase==='connecting' && list.at(-1).phase==='ended' &&
        list.filter(s=>s.phase==='ended').length===1 && list.every((s,i)=>s.seq===i+1);
    }));
    return {trace};
  } catch (e) { return {trace,failure:e.message}; }
  finally {tree.unmount();}
};
