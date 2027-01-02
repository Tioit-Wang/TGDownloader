// Windows / Node 22. Synthetic messages use a throwaway profile. Live data requires explicit opt-in.
// Close the normal instance first. Never log private DOM text, identifiers or URLs.
import {spawn,execFile} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {resolve,dirname} from 'node:path';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
const run=promisify(execFile);
const playback=process.argv.includes('--queue-playback');
const baseline=process.argv.includes('--baseline');
if(baseline&&!playback)throw Error('Requires --queue-playback');
const exe=resolve(playback && process.argv.includes('--release')?'target/release/tg-downloader.exe':process.argv.includes('--search-build')?'target/message-search-v1/debug/tg-downloader.exe':'target/debug/tg-downloader.exe');
const ps=command=>run('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{windowsHide:true,timeout:15000});
const localMessages=process.argv.includes('--local-messages');
const synthetic=process.argv.includes('--synthetic-messages');
const searchProbe=process.argv.includes('--search-image-probe');
if(searchProbe&&!process.env.TGD_SEARCH_PROBE?.trim())throw Error('Missing search keyword');
if(synthetic&&process.argv.includes('--use-live-profile'))throw Error('Conflicting profile options');
if(!synthetic&&!process.argv.includes('--use-live-profile'))throw Error('Requires --use-live-profile');
if(synthetic&&!process.env.PI_SCRATCH_DIR)throw Error('Requires scratch');
await ps('if(Get-Process tg-downloader -ErrorAction SilentlyContinue){exit 1}');
const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');
const {port}=server.address();await new Promise(ok=>server.close(ok));
const pipeline=process.argv.includes('--cover-pipeline');
const bench=process.argv.includes('--cover-bench');
if([playback,pipeline,localMessages,synthetic,bench,searchProbe].filter(Boolean).length>1)throw Error('Choose one test');
if(bench&&(!process.env.TGD_COVER_TEST_GROUP?.trim()||!process.env.TGD_COVER_PHOTO_GROUP?.trim()))throw Error('Two authorized fixture groups required');
const isolated=synthetic?await (await import('./message-search-profile.mjs')).createProfile():null;
if(isolated)process.env.TGD_PROFILE_DIR=isolated;
if(pipeline&&!process.env.TGD_COVER_TEST_GROUP?.trim())throw Error('Set TGD_COVER_TEST_GROUP for a uniquely matching group');
const playbackTrace={};
const playbackEvents=[];
const app=spawn(exe,[],{cwd:dirname(exe),stdio:['ignore','ignore','pipe'],env:{...process.env,...(bench?{TGD_COVER_BENCH:'1'}:{}),...(playback||pipeline||bench||process.argv.includes('--verify-search-covers')?{TGD_MEDIA_TRACE:'1'}:{}),TGD_TEST_EXIT_ON_CLOSE:'1',WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port}`}});
let limited=false;
const startup=Date.now();
{
 createInterface({input:app.stderr}).on('line',line=>{
  if(/panicked at|failed to run app|error while running tauri|stack overflow/i.test(line))console.log('STARTUP_ERROR',/stack overflow/i.test(line)?'stack':/panicked at/i.test(line)?'panic':'tauri');
  if(playback){
   const event=/^media \d+ (checkpoint-hit|checkpoint-miss|range-fetched|part-elapsed|part-network) (\d+) (\d+)$/.exec(line);
   if(event){const [,key,id,n]=event;(playbackTrace[id]??={})[key]=Number(n);playbackEvents.push([key,Number(id),Number(n)]);if(playbackEvents.length>256)playbackEvents.shift()}
   return;
  }
  if(/^media \d+ (engine-(?:failure|stack|panic|terminal)|cover-(?:file|target|verify|joined|prepare|rpc|first|finish|waits|remaining|session|cap|queued|config|window|sample|connect|transfer|retries)|wait-(?:engine|fallback)) \d+ \d+$/.test(line)){
   console.log('TRACE',line);
   if(/ (?:cover-waits|cover-remaining|wait-engine|wait-fallback) [1-9]/.test(line))limited=true;
  }
 });
}
let socket,stage='startup',seq=0,read,original,errors=0;
const passed=name=>console.log('PASS',name);
const check=v=>{if(!v)throw Error(stage)};
async function until(fn,ms=12000){
 const end=Date.now()+ms;
 do{check(app.exitCode===null);const v=await fn();if(v)return v;await delay(125)}while(Date.now()<end);
 throw Error(stage);
}
const pending=new Map();
function send(method,params={}){
 return new Promise((ok,fail)=>{
  const id=++seq,t=setTimeout(()=>{pending.delete(id);fail(Error(stage))},12000);
  pending.set(id,m=>{clearTimeout(t);pending.delete(id);if(m.error)fail(Error(stage));else ok(m.result)});
  socket.send(JSON.stringify({method,params,id}));
 });
}
const q=selector=>`document.querySelector(${JSON.stringify(selector)})`;
const button=(text,root='')=>`Array.from(document.querySelectorAll(${JSON.stringify(root+' button')})).find(b=>b.textContent.trim()===${JSON.stringify(text)}&&b.checkVisibility())`;
async function click(expr,which='left'){
 const point=await until(()=>read(`(()=>{const el=${expr};if(!el||el.disabled||!el.checkVisibility())return;el.scrollIntoView({block:'nearest',behavior:'instant'});const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return el.contains(document.elementFromPoint(x,y))?{x,y}:null})()`));
 for(const type of ['mousePressed','mouseReleased'])await send('Input.dispatchMouseEvent',{type,button:which,clickCount:1,...point});
}
function safePlayerState(){
 const v=document.querySelector('video.fp-video'),root=document.querySelector('.fp-root');
 const time=document.querySelector('.fp-time')?.textContent?.trim()||'';
 return {root:!!root,video:!!v,ready:v?.readyState??0,paused:v?.paused??true,
   seeking:v?.seeking??false,mediaError:v?.error?.code??0,
   timeProgress:time.length>0,loaded:document.querySelectorAll('.fp-seek-loaded').length,
   downloaded:document.querySelectorAll('.fp-seek-downloaded').length,
   mpv:!!document.querySelector('.fp-mpv[data-active="true"]')};
}
const waitFor=expr=>until(()=>read(`!!(${expr})`));
const config=q('.od-config[open]'),slider=q('.od-dialog .od-threshold input'),summary=q('.od-dialog .od-summary');
const option=text=>button(text,'.od-config');
async function configure(){await click(button('在线去重','.group-feed'));await waitFor(config)}
try{
 await once(app,'spawn');
 stage='WebView2 startup endpoint';
 const target=await until(async()=>{
  try{
   const pages=await (await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(1200)})).json();
   if(pages.some(p=>p.type==='page'&&p.url==='http://localhost:1420/')){
    stage='dev-server binary; rebuild with custom-protocol';return {dev:true};
   }
   return pages.find(p=>p.type==='page'&&/^https?:\/\/tauri\.localhost\/(?:index\.html)?(?:[?#]|$)/.test(p.url));
  }catch{return false}
 },40000);
 check(!target.dev);
 stage='WebView2 process ownership';
 await run('powershell.exe',['-NoProfile','-NonInteractive','-File',resolve('scripts/unified-windows.ps1'),String(app.pid),String(port)],{timeout:15000});
 const url=new URL(target.webSocketDebuggerUrl);check(url.protocol==='ws:'&&Number(url.port)===port);url.hostname='127.0.0.1';
 socket=new WebSocket(url);await once(socket,'open',{signal:AbortSignal.timeout(6000)});
 socket.onmessage=e=>{const m=JSON.parse(e.data);if(m.method==='Runtime.exceptionThrown')errors++;pending.get(m.id)?.(m)};
 read=async expression=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});check(!r.exceptionDetails);return r.result.value};
 await send('Runtime.enable');await send('Page.bringToFront');
 await waitFor(`window.__TAURI_INTERNALS__&&document.readyState==='complete'`);passed(stage);
 stage='signed-in workspace';const nav=q(playback?'.desk-rail [aria-label="下载中心"]':'.desk-rail [aria-label="工作台"]');await until(()=>read(`!!${nav}`),25000);
 if(!await read(`${nav}.hasAttribute('aria-current')`))await click(nav);passed(stage);
 if(playback){
  await (await import('./live-queue-playback.mjs')).default({read,until,click,q,passed,check,baseline,playbackTrace,playbackEvents,setStage:s=>{stage=s}});
  stage='no WebView exceptions';check(!errors);passed(stage);
 }else if(searchProbe){
  await (await import('./live-search-image-probe.mjs')).default({read,until,click,q,passed,check,send,limited:()=>limited,setStage:s=>{stage=s}});
  check(!errors);passed('no WebView exceptions');
 }else if(bench){
  await (await import('./live-cover-bench.mjs')).default({read,until,click,q,passed,check,setStage:s=>{stage=s},limited:()=>limited});
  check(!errors);passed('no WebView exceptions');
 }else if(localMessages||synthetic){
  await (await import('./live-message-search.mjs')).default({read,until,waitFor,click,button,q,passed,check,send,synthetic,setStage:s=>{stage=s}});
  check(!errors);passed('no WebView exceptions');
 }else if(pipeline){
  original=await read(`localStorage.getItem('cover-threshold-v1')`);
  await (await import('./live-cover-pipeline.mjs')).default({read,until,waitFor,click,button,option,configure,q,summary,passed,check,setStage:s=>{stage=s}});
  check(!errors);passed('no WebView exceptions');
 }else{
 stage='existing tracked group with resources';
 const group=`Array.from(document.querySelectorAll('.tracked-entry .group-open:not(:disabled)')).filter(b=>b.checkVisibility()&&b.querySelector('small')?.textContent.includes('已跟踪')).sort((a,b)=>Number(b.querySelector('small').textContent.match(/(\\d+) 项/)?.[1])-Number(a.querySelector('small').textContent.match(/(\\d+) 项/)?.[1]))[0]`;
 const available=`!!${button('在线去重','.group-feed')}&&!${button('在线去重','.group-feed')}.disabled`;
 await until(()=>read(`(${available})||!!(${group})`),20000);
 if(!await read(available))await click(group);
 await until(()=>read(available),30000);passed(stage);
 stage='media context menu';
 await click(`Array.from(document.querySelectorAll('.group-feed .candidate')).find(el=>['video','gif','image'].includes(el.dataset.kind))`,'right');
 await waitFor(q('.cg-menu'));check(await read(`['复制链接','屏蔽此媒体 ID'].every(label=>Array.from(document.querySelectorAll('.cg-menu .cg-menu-label')).some(el=>el.textContent===label&&!el.closest('button').disabled))`));
 await key('Escape',27);await waitFor(`!${q('.cg-menu')}`);passed(stage);
 stage='no scan on opening; threshold cancel';original=await read(`localStorage.getItem('cover-threshold-v1')`);
 await configure();await delay(350);
 check(await read(`!${q('.od-results')}&&!${q('.od-dialog progress')}&&${summary}.textContent.includes('将比对')`));
 const initial=await read(`${slider}.value`);await click(slider);await key(initial==='100'?'Home':'End',initial==='100'?36:35);
 await waitFor(`${slider}.value!=='${initial}'`);await click(option('取消'));await waitFor(`!${config}`);
 check(await read(`localStorage.getItem('cover-threshold-v1')`)===original);passed(stage);
 stage='presets, select all and custom dates';await configure();check(await read(`${slider}.value`)===initial);
 await click(option('最近 7 天'));await waitFor(`${option('最近 7 天')}.getAttribute('aria-pressed')==='true'`);
 await click(option('全选（全部时间）'));await waitFor(`${option('全选（全部时间）')}.getAttribute('aria-pressed')==='true'`);
 check(await read(`parseInt(${summary}.textContent.match(/\\d+/)[0])===document.querySelectorAll('.group-feed .candidate-grid .candidate-slot').length`));
 await click(option('自定义日期'));await waitFor(q('.od-dates input'));check(await read(`${option('开始去重')}.disabled`));
 // Pick the smallest contiguous local calendar range with two or more actual cards.
 const count=await read(`(()=>{const counts=new Map();for(const el of document.querySelectorAll('.group-feed .candidate-slot')){const ts=Number(el.dataset.published);if(!(ts>0))continue;const day=new Date(ts*1000).toLocaleDateString('sv-SE');counts.set(day,(counts.get(day)||0)+1)}const days=[...counts.keys()].sort();const ranges=days.map((day,i)=>{const end=counts.get(day)>=2?day:days[i+1];return [day,end,counts.get(day)+(end!==day?counts.get(end):0)]}).filter(r=>r[2]>=2).sort((a,b)=>a[2]-b[2]);if(!ranges.length)return 0;const r=ranges[0];document.querySelectorAll('.od-dates input').forEach((el,i)=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,r[i]);el.dispatchEvent(new Event('input',{bubbles:true}))});return r[2]})()`);
 check(count>=2);await waitFor(`${summary}.textContent==='将比对 ${count} 项'`);passed(stage);
 stage='confirm real comparison';await click(slider);await key('End',35);await waitFor(`${slider}.value==='100'`);
 await read(`(()=>{const phases=[];window.coverStages=phases;const observer=new MutationObserver(()=>{const el=document.querySelector('.od-summary[data-phase]');if(!el)return;const phase=el.dataset.phase;if(phases.at(-1)!==phase)phases.push(phase);if(phase!=='done'&&document.querySelector('.od-results article'))phases.push('early-result');if(phase==='downloading'&&!document.querySelector('.od-dialog progress'))phases.push('missing-progress');if(phase==='done')observer.disconnect()});observer.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['data-phase']})})()`);
 await click(option('开始去重'));await waitFor(q('.od-results'));check(await read(`${slider}.value==='100'&&${q('.od-dialog .cg-dialog-sum')}.textContent.includes('· ${count} 项')`));passed(stage);
 stage='real cover scan completed';await until(()=>read(`['done','incomplete'].includes(${summary}?.dataset.phase)`),120000);
 if(await read(`${summary}.dataset.phase==='incomplete'`)){
  await click(button('重试缺失封面','.od-recovery'));
  await until(()=>read(`window.coverStages.filter(s=>s==='incomplete').length>1||${summary}?.dataset.phase==='done'`),120000);
  if(await read(`${summary}.dataset.phase==='incomplete'`))await click(button('使用现有封面继续','.od-recovery'));
 }
 await waitFor(`${summary}?.dataset.phase==='done'`);
 const phases=await read('window.coverStages');console.log('STAGES',phases);check(phases.includes('checking')&&phases.at(-1)==='done'&&!phases.includes('early-result')&&!phases.includes('missing-progress'));passed(stage);
 console.log('RESULT',await read(`({compared:${count},groups:document.querySelectorAll('.od-results section').length,missing:Number(document.querySelector('.od-dialog progress + p')?.textContent?.match(/\\d+/)?.[0]??Array.from(document.querySelectorAll('.od-dialog p')).find(p=>p.textContent.includes('缺少可用封面'))?.textContent.match(/\\d+/)?.[0]??0)})`));
 stage='close and return';await click(q('.od-dialog header button'));await waitFor(`!${q('.od-dialog')}`);check(!errors);passed(stage);
 }
}catch{process.exitCode=1;console.error('FAILED',stage);if(read)console.error('UI state',await read(`({login:!!document.querySelector('.login, .auth, input[type=tel]'),nav:!!document.querySelector('.desk-rail'),folder:!!document.querySelector('.welcome'),tracked:!!document.querySelector('.tracked-entry'),feed:!!document.querySelector('.group-feed'),cards:!!document.querySelector('.candidate-slot'),modal:!!document.querySelector('dialog[open]'),config:!!document.querySelector('.od-config')})`).catch(()=>null))}
finally{
 if(stage==='WebView2 startup endpoint')console.log('ENDPOINT',Date.now()-startup,'exit',app.exitCode,'signal',app.signalCode);
 if(read&&original!==undefined){try{await read(original===null?`localStorage.removeItem('cover-threshold-v1')`:`localStorage.setItem('cover-threshold-v1',${JSON.stringify(original)})`);check(await read(`localStorage.getItem('cover-threshold-v1')`)===original);passed('original threshold restored')}catch{console.error('Restore failed');process.exitCode=1}}
 socket?.close();
 if(app.exitCode===null){await ps(`$p=Get-Process -Id ${app.pid} -ErrorAction Stop; if(!$p.CloseMainWindow() -or !$p.WaitForExit(10000)){exit 1}`).catch(()=>{if(app.exitCode===null)app.kill()})}
}
