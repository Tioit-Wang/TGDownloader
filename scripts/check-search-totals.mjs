// From repository root: node scripts/check-search-totals.mjs (Node 22, PI_SCRATCH_DIR, installed Chromium).
import {build, version} from 'vite';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const exe = ['C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if (!exe || !process.env.PI_SCRATCH_DIR) throw Error('Local Chromium and PI_SCRATCH_DIR required');
const modes = ['C1', 'C2', 'C3', 'C4'];
const hash = data => createHash('sha256').update(data).digest('hex');
const entry = join(process.cwd(), 'scripts/search-totals-entry.js').replaceAll('\\', '/');
const source = `
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import ResourceSearch from '../src/ResourceSearch.tsx';
import {MediaContext} from '../src/mediaContext.ts';
import {desktop} from '../src/desktop.ts';
window.exercise = ${exercise.toString()};`;
// In-memory bundle, no dev server. Chromium receives the document via CDP, not HTTP.
const bundle = await build({configFile:false, envFile:false, publicDir:false, logLevel:'error',
  define:{'process.env.NODE_ENV':'"production"'},
  plugins:[{name:'search-totals', resolveId(id){if(id.replaceAll('\\','/')===entry)return entry;}, load(id){if(id===entry)return source;}}],
  build:{write:false, minify:false, lib:{entry, formats:['iife'], name:'Totals'}}});
const output = [bundle].flat().flatMap(b=>b.output);
const js = output.find(o=>o.type==='chunk' && o.isEntry).code;
const css = output.filter(o=>o.fileName.endsWith('.css')).map(o=>o.source).join('\n');
console.log('BUILD', process.platform, process.arch, process.version, 'Vite', version,
  'JS+CSS sha256', hash(js+'\0'+css), 'script', hash(readFileSync(new URL(import.meta.url))));
const profile = mkdtempSync(join(process.env.PI_SCRATCH_DIR,'search-totals-'));
let browser, exited, ws, id=0;
const pending = new Map(), errors=[];
const send = (method, params={}) => new Promise((resolve,reject)=>{
  const key=++id;
  const timer=setTimeout(()=>reject(Error('timeout: '+method)),30000);
  pending.set(key, msg=>{
    clearTimeout(timer);
    if(msg.error)reject(Error(method)); else resolve(msg.result);
  });
  ws.send(JSON.stringify({id:key, method, params}));
});
try {
  browser=spawn(exe,['--headless=new','--disable-background-networking','--disable-sync','--no-first-run',
    '--disable-extensions','--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND',
    '--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'});
  exited=once(browser,'exit');
  const portFile=join(profile,'DevToolsActivePort');
  for(let n=0;!existsSync(portFile);n++){
    if(n>=200||browser.exitCode!==null)throw Error('Chromium startup');
    await delay(100);
  }
  const port=Number(readFileSync(portFile,'utf8').split('\n')[0]);
  const pages=await (await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(5000)})).json();
  ws=new WebSocket(pages.find(p=>p.type==='page'&&p.url==='about:blank').webSocketDebuggerUrl);
  await once(ws,'open');
  const url='https://totals.invalid/';
  const body=Buffer.from(`<meta charset=utf-8><link rel=icon href="data:,"><style>${css}</style><div id=root></div>`).toString('base64');
  let loaded=false, served=false;
  ws.onmessage=({data})=>{
    const msg=JSON.parse(data);
    if(msg.id){pending.get(msg.id)?.(msg);pending.delete(msg.id);return;}
    if(msg.method==='Page.loadEventFired')loaded=true;
    if(msg.method==='Runtime.exceptionThrown'||msg.method==='Page.downloadWillBegin')errors.push(msg.method);
    if(msg.method==='Fetch.requestPaused'){
      const {requestId,request,resourceType}=msg.params;
      const doc=!served&&request.url===url&&resourceType==='Document';
      if(doc)served=true; else errors.push('forbidden-request');
      void (doc?send('Fetch.fulfillRequest',{requestId,responseCode:200,body,responseHeaders:[
        {name:'Content-Type',value:'text/html; charset=utf-8'},
        {name:'Content-Security-Policy',value:"default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:"}
      ]}):send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'})).catch(()=>errors.push('interception'));
    }
  };
  console.log('FIXTURE',(await send('Browser.getVersion')).product);
  await send('Page.enable'); await send('Runtime.enable');
  await send('Browser.setDownloadBehavior',{behavior:'deny'});
  await send('Fetch.enable',{patterns:[{urlPattern:'*'}]});
  await send('Page.navigate',{url});
  for(let n=0;!loaded;n++){if(n>=200)throw Error('document timeout');await delay(50);}
  const boot=await send('Runtime.evaluate',{expression:js});
  if(boot.exceptionDetails)errors.push('bundle-'+boot.exceptionDetails.exception?.className);
  for(const mode of modes){
    const {result}=await send('Runtime.evaluate',{expression:`window.exercise('${mode}')`,awaitPromise:true,returnByValue:true});
    const observed=result.value??{failures:['evaluation']};
    observed.failures.push(...errors);
    console.log('UI_ASSERT',JSON.stringify({mode,...observed}));
    if(observed.failures.length)process.exitCode=1;
  }
} finally {
  if(ws?.readyState===WebSocket.OPEN){ws.send(JSON.stringify({id:++id,method:'Browser.close'}));ws.close();}
  if(browser?.pid&&browser.exitCode===null){
    const fallback=setTimeout(()=>browser.kill(),3000);
    await exited; clearTimeout(fallback);
  }
  rmSync(profile,{recursive:true,force:true,maxRetries:10,retryDelay:150});
  console.log('FIXTURE cleanup complete');
}

