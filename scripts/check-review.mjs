// Local, network-free Vite bundle; run Chromium in a fresh scratch profile.
import {build,version} from 'vite';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,writeFileSync,rmSync,copyFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if(!exe||!process.env.PI_SCRATCH_DIR)throw Error('Local Chromium and scratch required');
const work=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'review-'));
try {
  const bundle=await build({configFile:false,envFile:false,define:{'process.env.NODE_ENV':'"production"'},publicDir:false,cacheDir:join(work,'vite'),logLevel:'silent',build:{write:false,lib:{entry:'scripts/review-fixture.mjs',formats:['iife'],name:'Test'}}});
  const out=(Array.isArray(bundle)?bundle[0]:bundle).output;
  const js=out.find(x=>x.type==='chunk').code,css=out.find(x=>x.fileName.endsWith('.css')).source;
  const file=join(work,'test.html');
  writeFileSync(file,`<!doctype html><html lang="zh"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; media-src blob:"><style>${css}body{padding:20px}#root{max-width:920px;margin:auto}</style>合成界面 · 离线模拟<div id="root"></div><script>${js.replaceAll('</script','<\\/script')}</script></html>`);
  const launch=(...args)=>execFileSync(exe,['--headless=new','--disable-background-networking','--disable-sync','--no-first-run','--disable-extensions','--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND','--window-size=1000,930',`--user-data-dir=${join(work,'profile')}`,'--virtual-time-budget=5000',...args],{encoding:'utf8',timeout:30000,maxBuffer:8<<20,stdio:['ignore','pipe','ignore']});
  const url=pathToFileURL(file).href;
  const output=launch('--dump-dom',url);
  const trace=output.match(/<body>(PASS [^<]+)/)?.[1];
  if(!trace)throw Error(output.match(/<body>(FAIL [^<]+)/)?.[1]||'Browser assertions did not finish');
  console.log(process.version,'Vite',version,trace.replaceAll('&gt;','>'));
  if(process.argv.includes('--capture')){
    const png=join(work,'review.png');launch(`--screenshot=${png}`,url+'#capture');
    copyFileSync(png,'v1.1/process/T5f/review.png');
  }
} finally {rmSync(work,{recursive:true,force:true,maxRetries:10,retryDelay:200})}
