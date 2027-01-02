// Offline component test: bundle real React + panel, run in a disposable local browser profile.
import {build} from 'vite';
import {existsSync,mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {promisify} from 'node:util';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
process.chdir(fileURLToPath(new URL('../',import.meta.url)));
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';

function exercise(React,createRoot,flushSync,VersionPanel,quality) {
  const check=(value,name)=>{if(!value)throw Error(name); document.body.append(Object.assign(document.createElement('output'),{textContent:name}))};
  const row={line:1,peer:'-10',message_id:1,kind:'video',media_id:'new',catalog:{versions:3,version:'new',remote:'replaced',item:0,local:'none'}};
  const edition=(version,list)=>({version,created:12345,row:{...row,catalog:undefined,media_id:version,variants:list.map(([media_id])=>({media_id,width:1280,height:720,size:3}))},qualities:list.map(([source,localId])=>({source,localId,quality:'720p',local:localId?'available':'none'}))});
  row.catalog.history=[edition('new',[['new']]),edition('lo',[['lo',2],['hi',3]]),edition('expired',[['expired']])];
  const actions=[];
  const root=createRoot(document.querySelector('main'));
  const render=r=>flushSync(()=>root.render(React.createElement(VersionPanel,{row:r,onPlay:x=>actions.push(['play',x]),onLocate:x=>actions.push(['locate',x])})));
  const buttons=()=>Array.from(document.querySelectorAll('button'));
  const click=text=>flushSync(()=>buttons().find(b=>b.textContent.includes(text)).click());
  render({...row,catalog:{versions:1}});check(!buttons().length,'single hidden');
  render(row);click('已替换 · 版本 3');check(document.querySelectorAll('dialog[open]').length===1 && document.querySelectorAll('time').length===3,'one card three versions');
  click('版本 1');check(document.querySelector('[role=status]').textContent.includes('旧版远端已替换')&&!buttons().some(b=>/播放|定位/.test(b.textContent)),'no remote fallback');
  click('版本 2');const select=document.querySelector('select');flushSync(()=>{select.value='hi';select.dispatchEvent(new Event('change',{bubbles:true}))});click('本地播放');
  const played=actions[0][1];check(played.catalog.historical && played.catalog.version==='lo' && played.catalog.sources[0]==='hi' && played.media_id==='hi' && quality.playVariant(played).media_id==='hi' && played.downloadBlocked,'play pinned old hi');
  click('已替换');click('版本 2');click('定位文件');check(actions[1][0]==='locate' && actions[1][1].localId===2,'locate exact receipt');
  check(!quality.manualPlayback() && quality.forDownload(row).media_id==='new' && actions.length===2,'no automatic or playback preference changes');
  if(window.planF) {
    const {swapped,added,id}=window.planF;
    render(swapped);click('已替换 · 版本 2');
    const options=()=>Array.from(document.querySelectorAll('dialog[open] option'));
    check(options().length===1 && options()[0].text.includes('360p'),'swap one source');
    render(added);
    check(document.querySelectorAll('dialog[open] time').length===2 && options().length===2 &&
      options().some(o=>o.value==='hi' && o.text.includes('720p')) && options().every(o=>o.text.includes('未下载')),'two versions add only 720p');
    click('版本 1');click('本地播放');
    const [action,old]=actions[2];
    check(action==='play' && old.catalog.historical && old.catalog.version==='lo' && old.localId===id &&
      old.media_id==='lo' && quality.playVariant(old).media_id==='lo' && old.downloadBlocked,'old lease '+old.localId);
  }
}
// Decode only the verified lease bytes selected by VersionPanel. The existing
// loopback decoder checks two frame colors, seek, ended and external requests.
async function decodeLease({id,bytes}) {
  const data=Buffer.from(bytes);
  const server=createServer((req,res)=>{
    if(req.url==='/') return res.writeHead(200,{'Content-Type':'text/html'}).end('<!doctype html><body>');
    if(req.url!==`/${id}`) return res.writeHead(404).end();
    const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range??'');
    const start=range?Number(range[1]):0;
    const end=range?.[2]?Math.min(Number(range[2]),data.length-1):data.length-1;
    if(start>end) return res.writeHead(416).end();
    if(range) res.setHeader('Content-Range',`bytes ${start}-${end}/${data.length}`);
    res.writeHead(range?206:200,{'Content-Type':'video/webm','Accept-Ranges':'bytes',
      'Content-Length':end-start+1}).end(data.subarray(start,end+1));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const {stdout}=await promisify(execFile)(process.execPath,['scripts/check-t1d-a2-local-playback.mjs',
      'decode',`http://127.0.0.1:${server.address().port}`,String(id)],{timeout:45000});
    assert.match(stdout,/DECODED /);
    console.log(stdout.trim());
  } finally {server.close()}
}
const plan=process.argv[2]==='--plan-f'?JSON.parse(readFileSync(process.argv[3],'utf8')):null;
const scratch=process.env.PI_SCRATCH_DIR;
  const browser=[process.env.T1D_CHROME,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].filter(Boolean).find(existsSync);
assert(scratch && browser,'PI_SCRATCH_DIR and local Chromium required');
const dir=mkdtempSync(join(scratch,'versions-'));
try {
  const entry=resolve('src/versions-test-entry.js').replaceAll(String.fromCharCode(92),'/');
  const bundle=await build({configFile:false,define:{'process.env.NODE_ENV':JSON.stringify('production')},oxc:{jsx:{runtime:'automatic'}},logLevel:'error',plugins:[{name:'fixture',resolveId(id){if(id.endsWith('versions-test-entry.js'))return entry},load(id){if(id.endsWith('versions-test-entry.js'))return `import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import {VersionPanel} from './VersionPanel';import * as quality from './quality';window.onerror=msg=>document.body.append(String(msg));try {(${exercise})(React,createRoot,flushSync,VersionPanel,quality)} catch(e) {document.body.append('ERROR '+e.message)}`}}],build:{write:false,lib:{entry,formats:['iife'],name:'VersionsTest'}}});
  const files=(Array.isArray(bundle)?bundle[0]:bundle).output;
  const html=join(dir,'index.html');
  writeFileSync(html,`<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline'"><style>${files.find(f=>f.fileName.endsWith('.css')).source}</style><main></main><script>window.onerror=msg=>document.body.append(String(msg))</script><script>${files.find(f=>f.type==='chunk').code.replaceAll('</script','<'+String.fromCharCode(92)+'/script')}</script>`);
  if(plan) {
    const {swapped,added,id}=plan;
    const input=JSON.stringify({swapped,added,id}).replaceAll('<','\\u003c');
    writeFileSync(html,readFileSync(html,'utf8').replace('<main></main>',()=>`<main></main><script>window.planF=${input}</script>`));
  }
  const res=spawnSync(browser,['--headless','--disable-background-networking','--disable-sync','--no-first-run','--disable-extensions','--disable-gpu','--host-resolver-rules=MAP * ~NOTFOUND',`--user-data-dir=${join(dir,'browser')}`,'--dump-dom',pathToFileURL(html).href],{encoding:'utf8',timeout:30000,maxBuffer:8000000});
  assert.equal(res.status,0,`browser failed: ${res.error?.message ?? res.signal ?? res.status}; ${res.stderr?.slice(-1000)}`);
  const results=[...res.stdout.matchAll(/<output>([a-z0-9 ]+)<\/output>/g)];
  for(const [,name] of results)console.log('UI_ASSERT '+name);
  assert.equal(results.length,plan?9:6,res.stdout.replace(/<script>[\s\S]*?<\/script>/g,'').slice(-400));
  if(plan) {
    assert.equal(results.at(-1)[1],`old lease ${plan.id}`);
    await decodeLease(plan);
  }
} finally {rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:200})}