async function exercise(mode){
  const failures=[], trace=[], calls=[], prefs=new Map();
  const check=(ok,name)=>{if(!ok)failures.push(name);};
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const wait=async fn=>{for(let n=0;n<160;n++){if(fn())return;await sleep(25);}throw Error('timeout');};
  const select=label=>document.querySelector(`[aria-label="${label}"]`);
  const change=(label,value)=>{
    const control=select(label);
    control.value=value; control.dispatchEvent(new Event('change',{bubbles:true}));
  };
  const status=()=>document.querySelector('.resource-search > p[role=status]')?.innerText??'';
  const forbidden=()=>failures.push('media-or-download');
  const media={scope:mode,proxy:'',favorite:()=>false,progress:()=>0,position:()=>0,local:()=>false,
    toggle:forbidden,hover:forbidden,open:forbidden,download:forbidden};
  const root=createRoot(document.getElementById('root'));
  const mount=key=>root.render(h(MediaContext.Provider,{value:media},h(ResourceSearch,{
    key,account:'1',root:'fixture',currentPeer:'-2',text:'blue',onLocate:forbidden,
    query:q=>desktop.search('1','fixture',q),preferences:(p,s)=>desktop.preferences('1','fixture',p,s)})));
  const stages=mode==='C1'?[[false,null],[false,200],[true,183]]:[[false,0],[true,0],[true,null]];
  let release, returned=false;
  window.__TAURI_INTERNALS__={invoke:async(cmd,args)=>{
    if(!['catalog_preferences','catalog_search'].includes(cmd)){failures.push('forbidden-ipc');throw Error('IPC');}
    check(args.account==='1'&&args.root==='fixture','identity');
    if(cmd==='catalog_preferences'){
      if(args.settings)prefs.set(args.peer,args.settings);
      return prefs.get(args.peer)??{category:'all',sort:'newest',filenameOnly:false};
    }
    const q=args.query;
    calls.push(q);
    check(q.text==='blue'&&!q.includeRemoved&&!q.after,'query-boundary');
    const stale=mode==='C3'&&!q.peer;
    if(stale){await new Promise(resolve=>{release=resolve;});returned=true;}
    const [complete,total]=mode==='C1'||mode==='C2'?stages[calls.length-1]:stale?[true,999]:mode==='C3'?[false,null]:[true,37];
    const rows=(mode==='C2'?[]:['video','image']).map((kind,i)=>({peer:q.peer??'-1',message_id:42+i,line:i+1,
      sourceTitle:'fixture',removed:false,kind,size:10,name:`${stale?'stale':'blue'}${i}.${i?'jpg':'mp4'}`,
      media_id:`document:${42+i}`,downloadBlocked:'local only',
      catalog:{version:`document:${42+i}`,item:0,versions:1,remote:'normal',local:'none',sources:[]}}))
      .filter(row=>q.category==='all'||row.kind===q.category);
    const n=mode==='C2'?0:1;
    return {rows,matched:rows.length,counts:{all:2*n,media:2*n,video:n,image:n},after:null,complete,total};
  }};
  document.addEventListener('securitypolicyviolation',forbidden);
  async function observe(index,matched,label,complete){
    await wait(()=>calls.length>=index&&status().includes('本地命中'));
    const actual=status(); trace.push(actual);
    check(actual===`本地命中 ${matched} 项 · 范围内资源${label}${complete?'':' · 尚未收全，仅显示已收录资源'}`,'status-'+index);
    check(!/[%％]/.test(actual),'percent');
    check((select('定位资源来源')?.options.length??1)-1===matched,'rows');
  }
  try {
    if(mode==='C1'||mode==='C2'){
      for(const [i,[complete,total]] of stages.entries()){
        mount(i);
        await observe(i+1,mode==='C1'?2:0,total===null?'总量统计中':`共${complete?'':'约'} ${total} 项`,complete);
      }
      check(calls.length===3&&new Set(calls.map(q=>JSON.stringify(q))).size===1,'same-query');
    }else{
      mount(0);
      if(mode==='C3')await wait(()=>release);else await wait(()=>select('资源分类'));
      const before=select('资源排序');
      change('搜索范围','current');
      await wait(()=>select('资源排序')&&select('资源排序')!==before);
      if(mode==='C3'){
        change('资源排序','oldest');
        await observe(2,2,'总量统计中',false);
        release(); await wait(()=>returned); await sleep(250);
        trace.push(status());
        check(status()===trace[0]&&!select('定位资源来源').textContent.includes('stale'),'late-response');
        check(calls.length===2&&calls[1].peer==='-2'&&calls[1].sort==='oldest'&&prefs.get('-2')?.sort==='oldest'&&!prefs.has(null),'peer-sort');
      }else{
        await observe(1,2,'共 37 项',true);
        change('资源分类','video'); await observe(2,1,'共 37 项',true);
        change('资源分类','archive'); await observe(3,0,'共 37 项',true);
        check(calls.every(q=>q.peer==='-2')&&calls.map(q=>q.category).join()==='all,video,archive','filter');
      }
    }
  }catch(e){failures.push(e.message==='timeout'?'timeout':e.name);}
  finally{root.unmount();document.removeEventListener('securitypolicyviolation',forbidden);}
  return {trace,queries:calls.map(q=>[q.peer??'all',q.category,q.sort]),failures};
}
