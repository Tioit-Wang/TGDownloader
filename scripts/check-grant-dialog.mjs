// Offline fixture: only the real component, desktop styles and synthetic callbacks.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {build} from 'vite';

async function exercise(React,createRoot,GrantDialog,trace){
 const app=createRoot(document.querySelector('.desk'));
 const $=s=>document.querySelector(s);
 const check=(ok,why)=>{if(!ok)throw Error(why)};
 const wait=async (fn,why)=>{
  for(let i=0;i<150;i++){if(fn())return;await new Promise(r=>setTimeout(r,10))}
  throw Error('timeout: '+why);
 };
 const confirm=()=>$('footer button:last-child');
 const cancel=()=>$('footer button:first-child');
 const toggle=()=>$('input[type=checkbox]');
 const select=mode=>{
  const el=$('select');el.value=mode;el.dispatchEvent(new Event('change',{bubbles:true}));
 };
 const calls=[];
 let closed=0,request;
 const submit=choice=>{
  calls.push(choice);request=Promise.withResolvers();return request.promise;
 };
 const close=()=>{closed++;app.render(null)};
 const open=async(subscribed=false,long=false)=>{
  const title=long?'G'.repeat(94):'G1',root=long?'X:/'+ 'Z'.repeat(140):'X:/fixture';
  const row={peer:'P1',subscribed,dialog:{title}};
  app.render(React.createElement(GrantDialog,{row,root,submit,close}));
  await wait(()=>$('dialog:modal'),'showModal');
  check($('dialog') instanceof HTMLDialogElement&&$('dialog').contains(document.activeElement),'native focus');
  check($('dd').textContent===title&&$('dd:last-child').textContent===root,'target');
  check(cancel().textContent==='取消'&&confirm().textContent===(subscribed?'关闭':'开启')+'订阅下载','actions');
  if(!subscribed)check($('select').value==='inherit'&&!toggle().checked,'defaults');
 };
 const send=(enabled,mode='inherit',replacement=false)=>{
  const before=calls.length;confirm().click();
  const choice=calls.at(-1);
  check(calls.length===before+1&&Object.keys(choice).length===3&&choice.enabled===enabled&&choice.mode===mode&&choice.replacement===replacement,'payload');
 };
 const finish=async(action)=>{
  const before=closed;action();await wait(()=>!$('dialog'),'dismiss');check(closed===before+1,'close once');
 };
 const succeed=()=>finish(()=>request.resolve());
 await open();
 const scope=$('#grant-scope').innerText;
 check(scope.includes('开启后新发布且符合规则')&&scope.includes('不会补下载历史')&&scope.includes('核验失败时，订阅不会生效'),'Q71 scope');
 check(document.querySelectorAll('button,input,select,a').length===4&&$('select').options.length===4,'no history controls');
 check($('option').textContent==='继承全局规则'&&toggle().labels[0].textContent==='自动下载替换版本','rule labels');
 check(!calls.length&&!closed,'no implicit grant');send(true);await succeed();
 trace.push('G1 modal, scope, inherit/off, close=1');
 for(const mode of ['media','video','image']){
  await open();select(mode);toggle().click();
  if(mode==='image')toggle().click();
  send(true,mode,mode!=='image');await succeed();
 }
 trace.push('G2 media/on video/on image/off; reopen resets');
 await open();select('video');toggle().click();
 const before=calls.length,baseline=closed;
 send(true,'video',true);confirm().click();cancel().click();$('dialog').requestClose();
 await wait(()=>confirm().disabled,'busy');
 check($('dialog:modal')&&cancel().disabled&&toggle().disabled&&$('select').disabled&&closed===baseline&&calls.length===before+1,'duplicate or premature close');
 request.reject(Error('模拟核验拒绝'));
 await wait(()=>$('[role=alert]'),'reject');
 check($('[role=alert]').innerText.includes('未生效')&&$('[role=alert]').innerText.includes('模拟核验拒绝')&&$('dialog:modal')&&toggle().checked&&$('select').value==='video','retry state');
 send(true,'video',true);await wait(()=>!$('[role=alert]'),'clear error');await succeed();
 trace.push('G3 double click=1, locked cancel, deny -> retry same choice');
 await open(true);
 check(!$('select,input')&&['停止本群今后的订阅下载','保留已下载的文件','继续跟踪本群'].every(s=>$('#grant-scope').innerText.includes(s)),'stop scope');
 send(false);request.reject('模拟关闭拒绝');await wait(()=>$('[role=alert]'),'stop reject');
 check($('[role=alert]').innerText.includes('未关闭')&&$('[role=alert]').innerText.includes('模拟关闭拒绝'),'stop error');
 send(false);await succeed();trace.push('G4 stop only; deny -> retry disabled/inherit/off');
 const count=calls.length;
 await open(false,true);
 const d=$('dialog');check(innerWidth===340&&d.scrollWidth<=d.clientWidth&&d.offsetWidth<=innerWidth,'narrow overflow');
 await finish(()=>cancel().click());await open(true);await finish(()=>$('dialog').requestClose());
 check(calls.length===count,'cancel submitted');app.unmount();
 trace.push(`G5 width=${innerWidth}, long values fit, cancel + requestClose=0 submits`);
 return {trace,closed,calls,chromium:navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0]};
}

