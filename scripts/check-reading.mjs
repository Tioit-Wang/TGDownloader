// In-memory Vite build; Chromium receives only a synthetic page via CDP pipe.
import {build} from 'vite';
import {spawn} from 'node:child_process';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {join,resolve} from 'node:path';
import {once} from 'node:events';
const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if(!exe||!process.env.PI_SCRATCH_DIR)throw Error('Missing isolated browser');
const work=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'reading-'));
let browser,exit,id=0,buffer='';
const pending=new Map();
function send(method,params={},sessionId){
 const key=++id;
 return new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error(`timeout ${method}`)),method==='Runtime.evaluate'?60000:30000);
  pending.set(key,msg=>{clearTimeout(timer);if(msg.error)reject(Error(method));else resolve(msg.result)});
  browser.stdio[3].write(JSON.stringify({id:key,method,params,sessionId})+'\0');
 });
}
try{
 const result=await build({configFile:false,envFile:false,cacheDir:join(work,'vite'),logLevel:'error',build:{write:false,outDir:work,emptyOutDir:false,minify:false,cssCodeSplit:false,rollupOptions:{input:resolve('scripts/reading-fixture.mjs'),output:{format:'iife',inlineDynamicImports:true}}}});
 const js=result.output.find(o=>o.type==='chunk').code;
 const css=result.output.find(o=>o.fileName.endsWith('.css')).source;
 browser=spawn(exe,['--headless=new','--disable-background-networking','--disable-sync','--no-first-run','--disable-extensions','--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND','--remote-debugging-pipe','--window-size=1400,980',`--user-data-dir=${work}`,'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
 exit=once(browser,'exit');
 browser.stdio[4].setEncoding('utf8');browser.stdio[4].on('data',text=>{
  const messages=(buffer+text).split('\0');buffer=messages.pop();
  for(const line of messages){const msg=JSON.parse(line);pending.get(msg.id)?.(msg);pending.delete(msg.id)}
 });
 const {targetId}=await send('Target.createTarget',{url:'about:blank'});
 const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});
 // A file origin enables real preference persistence, unlike opaque about:blank.
 const page=join(work,'reading.html');
 writeFileSync(page,'<!doctype html><html><head></head><body></body></html>');
 await send('Page.navigate',{url:pathToFileURL(page).href},sessionId);
 const evaluate=async expression=>{
  const {result,exceptionDetails}=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture:true},sessionId);
  if(exceptionDetails)throw Error(exceptionDetails.exception?.description?.slice(0,160)??'page exception');
  return result.value;
 };
 await evaluate(`document.head.innerHTML='<meta http-equiv="Content-Security-Policy" content="default-src \\'none\\'; style-src \\'unsafe-inline\\'; img-src data: blob:"><style></style>';document.querySelector('style').textContent=${JSON.stringify(css)};document.body.innerHTML='<div id="root"></div>';void 0`);
 await evaluate(js);
 const {trace,error}=await evaluate(`window.exerciseReading(${process.argv.includes('--history-top')})`);
 for(const fact of trace)console.log('UI_ASSERT '+JSON.stringify(fact));
 if(error){console.log('FIXTURE '+error);process.exitCode=1}
}finally{
 if(browser&&browser.exitCode===null){browser.stdio[3].write(JSON.stringify({id:++id,method:'Browser.close'})+'\0');const kill=setTimeout(()=>browser.kill(),3000);await exit;clearTimeout(kill)}
 rmSync(work,{recursive:true,force:true,maxRetries:10,retryDelay:150});
}
