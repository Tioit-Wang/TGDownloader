import {pathToFileURL} from 'node:url';
import {execFileSync} from 'node:child_process';

if (pathToFileURL(process.argv[1]).href === import.meta.url) {
  execFileSync(process.execPath, ['scripts/check-video.mjs','--native-buffer'], {stdio:'inherit'});
}

// Real player document and channel; simulate only window creation and discontinuous ranges.
export default async function nativeBuffer() {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const check = (ok, label) => { if (!ok) throw Error(label); };
  const events = [];
  async function take(type, from = 0) {
    const until = performance.now() + 4000;
    while (performance.now() < until) {
      const event = events.slice(from).find(e => e.type === type);
      if (event) return event;
      await sleep(15);
    }
    throw Error('missing '+type+': '+events.slice(from).map(e=>e.type));
  }
  const frame = document.createElement('iframe');
  let inject;
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    invoke: async (cmd, args) => {
      if (cmd === 'plugin:event|listen') return 1;
      if (cmd === 'plugin:event|emit_to' && args.payload[0] === 'open') {
        const id = args.payload[1];
        inject = new BroadcastChannel('tg-player-'+id);
        frame.src = '/player.html#'+id;
        document.body.append(frame);
      }
    },
  };
  const {nativePlayer} = await import('/src/nativePlayer.ts');
  const bridge = nativePlayer(e => {
    events.push(e);
    if (e.type === 'seek') bridge.send({seek:e.value});
  });
  // 16 seconds of silent mono PCM.
  const bytes = new Uint8Array(44+16000*16), view = new DataView(bytes.buffer);
  const text = (at,s) => bytes.set(new TextEncoder().encode(s),at);
  text(0,'RIFF'); text(8,'WAVEfmt '); text(36,'data');
  for (const [i,n] of [[4,bytes.length-8],[16,16],[24,8000],[28,16000],[40,bytes.length-44]]) view.setUint32(i,n,true);
  for (const [i,n] of [[20,1],[22,1],[32,2],[34,16]]) view.setUint16(i,n,true);
  const src = URL.createObjectURL(new Blob([bytes],{type:'audio/wav'}));
  const load = gen => bridge.send({src,gen,start:0,volume:1,muted:true,speed:1});
  try {
    await take('ready');
    const begin = performance.now();
    load(1);
    const first = await take('playing'), firstMs = Math.round(performance.now()-begin);
    const pulse = await take('buffer');
    check(first.buffered>14 && pulse.buffered>12 && pulse.buffered<first.buffered,'fresh PCM samples');
    const old = frame.contentDocument.querySelector('video');
    const seek = frame.contentDocument.querySelector('#seek');
    let mark = events.length;
    seek.value = '6'; seek.dispatchEvent(new Event('input'));
    await take('seeking',mark);
    await sleep(1100);
    const fresh = e => e.type === 'playing' || e.type === 'buffer';
    check(!events.slice(mark).some(fresh),'heartbeat while dragging');
    seek.dispatchEvent(new Event('change'));
    await take('seek',mark);
    inject.postMessage({type:'buffer',gen:1,seekId:0,buffered:999});
    const resumed = await take('playing',mark);
    check(resumed.time>=6 && resumed.buffered<=10 && resumed.buffered>9,'seek recovery');
    mark = events.length;
    old.dispatchEvent(new Event('waiting'));
    await take('waiting',mark);
    await sleep(1100);
    check(!events.slice(mark).some(fresh),'heartbeat while waiting');
    load(2);
    inject.postMessage({type:'playing',gen:1,seekId:1,buffered:999});
    check((await take('playing',mark)).gen===2,'old generation');
    old.dispatchEvent(new Event('playing'));
    const el = frame.contentDocument.querySelector('video');
    let at = 2;
    Object.defineProperties(el,{
      currentTime:{get:()=>at},
      buffered:{get:()=>({length:2,start:i=>[0,10][i],end:i=>[5,30][i]})},
    });
    const segments = [];
    for (at of [2,5,8,10]) {
      mark = events.length;
      el.dispatchEvent(new Event('playing'));
      segments.push((await take('playing',mark)).buffered);
    }
    check(segments.join()==='3,0,0,20','discontinuous ranges '+segments);
    const track = seek.style.getPropertyValue('--track');
    check((track.match(/linear-gradient/g)||[]).length===3 && track.includes('31.25%') && track.includes('62.5%') && CSS.supports('background',track),'detached segmented track');
    mark = events.length;
    bridge.send({reset:true});
    inject.postMessage({type:'buffer',gen:2,seekId:0,buffered:999});
    await sleep(1100);
    check(!seek.style.getPropertyValue('--track'),'reset clears detached track');
    check(!events.slice(mark).some(fresh) && !events.some(e=>e.buffered===999),'stale/reset signal');
    return {firstMs,pcm:[first,pulse,resumed].map(e=>+e.buffered.toFixed(2)),segments,dragProtected:true,waitingProtected:true,staleRejected:true};
  } finally {
    bridge.dispose(); inject?.close(); frame.remove(); URL.revokeObjectURL(src);
  }
}