const exe=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe',
 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium','/usr/bin/google-chrome'].find(p=>p&&existsSync(p));
assert(exe,'Set CHROMIUM_PATH to a Chromium executable');
const entry=`import React from 'react';import {createRoot} from 'react-dom/client';
import '/src/App.css';import '/src/Groups.css';import GrantDialog from '/src/GrantDialog.tsx';
const trace=[],report=result=>fetch('/result',{method:'POST',body:JSON.stringify(result)});
(${exercise.toString()})(React,createRoot,GrantDialog,trace).then(report,e=>report({error:e.message,trace}));`;
const bundle=await build({configFile:false,envFile:false,publicDir:false,logLevel:'error',build:{write:false,rolldownOptions:{input:'fixture'}},
 plugins:[{name:'fixture',resolveId:id=>id==='fixture'?'\0fixture':null,load:id=>id==='\0fixture'?entry:null}]});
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
 res.setHeader('Content-Type','text/html; charset=utf-8');
 if(req.url==='/'){res.end('<!doctype html><iframe src="/grant" width="340" height="640"></iframe>');return}
 if(req.url==='/grant'){res.end(`<!doctype html><style>${css}</style><div class="desk"></div><script type="module" src="/fixture.js"></script>`);return}
 res.writeHead(404);res.end();
});
const profile=mkdtempSync(join(process.env.PI_SCRATCH_DIR||tmpdir(),'grant-ui-'));
let browser,timer;
try{
 server.listen(0,'127.0.0.1');await once(server,'listening');
 browser=spawn(exe,['--headless=new','--no-first-run','--disable-extensions','--disable-background-networking','--disable-sync','--no-proxy-server',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',`--user-data-dir=${profile}`,`http://127.0.0.1:${server.address().port}/`],{stdio:'ignore'});
 browser.once('error',result.reject);browser.once('exit',()=>result.reject(Error('browser exited')));
 timer=setTimeout(()=>result.reject(Error('browser timeout')),20000);
 const report=JSON.parse(await result.promise);
 console.log(JSON.stringify(report));assert(!report.error,report.error);assert.equal(report.trace.length,5);
 assert.equal(report.calls.length,8);assert.equal(report.closed,8);
 console.log('PASS grant dialog: 5/5');
 for(const item of report.trace)console.log('UI_ASSERT '+item);
}finally{
 clearTimeout(timer);server.close();server.closeAllConnections();
 if(browser?.pid&&browser.exitCode===null&&browser.signalCode===null){const done=once(browser,'exit');browser.kill();await done}
 rmSync(profile,{recursive:true,force:true,maxRetries:8});
}
