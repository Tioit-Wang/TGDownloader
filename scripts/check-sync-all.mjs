// Offline Chromium fixture. Only the IPC module is replaced; use the actual toolbar styles.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {build} from 'vite';

async function exercise(React,createRoot,flushSync,SyncAll,trace){
 const app=createRoot(document.querySelector('.preview-tools'));
 const check=(ok,why)=>{if(!ok)throw Error(why)};
 const calls=[],scope={account:'A',root:'R',peer:'P',proxy:'X'};
 const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
 const wait=async(fn,why)=>{
  for(let n=0;n<200;n++){if(fn())return;await sleep(10)}
  throw Error('timeout: '+why);
 };
 let commits=0,seen=0;
 window.request=args=>{
  const pending=Promise.withResolvers();calls.push({...pending,args});return pending.promise;
 };
 const render=(patch={})=>flushSync(()=>app.render(React.createElement(SyncAll,{...scope,disabled:false,committed:()=>commits++,...patch})));
 const btn=label=>[...document.querySelectorAll('button')].find(b=>b.innerText===label);
 const text=()=>document.querySelector('[role=status]').innerText;
 const show=s=>wait(()=>text().includes(s),s);
 const click=label=>{check(btn(label)&&!btn(label).disabled,label);btn(label).click()};
 const reply=(token,state='running',pages=0,rows=0)=>({state,pages,rows,token,reason:'PRIVATE'});
 const take=async(action,token,context=scope)=>{
  await wait(()=>calls.length>seen,action);
  const call=calls[seen++],expected={...context,action,...(token?{token}:{})};
  check(Object.keys(call.args).length===Object.keys(expected).length&&Object.entries(expected).every(([k,v])=>call.args[k]===v),'wrong request '+seen+' '+action);
  return call;
 };
 const quiet=async()=>{await sleep(1050);check(calls.length===seen,'unexpected request '+(seen+1))};
 const start=async(token,label='同步全部')=>{click(label);(await take('start')).resolve(reply(token));await show('收录中')};
 render({disabled:true});check(btn('同步全部').disabled,'disabled');btn('同步全部').click();await quiet();
 render();await quiet();const box=btn('同步全部').getBoundingClientRect();
 check(text()==='只收录，不下载'&&box.width>0&&box.top>=0&&box.bottom<=innerHeight&&box.right<=innerWidth&&!scrollY,'visible entry');
 trace.push('U1 idle + disabled = 0, visible without scroll, index only');
 const first=btn('同步全部');first.click();first.click();await show('正在启动');
 btn('取消同步').dispatchEvent(new MouseEvent('click',{bubbles:true,detail:2}));
 (await take('start')).resolve(reply('T1'));await show('收录中');
 const firstPoll=await take('status','T1');await quiet();firstPoll.resolve(reply('T1','running',1,24));
 await show('1 页 · 24 条');check(commits===1,'first page');render();
 (await take('status','T1')).resolve(reply('T1','running',1,24));
 (await take('status','T1')).resolve(reply('T1','complete',2,37));
 await show('收录完成 · 2 页 · 37 条');await quiet();check(commits===2&&seen===4,'commit dedup');
 trace.push(`U2 double click start=1, serial status=3, ${text()}, commits=${commits}`);
 await start('T2');(await take('status','T2')).resolve(reply('T2','cooling'));await show('平台冷却');await quiet();
 click('重试同步全部');(await take('start')).resolve(reply('T3','cooling'));await show('平台冷却');await quiet();
 trace.push('U3 cooling -> explicit retry -> cooling; no automatic requests');
 await start('T4','重试同步全部');const stale=await take('status','T4');click('取消同步');
 (await take('cancel','T4')).resolve(reply('T4','cancelled'));await show('已取消');await start('T5','重试同步全部');
 stale.resolve(reply('T4','complete',9,999));await sleep(30);check(text().includes('收录中')&&commits===2,'old status');
 (await take('status','T5')).resolve(reply('T4','complete',9,999));await show('进度读取失败');
 click('重试读取');(await take('status','T5')).reject(Error('PRIVATE'));await show('进度读取失败');
 click('取消同步');(await take('cancel','T5')).resolve(reply('T4','cancelled',9,999));await show('取消未确认');
 click('重试取消');(await take('cancel','T5')).resolve(reply('T5','cancelled'));await show('已取消');
 check(commits===2&&!text().includes('999'),'old token accepted');
 trace.push('U4 cancel T4, T5 ignores late T4 + mismatched status/cancel; retry uses T5');
 check(btn('重试同步全部'),'cancel retry');flushSync(()=>app.render(null));
 for(const key of ['account','root','peer','proxy','disabled']){
  render();await start(key);render({[key]:key==='disabled'?true:'B'});
  (await take('cancel',key)).resolve(reply(key,'cancelled',9,999));
  check(text()==='只收录，不下载'&&btn('同步全部').disabled===(key==='disabled'),'reset '+key);
 }
 render();click('同步全部');const late=await take('start');render({peer:'B'});late.resolve(reply('old'));
 (await take('cancel','old')).resolve(reply('old','cancelled'));render();
 click('同步全部');const waiting=await take('start');await show('正在启动');click('取消同步');waiting.resolve(reply('wait'));
 (await take('cancel','wait')).resolve(reply('wait','cancelled'));await show('已取消');
 click('重试同步全部');const pending=await take('start');flushSync(()=>app.render(null));pending.resolve(reply('gone'));
 (await take('cancel','gone')).resolve(reply('gone','cancelled'));render();await start('live');flushSync(()=>app.render(null));
 (await take('cancel','live')).resolve(reply('live','cancelled'));await quiet();check(commits===2,'orphan commits');
 trace.push('U5 account/root/peer/proxy/disabled + late switch, pending cancel, late/active unmount: 9 scoped cancels');
 render();click('同步全部');(await take('start')).reject(Error('PRIVATE'));await show('同步失败');check(!text().includes('PRIVATE'),'IPC text');
 click('重试同步全部');(await take('start')).resolve(reply('F','failed'));await show('同步失败');check(!text().includes('PRIVATE'),'reason leak');
 click('重试同步全部');(await take('start')).resolve(reply('OK','complete',1,7));await show('收录完成 · 1 页 · 7 条');
 check(commits===3&&seen===calls.length,'final totals');app.unmount();
 trace.push(`U6 rejected + failed -> retry complete, total commits=${commits}, calls=${seen}`);
 return {trace,chromium:navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0]};
}

