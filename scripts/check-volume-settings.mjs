// Offline React interaction test: bundle only the component and a synthetic desktop.volume.
import {build} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';

async function fixture(React,createRoot,VolumeSettings,desktop){
 const root=createRoot(document.getElementById('root'));
 const calls=[],events=[],passed=[];
 const check=(value,label)=>{if(!value)throw Error(label)};
 const delay=()=>new Promise(resolve=>setTimeout(resolve,20));
 const wait=async (condition,label)=>{
  for(let i=0;i<150;i++){if(condition())return;await delay()}
  throw Error(`timeout: ${label}; ${document.body.innerText}`);
 };
 const $=s=>document.querySelector(s);
 const edit=value=>{
  const input=$('input');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,value);
  input.dispatchEvent(new Event('input',{bubbles:true}));
 };
 const render=(path,visible)=>root.render(React.createElement(VolumeSettings,{path,visible,onStatus:s=>events.push(s)}));
 const save=()=>$('form button');
 const refresh=()=>$('button[type=button]').click();
 const state=()=>$('[role=status]')?.dataset.state;
 const body=()=>document.body.innerText;
 let reserve=5,free=12,committed=1,override;
 const snapshot=()=>({reserveGib:reserve,status:{free:free*2**30,committed:committed*2**30,reserve:reserve*2**30,
  requested:0,allowed:free>reserve,warning:free>reserve&&free-committed<=reserve+1,reason:free<=reserve?'space':null},error:null});
 desktop.volume=async value=>{
  calls.push(value??'read');
  if(override){const fn=override;override=null;return fn()}
  if(value!==undefined)reserve=value;
  return snapshot();
 };
 render('A',false);
 await wait(()=>events.length===1,'hidden read');
 render('A',false);await delay();
 check(calls.length===1&&calls[0]==='read'&&!body(),'hidden callback loop');
 render('A',true);
 await wait(()=>events.length===2&&body().includes('还能写入 6.00 GiB'),'visible refresh');
 check($('input').value==='5'&&state()==='ok'&&save().disabled,'default');passed.push('hidden+visible');
 for(const bad of ['','0','-1','8193','1.5','1e2','abc']){
  edit(bad);$('form').requestSubmit();
  check(save().disabled&&$('[role=alert]')&&calls.length===2,`invalid ${bad}`);
 }
 passed.push('invalid×7');
 for(const value of [1,8192,5]){
  edit(String(value));save().click();
  await wait(()=>body().includes('预留已保存')&&save().disabled&&events.at(-1).reserveGib===value,`save ${value}`);
  check(calls.at(-1)===value,'numeric IPC');
 }
 passed.push('save-boundaries');
 free=6;committed=0;edit('7');refresh();
 await wait(()=>state()==='warning'&&body().includes('空间预警'),'warning');
 check(events.at(-1).status.warning&&$('input').value==='7','draft or callback lost');passed.push('warning+draft');
 free=5;refresh();await wait(()=>state()==='blocked'&&body().includes('暂停'),'blocked');
 check(!events.at(-1).status.allowed&&body().includes('还能写入 0.00 GiB'),'blocked status');passed.push('blocked');
 override=()=>({reserveGib:5,status:null,error:'模拟目录失效'});refresh();
 await wait(()=>state()==='unknown'&&body().includes('模拟目录失效'),'unknown');
 check(events.at(-1).status===null&&!body().includes('当前卷可用'),'stale space');passed.push('unknown');
 override=()=>{throw Error('模拟写错')};save().click();
 await wait(()=>body().includes('保存失败')&&body().includes('模拟写错'),'write failure');
 check(reserve===5&&!save().disabled&&$('input').value==='7'&&!events.at(-1).status,'failed write');
 free=16;save().click();await wait(()=>state()==='ok'&&reserve===7,'retry');passed.push('write-error+retry');
 override=()=>{throw Error('模拟读错')};refresh();
 await wait(()=>state()==='unknown'&&body().includes('读取失败'),'read failure');
 check(events.at(-1).error.includes('模拟读错')&&!body().includes('空间充足'),'failed read');passed.push('read-error');
 let late;
 override=()=>new Promise(resolve=>{late=resolve});refresh();await wait(()=>late,'pending');
 const count=events.length;
 render('B',false);await wait(()=>events.length===count+1,'hidden path change');
 check(events.at(-1).reserveGib===7,'persisted reread');
 late({reserveGib:9,status:null,error:'stale'});await delay();
 check(events.length===count+1&&$('input').value==='7','late path');passed.push('late-path');
 let reject;
 override=()=>new Promise((_,no)=>{reject=no});render('B',true);await wait(()=>reject,'pending unmount');
 root.unmount();reject(Error('late'));await delay();
 check(events.length===count+1,'late unmount');passed.push('late-unmount');
 return {passed,calls,events:events.length};
}

const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
assert(exe,'Chrome or Edge required');
const entry=`import React from 'react';import {createRoot} from 'react-dom/client';
import {VolumeSettings} from '/src/VolumeSettings.tsx';import {desktop} from '/src/desktop.ts';
const report=result=>fetch('/result',{method:'POST',body:JSON.stringify(result)});
(${fixture.toString()})(React,createRoot,VolumeSettings,desktop).then(report,e=>report({error:e.message}));`;
const bundle=await build({configFile:false,publicDir:false,logLevel:'error',build:{write:false,rolldownOptions:{input:'volume-fixture'}},
 plugins:[{name:'volume-fixture',resolveId:id=>id==='volume-fixture'?'\0volume-fixture':null,load:id=>id==='\0volume-fixture'?entry:null}]});
const js=bundle.output.find(f=>f.type==='chunk'&&f.isEntry).code;
const css=bundle.output.find(f=>f.fileName.endsWith('.css')).source;
const result=Promise.withResolvers();
const server=createServer(async(req,res)=>{
 if(req.url==='/result'&&req.method==='POST'){
  let data='';for await(const chunk of req)data+=chunk;
  res.end();result.resolve(data);return;
 }
 if(req.url==='/test.js'){res.setHeader('Content-Type','text/javascript');res.end(js);return}
 if(req.url!=='/'){res.writeHead(404);res.end();return}
 res.setHeader('Content-Type','text/html; charset=utf-8');
 res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'unsafe-inline'");
 res.end(`<style>${css}</style><div id="root"></div><script type="module" src="/test.js"></script>`);
});
const profile=mkdtempSync(join(process.env.PI_SCRATCH_DIR||tmpdir(),'volume-ui-'));
let browser,timer;
try{
 server.listen(0,'127.0.0.1');await once(server,'listening');
 browser=spawn(exe,['--headless=new','--no-first-run','--disable-extensions','--disable-background-networking','--disable-sync',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',`--user-data-dir=${profile}`,`http://127.0.0.1:${server.address().port}/`],{stdio:'ignore'});
 browser.once('error',result.reject);browser.once('exit',()=>result.reject(Error('browser exited')));
 timer=setTimeout(()=>result.reject(Error('browser timeout')),20000);
 const report=JSON.parse(await result.promise);
 assert(!report.error,report.error);assert.equal(report.passed.length,10);
 console.log('PASS volume UI',JSON.stringify(report));
}finally{
 clearTimeout(timer);server.close();server.closeAllConnections();
 if(browser?.pid&&browser.exitCode===null&&browser.signalCode===null){const done=once(browser,'exit');browser.kill();await done}
 rmSync(profile,{recursive:true,force:true,maxRetries:8});
}
