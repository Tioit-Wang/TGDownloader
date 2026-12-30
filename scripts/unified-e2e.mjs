// Windows, Node 22+: node scripts/unified-e2e.mjs --exe test.exe [--fallback] [--video synthetic.mp4 | --sample private.mp4]
// --media-only verifies the generated 30s WebM without launching Tauri.
import {spawn,execFile} from 'node:child_process';
import {once} from 'node:events';
import {copyFile,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname,extname,join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {parseArgs,promisify} from 'node:util';
import {synthetic} from './unified-media.mjs';

const run=promisify(execFile),probe=fileURLToPath(new URL('./unified-windows.ps1',import.meta.url));
let stage='arguments',app,profile,ws,interrupted=false;
const report={suite:'unified-desktop',passed:[]};
const check=value=>{if(!value)throw Error()};
const pass=()=>report.passed.push(stage);
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{interrupted=true;ws?.close()});
async function until(test,ms=9000){
  const end=Date.now()+ms;
  while(Date.now()<end){
    check(!interrupted&&app?.exitCode===null&&app.signalCode===null);
    const value=await test();if(value)return value;await sleep(90);
  }
  throw Error();
}
let initialWindows;
async function windows(port=0){
  const {stdout}=await run('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',probe,String(app.pid),String(port)],{windowsHide:true,timeout:15000});
  if(!port){
    const handles=stdout.trim().split(/\s+/).sort().join(',');
    initialWindows??=handles;
    check(handles&&handles===initialWindows);
  }
}
async function start(exe){
  const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');
  const {port}=server.address();await new Promise(ok=>server.close(ok));
  app=spawn(exe,[],{cwd:dirname(exe),stdio:'ignore',env:{...process.env,TGD_PROFILE_DIR:profile,TGD_TEST_EXIT_ON_CLOSE:'1',TGD_UNIFIED_E2E:'1',
    WEBVIEW2_USER_DATA_FOLDER:join(profile,'webview'),WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`}});
  await once(app,'spawn');
  const target=await until(async()=>{
    try{
      const pages=await (await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(1200)})).json();
      return pages.find(p=>p.type==='page'&&/^https?:\/\/tauri\.localhost\/(?:index\.html)?(?:[?#]|$)/.test(p.url));
    }catch{return false}
  },30000);
  stage='isolated WebView2 listener';await windows(port);
  const url=new URL(target.webSocketDebuggerUrl);check(url.protocol==='ws:'&&Number(url.port)===port);url.hostname='127.0.0.1';
  ws=new WebSocket(url);await Promise.race([once(ws,'open'),sleep(7000,null,{ref:false}).then(()=>{throw Error()})]);
  let id=0;const pending=new Map();
  ws.onmessage=event=>{const m=JSON.parse(event.data);pending.get(m.id)?.(m)};
  ws.onclose=()=>{for(const done of pending.values())done()};
  const send=(method,params={})=>new Promise((ok,fail)=>{
    check(ws.readyState===1&&!interrupted);const key=++id;
    const timer=setTimeout(()=>done(),25000);
    function done(m){clearTimeout(timer);pending.delete(key);if(m?.result)ok(m.result);else fail(Error())}
    pending.set(key,done);ws.send(JSON.stringify({id:key,method,params}));
  });
  const evaluate=async expression=>{
    const result=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:true});
    check(!result.exceptionDetails);return result.result.value;
  };
  await send('Page.enable');await send('Page.bringToFront');
  await until(()=>evaluate(`document.readyState==='complete'&&!!window.__TAURI_INTERNALS__`));pass();
  stage='packaged fixture';await evaluate(`location.hash='#unified-e2e';void 0`);await send('Page.reload');
  await until(()=>evaluate(`location.hash==='#unified-e2e'&&typeof window.unifiedSeed==='function'`).catch(()=>false),20000);
  await windows();
  async function detached(){
    const page=await until(async()=>{
      const pages=await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return pages.find(p=>/^http:\/\/tauri\.localhost\/player\.html/.test(p.url));
    });
    const url=new URL(page.webSocketDebuggerUrl);check(Number(url.port)===port);url.hostname='127.0.0.1';
    const socket=new WebSocket(url);await once(socket,'open');
    let seq=0;
    return {close:()=>socket.close(),eval:async expression=>{
      const reply=once(socket,'message',{signal:AbortSignal.timeout(4000)});
      socket.send(JSON.stringify({id:++seq,method:'Runtime.evaluate',params:{expression,returnByValue:true}}));
      const [event]=await reply;return JSON.parse(event.data).result?.result?.value;
    }};
  }
  return {send,evaluate,detached};
}

// Installed before seeding. Count writes without reading back private frames.
function observe(privateMode){
  if(privateMode){
    const style=document.createElement('style');style.textContent='html::after{content:""!important;position:fixed!important;inset:0!important;z-index:2147483647!important;background:black!important;pointer-events:none!important}';
    document.head.append(style);
    if(getComputedStyle(document.documentElement,'::after').position!=='fixed')throw Error();
  }
  const frames=new WeakMap();
  for(const [proto,methods] of [[CanvasRenderingContext2D.prototype,['putImageData','drawImage']],[window.ImageBitmapRenderingContext?.prototype,['transferFromImageBitmap']]]){
    if(!proto)continue;
    for(const method of methods){
      const original=proto[method];proto[method]=function(...args){
        const result=original.apply(this,args);const c=this.canvas;
        if(c?.matches?.('canvas.fp-mpv'))frames.set(c,(frames.get(c)||0)+1);
        return result;
      };
    }
  }
  const q=s=>document.querySelector('.fp-root '+s);
  window.unifiedStatus=()=>{
    const root=document.querySelector('.fp-root');if(!root)return {closed:true};
    const c=q('canvas.fp-mpv[data-active="true"]'),v=q('video.fp-video'),img=q('.fp-image'),seek=q('.fp-seek');
    const visible=el=>!!el?.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})&&el.clientWidth>0;
    return {kind:root.dataset.kind,mode:root.dataset.mode,active:!!c,visible:visible(c||v),
      pos:c?Number(c.dataset.position):v?.currentTime,duration:c?Number(c.dataset.duration):v?.duration,
      paused:c?c.dataset.paused==='true':v?.paused,uiPaused:root.dataset.paused==='true',uiTime:Number(seek?.value),
      frames:c?frames.get(c)||0:v?.getVideoPlaybackQuality().totalVideoFrames,
      htmlPlaying:!!v&&!v.paused&&!v.ended,ready:c?c.width>0:v?.readyState>=2,
      muted:q('.fp-volume button')?.ariaPressed==='true',volume:Number(q('.fp-vol')?.value),
      speed:parseFloat(q('.fp-speed-btn')?.textContent),image:visible(img)&&img.complete&&img.naturalWidth>0,
      index:parseInt(q('.fp-slide-row .fp-time:last-child')?.textContent),zoom:parseInt(q('.fp-zoom-val')?.textContent),
      obsolete:!!q('.fp-btn-native,.fp-native')};
  };
}

async function exercise({send,evaluate,detached},{fallback,sample,video}){
  await evaluate(`(${observe})(${!!sample})`);await evaluate(`window.unifiedSeed('')`);pass();
  const read=async()=>{const s=await evaluate('unifiedStatus()');if(!sample)report.last=s;return s};
  const wait=(test,ms)=>until(async()=>{const s=await read();return test(s)&&s},ms);
  const playing=s=>s.kind==='video'&&s.visible&&s.ready&&!s.paused&&!s.uiPaused&&!s.obsolete&&
    (fallback?!s.active&&s.htmlPlaying:s.active&&!s.htmlPlaying);
  const advance=async()=>{
    const a=await wait(playing,18000);
    return wait(s=>playing(s)&&s.pos>a.pos+.55&&s.frames>a.frames&&Math.abs(s.uiTime-s.pos)<1.2);
  };
  const key=async(key,ctrl=false)=>{
    await evaluate('document.activeElement?.blur()');
    const code=key.length===1?'Key'+key.toUpperCase():key;
    const vk=({ArrowLeft:37,ArrowRight:39})[key]||key.toUpperCase().charCodeAt(0);
    for(const type of ['rawKeyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key,code,windowsVirtualKeyCode:vk,modifiers:ctrl?2:0});
  };
  const point=sel=>evaluate(`(()=>{const r=document.querySelector('.fp-root ${sel}').getBoundingClientRect();return {x:r.x,y:r.y+r.height/2,width:r.width}})()`);
  const mouse=(type,x,y,buttons=0)=>send('Input.dispatchMouseEvent',{type,x,y,buttons,button:type==='mouseMoved'&&!buttons?'none':'left',clickCount:type==='mouseMoved'?0:1});
  async function click(sel,to){
    const center=await point('.fp-window');await mouse('mouseMoved',center.x+center.width*.4,center.y);await sleep(120);
    const {x,y,width}=await point(sel);check(width>0);
    const start=x+width*(to===undefined?.5:.12),end=x+width*(to??.5);
    await mouse('mouseMoved',start,y);await mouse('mousePressed',start,y,1);
    if(to!==undefined){await mouse('mouseMoved',(start+end)/2,y,1);await mouse('mouseMoved',end,y,1)}
    await mouse('mouseReleased',end,y);await sleep(90);
  }
  const button=name=>click(`[aria-label="${name}"]`);
  const image=index=>wait(s=>s.kind==='image'&&s.image&&s.index===index&&!s.active&&!s.htmlPlaying);
  const drag=async ratio=>{
    const {duration}=await read();await click('.fp-seek',ratio);
    await wait(s=>Math.abs(s.pos-duration*ratio)<Math.max(.8,duration*.025)&&Math.abs(s.uiTime-s.pos)<1.2);
  };
  stage='first frames and clock';const first=await advance();check(first.duration>=(sample?5:20));pass();
  stage='single native window';await windows();pass();
  if(sample){
    stage='private seek and frame advancement';
    check(first.muted);
    if(first.duration>370){
      await evaluate(`(()=>{const input=document.querySelector('.fp-seek');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'360');input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}))})()`);
      await wait(s=>playing(s)&&Math.abs(s.pos-360)<2);
    }else await drag(.55);
    const a=await advance(),begin=Date.now();await sleep(5000);const b=await read();
    check(playing(b)&&b.muted&&b.pos-a.pos>4&&b.frames>a.frames);
    report.frameWritesPerSecond=Number(((b.frames-a.frames)*1000/(Date.now()-begin)).toFixed(1));pass();
  }else{
    stage='composited pixels';
    // Capture only an interior crop of synthetic material. Compare decoded pixels, not PNG bytes.
    const crop=await point(fallback?'video.fp-video':'canvas.fp-mpv');
    async function pixels(){
      const {data}=await send('Page.captureScreenshot',{format:'png',clip:{x:crop.x+crop.width*.4,y:crop.y-12,width:24,height:24,scale:1}});
      return evaluate(`(async()=>{const b=await createImageBitmap(new Blob([Uint8Array.from(atob('${data}'),c=>c.charCodeAt(0))],{type:'image/png'}));const c=new OffscreenCanvas(6,6).getContext('2d');c.drawImage(b,0,0,6,6);b.close();return Array.from(c.getImageData(0,0,6,6).data)})()`);
    }
    const p=await pixels();await until(async()=>{const q=await pixels();return q.some((v,i)=>Math.abs(v-p[i])>12)&&
      (video||[p[0],q[0]].some(r=>r>210)&&[p[0],q[0]].some(r=>r<45))});pass();
    stage='pause';await click('.fp-transport .fp-btn-primary');await wait(s=>s.paused&&s.uiPaused);await sleep(300);
    const paused=await read();await sleep(700);check(Math.abs((await read()).pos-paused.pos)<.18);pass();
    stage='drag';await drag(.3);pass();
    async function jump(k,delta){
      stage=`seek ${k}`;const before=await read();await key(k);
      await wait(s=>s.kind==='video'&&s.paused&&Math.abs(s.pos-before.pos-delta)<.8);pass();
    }
    await jump('l',10);await jump('j',-10);
    stage='volume and mute';await click('.fp-vol',.35);await wait(s=>!s.muted&&Math.abs(s.volume-.35)<.11);
    await click('.fp-volume button');await wait(s=>s.muted);await click('.fp-volume button');await wait(s=>!s.muted);pass();
    stage='speed and resume';await click('.fp-speed-btn');await click('.fp-menu-speed button:last-of-type');await wait(s=>s.speed===2);
    await click('.fp-transport .fp-btn-primary');const resumed=await advance();const start=Date.now();await sleep(1300);
    const rate=((await read()).pos-resumed.pos)*1000/(Date.now()-start);check(rate>1.45&&rate<2.55);
    await click('.fp-speed-btn');await click('.fp-menu-speed button:nth-of-type(3)');await wait(s=>s.speed===1);pass();
    stage='mini and restore';await button('迷你播放器');await wait(s=>s.mode==='mini'&&playing(s));
    await button('还原为浮动窗口');await wait(s=>s.mode==='float'&&playing(s));pass();
    stage='mixed right and image zoom';await key('ArrowRight');await image(2);await button('放大');await wait(s=>s.zoom>100);await button('适应窗口');
    await key('ArrowRight');await image(3);await key('ArrowRight');await advance();pass();
    stage='fullscreen';await click('.fp-transport .fp-btn-primary');await wait(s=>s.paused);await drag(.4);await button('全屏');await wait(s=>s.mode==='full');pass();
    await jump('ArrowRight',5);await jump('ArrowLeft',-5);
    stage='ctrl navigation';await key('ArrowLeft',true);await image(3);await key('ArrowRight',true);await advance();pass();
    stage='mixed left';if((await read()).mode==='full')await button('退出全屏');await wait(s=>s.mode==='float');
    await key('ArrowLeft');await image(3);await key('ArrowLeft');await image(2);await key('ArrowLeft');await advance();pass();
    stage='rapid switching';for(const k of ['Right','Left','Right','Left','Right'])await key('Arrow'+k);
    await image(2);await sleep(950);await image(2);await key('ArrowLeft');await advance();await windows();pass();
    stage='detach';await button('独立窗口');const child=await detached();
    const live=fallback?`!document.querySelector('video').paused&&document.querySelector('video').currentTime>.3`:`Number(document.querySelector('canvas[data-active=true]')?.dataset.position)>.3`;
    await until(()=>child.eval(live));check(await evaluate(`document.querySelector('.fp-root').hidden&&!document.querySelector('canvas[data-active=true]')`));pass();
    stage='detached mixed list';await child.eval(`document.querySelector('[data-action=next]').click()`);
    await until(()=>child.eval(`document.querySelector('img').naturalWidth>0&&!document.querySelector('canvas[data-active=true]')`));
    await child.eval(`document.querySelector('[data-action=prev]').click()`);await until(()=>child.eval(live));pass();
    stage='dock';await child.eval(`document.querySelector('[data-action=dock]').click()`);child.close();await send('Page.bringToFront');await advance();await windows();pass();
    stage='natural end';await click('.fp-seek',.94);await image(2);pass();
  }
  stage='close';await click('.fp-btn-close');await wait(s=>s.closed);await sleep(800);check((await read()).closed);pass();
}

async function main(){
  const {values:o,positionals}=parseArgs({allowPositionals:true,options:{exe:{type:'string'},video:{type:'string'},sample:{type:'string'},fallback:{type:'boolean',default:false},'media-only':{type:'boolean'}}});
  const exe=o.exe||positionals[0],file=o.sample||o.video,ext=file?extname(file).toLowerCase():'.webm';
  check(!(o.sample&&o.video)&&positionals.length<=Number(!o.exe)&&['.webm','.mp4'].includes(ext));
  if(o['media-only']){check(!exe&&!file);stage='VP8 30s decode and seek';await synthetic();pass();return}
  check(process.platform==='win32'&&exe&&/\.exe$/i.test(exe));
  report.mode=o.fallback?'fallback':'native';report.source=o.sample?'private':o.video?'external synthetic':'generated';
  stage='isolated sample';profile=await mkdtemp(join(process.env.PI_SCRATCH_DIR||tmpdir(),'unified-e2e-'));
  const dest=join(profile,'sample'+ext);if(file)await copyFile(file,dest);else await writeFile(dest,await synthetic());pass();
  stage='launch';check(!interrupted);await exercise(await start(resolve(exe)),o);
}
try{await main()}catch{report.failed=stage;process.exitCode=1}
finally{
  // Do not print exceptions, child logs, page strings, paths or frame contents.
  try{
    ws?.close();
    if(app?.pid&&app.exitCode===null&&app.signalCode===null){
      await run('powershell.exe',['-NoProfile','-NonInteractive','-Command',`(Get-Process -Id ${app.pid}).CloseMainWindow() | Out-Null`],{windowsHide:true,timeout:5000}).catch(()=>{});
      if(app.exitCode===null)await Promise.race([once(app,'exit'),sleep(5000,null,{ref:false})]);
      if(app.exitCode===null&&app.signalCode===null){
        report.forcedExit=true;process.exitCode=1;
        await run('taskkill.exe',['/PID',String(app.pid),'/T','/F'],{windowsHide:true,timeout:6000}).catch(()=>app.kill());
      }
    }
  }catch{report.shutdownFailed=true;process.exitCode=1}
  if(profile)try{await rm(profile,{recursive:true,force:true,maxRetries:15,retryDelay:150})}catch{report.cleanupFailed=true;process.exitCode=1}
  report.ok=!process.exitCode;console.log(JSON.stringify(report));
}
