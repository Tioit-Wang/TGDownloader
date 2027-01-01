// Offline only: real React and Tauri JS bridge, synthetic IPC, disposable Chromium profile.
// Contract: T3b task and current PreviewSettings/desktop bridge. Cleanup and migration cover
// preview photo/cover objects only; playback slots, resource index and dedup index stay read-only.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {build} from 'vite';

async function exercise(React,createRoot,PreviewSettings,trace){
 const app=createRoot(document.getElementById('root'));
 const $=s=>document.querySelector(s),all=s=>[...document.querySelectorAll(s)];
 const text=()=>document.body.innerText;
 const check=(ok,label)=>{if(!ok)throw Error(label)};
 const tick=()=>new Promise(r=>setTimeout(r,16));
 const wait=async (fn,label)=>{
  for(let i=0;i<150;i++){if(fn())return;await tick()}
  throw Error(`timeout: ${label}; ${text()}`);
 };
 const button=label=>all('button').find(el=>el.textContent===label);
 const click=label=>{const el=button(label);check(el&&!el.disabled,`disabled/missing ${label}`);el.click()};
 const toggle=label=>all('label').find(el=>el.textContent===label).querySelector('input').click();
 const select=value=>{const el=$('select');el.value=value;el.dispatchEvent(new Event('change',{bubbles:true}))};
 const input=()=>$('[aria-label="迁移目标父目录"]');
 const edit=value=>{
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input(),value);
  input().dispatchEvent(new Event('input',{bubbles:true}));
 };
 const render=(account='a',root='D:/fixture')=>app.render(React.createElement(PreviewSettings,{account,root}));
 const row=(peer,category,bytes,shared=0,count=1)=>({peer,category,bytes,shared,count});
 // usage.total = managed + playback; managed = common + exclusive photo/cover bytes.
 const rows=[row('A','index',30,0,43),row('A','photo',50,20,2),row('A','cover',5),
  row('B','photo',0,20),row('B','playback',60),row('B','dedup',10)];
 let usage={directory:'E:/synthetic/old',total:135,common:20,managed:75,playback:60,
  index_payload:50,index_shared:10,warning:false,blocked:false,rows};
 let onRead,onPreview,onConfirm,onMove,issued;
 const calls=[],invalid=[];
 const cleanupKinds=new Set(['photo','cover']);
 window.__TAURI_INTERNALS__={invoke:async (cmd,args)=>{
  calls.push({cmd,args});
  if(!['preview_usage','preview_cleanup','preview_migrate'].includes(cmd)||!args.account||!args.root){
   invalid.push(cmd);throw Error('unexpected IPC');
  }
  const keys=Object.keys(args).sort().join();
  if(cmd==='preview_usage'){
   if(keys!=='account,root'){invalid.push('usage args');throw Error('unexpected usage args')}
   return onRead?onRead():structuredClone(usage);
  }
  if(cmd==='preview_migrate'){
   if(keys!=='account,directory,root'||typeof args.directory!=='string'||!args.directory||
    args.directory!==args.directory.trim()||args.directory===args.root||args.directory===usage?.directory){
    invalid.push('migration scope');throw Error('unsafe migration');
   }
   return onMove();
  }
  if(keys!=='account,root,scope'&&keys!=='account,root,scope,token'){
   invalid.push('cleanup args');throw Error('unexpected cleanup args');
  }
  const {scope,token}=args;
  if(!scope||!Array.isArray(scope.categories)||!scope.categories.length||
   scope.categories.some(category=>!cleanupKinds.has(category))||!(scope.peer===null||typeof scope.peer==='string')){
   invalid.push('unsafe scope');throw Error('unsafe cleanup scope');
  }
  if('token' in args){
   if(token!==issued?.token||JSON.stringify(scope)!==issued.scope){invalid.push('token/scope mismatch');throw Error('stale token')}
   return onConfirm();
  }
  const result=onPreview?await onPreview():{count:2,bytes:50,busy:1};
  issued={token:`plan-${calls.length}`,scope:JSON.stringify(scope)};
  return {...result,token:issued.token};
 }};
 const idle=()=>$('[aria-busy=false]');
 const preview=async()=>{click('预览清理');await wait(()=>button('确认清理'),'preview')};
 const done=label=>{check(!invalid.length,`invalid IPC: ${invalid}`);trace.push(`${label} @${calls.length}`)};
 render('');await wait(()=>text().includes('登录并选择'),'missing account');
 render('a','');await tick();check(!calls.length,'missing context invoked');
 render();await wait(()=>$('table'),'initial');
 check(calls.length===1&&calls[0].cmd==='preview_usage'&&JSON.stringify(calls[0].args)==='{"account":"a","root":"D:/fixture"}','initial IPC');
 check(button('预览清理').disabled&&!button('确认清理')&&text().includes('磁盘缓存默认不限容量、不过期')&&text().includes('43'),'passive mount');
 check(all('label').map(el=>el.textContent).join()==='图片预览,视频封面'&&all('input[type=checkbox]').length===2,'only preview categories selectable');
 check(text().includes('资源索引（只读）')&&text().includes('播放缓存（只读）')&&text().includes('查重索引（只读）')&&
  text().includes('仅图片预览和视频封面可勾选清理')&&text().includes('播放缓存、资源索引、查重索引和下载文件均不清理、不迁移'),'read-only playback and indexes');
 done('passive + retained');
 check(all('.ps-totals b').map(el=>el.textContent).join('/')==='135 B/75 B/60 B','total=managed+playback');
 check(text().includes('预览目录含公共文件 20 B')&&text().includes('SQLite 索引文本 50 B（含共享 10 B），不计入缓存文件'),'public and index separation');
 check(text().includes('迁移图片预览和视频封面')&&text().includes('迁移整个预览目录（75 B）')&&text().includes('下载目录不变'),'migration scope excludes playback/index');
 check(all('tbody tr').length===6&&all('tbody td:last-child').filter(el=>el.textContent==='20 B').length===2,'shared references');
 done('75+60=135, shared 20x2, index 50 separate');
 const panel=$('.settings-stack');panel.style.width='312px';document.documentElement.dataset.theme='dark';
 check(panel.scrollWidth<=panel.clientWidth&&$('.ps-table').scrollWidth>$('.ps-table').clientWidth,'narrow overflow');
 panel.style.width='';delete document.documentElement.dataset.theme;done('narrow dark');
 select('A');toggle('图片预览');toggle('视频封面');
 check(all('tbody tr').length===2&&text().includes('当前预览独占小计 55 B')&&calls.length===1,'local filters');
 await preview();
 const first=calls.at(-1).args;
 check(!('token' in first)&&first.scope.peer==='A'&&first.scope.categories.join()==='photo,cover','preview scope');
 check(!button('确认清理').disabled&&text().includes('将清理 2 个引用，预计释放 50 B，跳过 1 个忙碌引用')&&!text().includes(issued.token),'preview amounts');
 click('取消');await tick();check(calls.length===2&&!button('确认清理'),'cancel wrote');done('filter, preview, cancel');
 await preview();select('');check(!button('确认清理'),'peer change kept plan');
 await preview();check(calls.at(-1).args.scope.peer===null,'all peers');
 toggle('视频封面');check(!button('确认清理'),'category change kept plan');
 await preview();click('刷新占用');await wait(()=>idle()&&!button('确认清理'),'refresh clears plan');
 check(!calls.some(c=>'token' in c.args),'unconfirmed submission');done('scope invalidation');
 select('B');
 onPreview=()=>({busy:2,count:0,bytes:0});await preview();
 const busyScope=calls.at(-1).args.scope;
 check(button('确认清理').disabled&&text().includes('跳过 2 个忙碌引用')&&busyScope.peer==='B'&&busyScope.categories.join()==='photo','busy-only plan');
 click('取消');await tick();onPreview=()=>{throw Error('模拟预览拒绝')};click('预览清理');
 await wait(()=>text().includes('模拟预览拒绝')&&!button('确认清理'),'preview denied');done('busy-only and preview denied');
 onPreview=null;select('A');toggle('视频封面');
 onConfirm=()=>{throw Error('模拟引用已变化')};await preview();click('确认清理');
 await wait(()=>text().includes('模拟引用已变化')&&idle(),'expired');
 check(!button('确认清理')&&calls.at(-1).cmd==='preview_usage','expired confirmation reused');done('stale token');
 let release;
 onConfirm=()=>new Promise(resolve=>{release=resolve});await preview();const n=calls.length;
 const confirm=button('确认清理');confirm.click();confirm.click();await wait(()=>release&&text().includes('正在清理'),'confirmation pending');
 check(calls.length===n+1&&all('button,input,select').every(el=>el.disabled),'concurrent confirm');
 usage={...usage,total:85,common:0,managed:25,playback:60,index_payload:50,index_shared:10,
  rows:[rows[0],rows[2],row('B','photo',20),rows[4],rows[5]]};
 release({count:2,bytes:50,busy:1});await wait(()=>text().includes('已清理 2 个引用，释放 50 B')&&text().includes('总占用 85 B'),'readback');
 check(calls.length===n+2&&calls.at(-1).cmd==='preview_usage'&&all('tbody tr').length===1,'cleanup refresh');
 toggle('图片预览');toggle('视频封面');select('');
 check(all('tbody tr').length===5&&text().includes('当前预览独占小计 25 B')&&text().includes('资源索引（只读）')&&
  text().includes('播放缓存（只读）')&&text().includes('查重索引（只读）'),'retained');
 done('one confirm, 85 B retained');
 usage.warning=true;click('刷新占用');await wait(()=>text().includes('接近安全预留'),'warning');
 usage.blocked=true;click('刷新占用');await wait(()=>text().includes('已暂停该卷新增写入'),'blocked');
 check(text().includes('默认 5 GiB')&&!text().includes('接近安全预留'),'reserve');done('warning then blocked');
 for(const bad of ['  ','D:/fixture',usage.directory]){edit(bad);check(button('迁移缓存').disabled,'bad parent')}
 edit(' F:/synthetic ');onMove=()=>{throw Error('模拟目标卷空间不足')};click('迁移缓存');
 await wait(()=>idle()&&text().includes('模拟目标卷空间不足'),'migration failure');
 check(text().includes(usage.directory)&&input().value.trim()==='F:/synthetic'&&calls.at(-2).args.directory==='F:/synthetic'&&calls.at(-1).cmd==='preview_usage','original lost');
 done('migration failure');
 let move;onMove=()=>new Promise(resolve=>{move=resolve});click('迁移缓存');
 await wait(()=>move&&text().includes('正在复制并校验缓存'),'pending migration');
 check(all('button,input,select').every(el=>el.disabled),'migration mutex');
 usage={...usage,directory:'F:/synthetic/new',blocked:false,warning:false};move();
 await wait(()=>text().includes(usage.directory)&&text().includes('原副本已保留'),'migration refresh');
 const migrateCall=calls.at(-2);
 check(migrateCall.cmd==='preview_migrate'&&Object.keys(migrateCall.args).sort().join()==='account,directory,root'&&migrateCall.args.directory==='F:/synthetic','migration args');
 check(!input().value&&!$('.ps-space')&&calls.every(c=>c.args.root==='D:/fixture'&&c.args.account==='a'),'download context changed');done('migration success');
 onRead=()=>{throw Error('模拟统计拒绝')};click('刷新占用');await wait(()=>text().includes('模拟统计拒绝'),'usage failure');
 check(!$('table')&&!input(),'stale actions');
 onRead=()=>({...usage,total:0,common:0,managed:0,playback:0,index_payload:0,index_shared:0,rows:[]});click('刷新占用');
 await wait(()=>text().includes('暂无匹配')&&button('预览清理').disabled,'empty');done('read denied and empty retry');
 onRead=null;click('刷新占用');await wait(()=>all('tbody tr').length===5,'restore');
 toggle('图片预览');let late;onPreview=()=>new Promise(resolve=>{late=resolve});click('预览清理');await wait(()=>late,'late preview');
 render('b');await wait(()=>calls.at(-1).args.account==='b'&&idle(),'other account');
 late({count:8,bytes:40,busy:0});await tick();check(!button('确认清理')&&!$('input:checked'),'late account response');done('account reset');
 onPreview=null;toggle('视频封面');await preview();render('b','R:/synthetic');
 await wait(()=>calls.at(-1).args.root==='R:/synthetic'&&idle(),'other root');
 check(!button('确认清理')&&!$('input:checked'),'root retained scope');done('root reset');
 let finish;onMove=()=>new Promise(resolve=>{finish=resolve});edit('G:/synthetic');click('迁移缓存');await wait(()=>finish,'unmount');
 const before=calls.length;app.unmount();finish();await tick();await tick();
 check(calls.length===before&&!text()&&!invalid.length,`unexpected IPC: ${invalid}`);done('unmount, no stray IPC');
 check(calls.filter(c=>c.cmd==='preview_cleanup').every(c=>c.args.scope.categories.every(kind=>cleanupKinds.has(kind))),'unsafe cleanup emitted');
 return {trace,chromium:navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0],ipc:calls.map(c=>c.cmd==='preview_usage'?'R':c.cmd==='preview_migrate'?'M':c.args.token?'C':'P').join('')};
}

