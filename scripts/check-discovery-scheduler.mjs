// In-memory production build; no server, profile reuse or network access.
import {build,version} from 'vite';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
const exe=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(p=>p&&existsSync(p));
if(!exe)throw Error('Missing Chromium');
const bundle=await build({configFile:false,envFile:false,publicDir:false,logLevel:'error',build:{write:false,rolldownOptions:{input:'scripts/discovery-scheduler-fixture.mjs',output:{format:'iife'}}}});
const js=bundle.output.find(f=>f.type==='chunk'&&f.isEntry).code;
const dir=mkdtempSync(join(process.env.PI_SCRATCH_DIR||tmpdir(),'scheduler-'));
try{
 const html=join(dir,'fixture.html');
 writeFileSync(html,`<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'"><div id="app"></div><pre id="result"></pre><script>${js.replace(/<\/script/gi,'<\\/script')}</script>`);
 const run=spawnSync(exe,['--headless=new','--disable-background-networking','--disable-sync','--disable-component-update','--disable-extensions','--no-first-run','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND',`--user-data-dir=${join(dir,'profile')}`,'--dump-dom',pathToFileURL(html).href],{encoding:'utf8',timeout:30000,maxBuffer:4_000_000});
 const trace=run.stdout?.match(/<pre id="result">([^<]*)<\/pre>/)?.[1]||'';
 console.log('FIXTURE',process.version,version,'isolated Chromium, synthetic Tauri IPC, virtual timer');
 console.log(trace);
 if(run.status!==0||!trace.endsWith('FIXTURE complete'))throw Error('Incomplete browser trace');
 if(trace.match(/^UI_ASSERT S3-/gm)?.length!==20||trace.match(/^UI_ASSERT W[1-4] /gm)?.length!==23)
  throw Error('Expected all 20 scheduler and 23 watch assertions');
}finally{rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:150})}
