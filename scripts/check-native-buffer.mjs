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
    bridge.send({gen:1,pause:true});
    await sleep(250);
    check(old.paused && old.src===src,'detached pause must keep source');
    const frozen=old.currentTime;
    await sleep(250);
    check(old.currentTime===frozen,'detached clock moved');
    bridge.send({gen:1,pause:false});
    await take('playing',events.length);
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
    // Keep the real child document, policy, channel and frame decoder; stub only mpv IPC.
    const child=frame.contentWindow, commands=[];
    let starving=false;
    child.__TAURI_INTERNALS__={invoke:async(cmd,args)=>{
      if(cmd==='mpv_control')commands.push(args);
      if(cmd!=='mpv_frame')return;
      const paused=commands.findLast(c=>c.action==='pause')?.value===1;
      const bytes=new ArrayBuffer(paused?48:52), view=new DataView(bytes);
      if(!paused){view.setUint32(0,1,true);view.setUint32(4,1,true);view.setUint32(48,0xff3366cc,true)}
      view.setFloat64(8,2,true);view.setFloat64(16,60,true);view.setFloat64(24,paused?12:3,true);
      view.setUint32(32,paused?3:starving?21:1,true);return bytes;
    }};
    bridge.send({src,gen:3,id:2**52,start:0,volume:1,muted:true,speed:1,remote:true,bitrate:400000,level:1});
    const playing=await take('playing',mark);
    check(playing.adaptive?.level===1,'detached inherited buffer');
    const screen=frame.contentDocument.querySelector('canvas[data-active=true]');
    bridge.send({gen:3,pause:true});
    await sleep(450);
    check(screen.dataset.paused==='true' && screen.getContext('2d').getImageData(0,0,1,1).data.join()==='204,102,51,255','detached paused frame');
    check(seek.style.getPropertyValue('--track').includes('20%'),'detached paused cache');
    mark=events.length;
    bridge.send({gen:3,pause:false});
    await take('playing',mark);
    bridge.send({gen:3,measure:150000});starving=true;
    const recovery=await take('recovery',mark);
    check(recovery.adaptive?.target===8 && recovery.adaptive.enhanced,'detached weak network recovery');
    bridge.send({gen:3,skipBuffer:true});
    mark=events.length;await take('recovery',mark);await sleep(250);
    check(commands.some(c=>c.action==='skipBuffer') && events.slice(mark).some(e=>e.adaptive?.enhanced===false),'detached bypass');
    check(commands.some(c=>c.action==='buffer'&&c.value===2),'detached prefetch upgrade');
    return {firstMs,pcm:[first,pulse,resumed].map(e=>+e.buffered.toFixed(2)),segments,dragProtected:true,waitingProtected:true,staleRejected:true};
  } finally {
    bridge.dispose(); inject?.close(); frame.remove(); URL.revokeObjectURL(src);
  }
}