const exe=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe',
 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium','/usr/bin/google-chrome'].find(p=>p&&existsSync(p));
assert(exe,'Set CHROMIUM_PATH to a Chromium executable');
const entry=`import React from 'react';import {createRoot} from 'react-dom/client';
import '/src/App.css';import '/src/Groups.css';import PreviewSettings from '/src/PreviewSettings.tsx';
const trace=[],report=result=>fetch('/result',{method:'POST',body:JSON.stringify(result)});
(${exercise.toString()})(React,createRoot,PreviewSettings,trace).then(report,e=>report({error:e.message,trace}));`;
const bundle=await build({configFile:false,publicDir:false,logLevel:'error',build:{write:false,rolldownOptions:{input:'fixture'}},
 plugins:[{name:'fixture',resolveId:id=>id==='fixture'?'\0fixture':null,load:id=>id==='\0fixture'?entry:null}]});
const js=bundle.output.find(f=>f.type==='chunk'&&f.isEntry).code;
const css=bundle.output.find(f=>f.fileName.endsWith('.css')).source;
const result=Promise.withResolvers();
const server=createServer(async(req,res)=>{
 if(req.url==='/result'&&req.method==='POST'){
  let data='';for await(const chunk of req)data+=chunk;
  res.end();result.resolve(data);return;
 }
 if(req.url==='/fixture.js'){res.setHeader('Content-Type','text/javascript');res.end(js);return}
 if(req.url!=='/'){res.writeHead(404);res.end();return}
 res.setHeader('Content-Type','text/html; charset=utf-8');
 res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'unsafe-inline'");
 res.end(`<!doctype html><style>${css}</style><div class="desk"><div class="settings-stack"><section id="root"></section></div></div><script type="module" src="/fixture.js"></script>`);
});
const profile=mkdtempSync(join(process.env.PI_SCRATCH_DIR||tmpdir(),'preview-ui-'));
let browser,timer;
try{
 server.listen(0,'127.0.0.1');await once(server,'listening');
 browser=spawn(exe,['--headless=new','--no-first-run','--disable-extensions','--disable-background-networking','--disable-sync','--no-proxy-server',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',`--user-data-dir=${profile}`,`http://127.0.0.1:${server.address().port}/`],{stdio:'ignore'});
 browser.once('error',result.reject);browser.once('exit',()=>result.reject(Error('browser exited')));
 timer=setTimeout(()=>result.reject(Error('browser timeout')),20000);
 const report=JSON.parse(await result.promise);
 console.log(JSON.stringify(report));assert(!report.error,report.error);assert.equal(report.trace.length,15);
 console.log('PASS preview settings: 15/15');
 for(const step of report.trace) console.log('UI_ASSERT '+step.split(' @')[0]);
}finally{
 clearTimeout(timer);server.close();server.closeAllConnections();
 if(browser?.pid&&browser.exitCode===null&&browser.signalCode===null){const done=once(browser,'exit');browser.kill();await done}
 rmSync(profile,{recursive:true,force:true,maxRetries:8});
}