const exe=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe',
 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium','/usr/bin/google-chrome'].find(p=>p&&existsSync(p));
assert(exe,'Set CHROMIUM_PATH to a Chromium executable');
const entry=`import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
import '/src/App.css';import '/src/Groups.css';import SyncAll from '/src/SyncAll.tsx';
const trace=[],report=result=>fetch('/result',{method:'POST',body:JSON.stringify(result)});
(${exercise.toString()})(React,createRoot,flushSync,SyncAll,trace).then(report,e=>report({error:e.message,trace}));`;
const bundle=await build({configFile:false,envFile:false,publicDir:false,logLevel:'error',build:{write:false,rolldownOptions:{input:'fixture'}},
 plugins:[{name:'fixture',enforce:'pre',resolveId:id=>id==='fixture'||id==='./desktop'?'\0'+id:null,
 load:id=>id==='\0fixture'?entry:id==='\0./desktop'?'export const desktop={syncAll:args=>window.request(args)}':null}]});
const js=bundle.output.find(f=>f.type==='chunk'&&f.isEntry).code;
const css=bundle.output.find(f=>f.fileName.endsWith('.css')).source;
const result=Promise.withResolvers();
const server=createServer(async(req,res)=>{
 if(req.url==='/result'&&req.method==='POST'){
  let data='';for await(const chunk of req)data+=chunk;
  res.end();result.resolve(data);return;
 }
 res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'unsafe-inline'");
 if(req.url==='/fixture.js'){res.setHeader('Content-Type','text/javascript');res.end(js);return}
 if(req.url==='/'){
  res.setHeader('Content-Type','text/html; charset=utf-8');
  res.end(`<!doctype html><style>${css}</style><div class="desk"><div class="preview-tools"></div></div><script type="module" src="/fixture.js"></script>`);return;
 }
 res.writeHead(404);res.end();
});
const profile=mkdtempSync(join(process.env.PI_SCRATCH_DIR||tmpdir(),'sync-ui-'));
let browser,timer;
try{
 server.listen(0,'127.0.0.1');await once(server,'listening');
 browser=spawn(exe,['--headless=new','--no-first-run','--disable-extensions','--disable-background-networking','--disable-sync','--no-proxy-server',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',`--user-data-dir=${profile}`,`http://127.0.0.1:${server.address().port}/`],{stdio:'ignore'});
 browser.once('error',result.reject);browser.once('exit',()=>result.reject(Error('browser exited')));
 timer=setTimeout(()=>result.reject(Error('browser timeout')),35000);
 const report=JSON.parse(await result.promise);
 for(const item of report.trace)console.log('UI_ASSERT '+item);
 assert(!report.error,report.error);assert.equal(report.trace.length,6);
 console.log(`PASS sync-all: 6/6 ${report.chromium}`);
}finally{
 clearTimeout(timer);server.close();server.closeAllConnections();
 if(browser?.pid&&browser.exitCode===null&&browser.signalCode===null){const done=once(browser,'exit');browser.kill();await done}
 rmSync(profile,{recursive:true,force:true,maxRetries:8});
}
