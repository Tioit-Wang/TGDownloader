// Called by web::tests::browser_axum. The ephemeral pairing code travels only over stdin.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import assert from 'node:assert/strict';
const [url,profile]=process.argv.slice(2);
assert.match(url,/^http:\/\/127\.0\.0\.1:\d+$/);
let code=''; for await (const data of process.stdin) code+=data;
const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(exe,'Chrome or Edge required');
const browser=spawn(exe,['--headless=new','--disable-background-networking','--disable-extensions','--no-first-run','--no-default-browser-check',`--user-data-dir=${profile}`,'--remote-debugging-port=0','about:blank'],{stdio:['ignore','ignore','pipe']});
const deadline=setTimeout(()=>{browser.kill();process.exit(1)},30000);
let ws;
try {
 const port=await new Promise((resolve,reject)=>{
  let log='';browser.stderr.on('data',b=>{log=(log+b).slice(-4096);const match=log.match(/DevTools listening on ws:\/\/127.0.0.1:(\d+)/);if(match)resolve(match[1]);});
  browser.once('exit',()=>reject(Error('browser closed')));
 });
 const page=await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`,{method:'PUT'})).json();
 ws=new WebSocket(page.webSocketDebuggerUrl);await once(ws,'open');
 const pending=new Map();let id=0;
 ws.onmessage=({data})=>{const msg=JSON.parse(data);if(pending.has(msg.id)){pending.get(msg.id)(msg);pending.delete(msg.id);}};
 const send=(method,params={})=>new Promise((resolve,reject)=>{pending.set(++id,m=>m.error?reject(Error(method)):resolve(m.result));ws.send(JSON.stringify({method,params,id}));});
 const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});assert(!r.exceptionDetails,'page evaluation failed');return r.result.value;};
 const wait=async selector=>{assert(await evaluate(`new Promise(resolve=>{const check=()=>{if(${selector}){o.disconnect();resolve(true)}};const o=new MutationObserver(check);o.observe(document,{subtree:true,childList:true,characterData:true,attributes:true});check();setTimeout(()=>{o.disconnect();resolve(false)},8000)})`),'missing '+selector)};
 await send('Network.enable');await send('Emulation.setDeviceMetricsOverride',{width:360,height:740,mobile:true,deviceScaleFactor:1});
 await send('Page.enable');const loaded=onceLoaded();function onceLoaded(){return new Promise(resolve=>{function listen(e){if(JSON.parse(e.data).method==='Page.loadEventFired'){ws.removeEventListener('message',listen);resolve()}}ws.addEventListener('message',listen)})}
 await send('Page.navigate',{url});await loaded;
 await wait(`document.querySelector('input[name=code]')`);
 await send('Input.insertText',{text:code});code='';await evaluate(`document.querySelector('form').requestSubmit()`);
 await wait(`document.body.innerText.includes('媒体库') && document.querySelectorAll('tbody tr').length===60`);
 const scrollEnd=()=>evaluate(`document.querySelector('tbody tr:last-child').scrollIntoView({block:'end'})`);
 await scrollEnd();
 await wait(`document.querySelectorAll('tbody tr').length===62`);
 assert(await evaluate(`document.documentElement.scrollWidth<=360 && !document.body.innerText.includes('other.png') && !document.body.innerText.includes('other-') && !window.__TAURI_INTERNALS__ && !localStorage.length && !sessionStorage.length`));
 const click=label=>evaluate(`[...document.querySelectorAll('button')].find(b=>b.textContent.includes('${label}')).click()`);
 await click('分群组');
 await wait(`document.querySelectorAll('tbody tr').length===31`);
 await click('全部');
 await wait(`document.querySelectorAll('tbody tr').length>=60 && document.querySelector('tbody img')`);
 await scrollEnd();await wait(`document.querySelectorAll('tbody tr').length===62`);
 console.log('PASS 360px pairing, scoped media, auto-scroll 60 -> 62, group toggle 31 -> 62 and thumbnail');
} finally {
 if(ws?.readyState===1)ws.send(JSON.stringify({method:'Browser.close',id:9999}));else browser.kill();
 if(browser.exitCode===null)await once(browser,'exit');ws?.close();clearTimeout(deadline);
}
