// No HTTP server or persistent browser data. Use only the installed Vite and Chromium.
import {build,version} from 'vite';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const exe=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(p=>p&&existsSync(p));
if(!exe||!process.env.PI_SCRATCH_DIR)throw Error('Isolated Chromium or scratch unavailable');
const dir=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'activity-'));
try{
 const bundle=await build({configFile:false,envFile:false,publicDir:false,logLevel:'error',build:{write:false,rolldownOptions:{input:'scripts/discovery-activity-fixture.mjs'}},
  plugins:[{name:'local',enforce:'pre',resolveId:id=>id==='./desktop'?'\0desktop':id==='@tauri-apps/api/core'?'\0core':null,
   load:id=>id==='\0desktop'?'export const desktop={discovery:(...a)=>window.mock.read(...a),discoveryControl:(...a)=>window.mock.save(...a)}':id==='\0core'?'export const invoke=(...a)=>window.mock.invoke(...a)':null}]});
 const js=bundle.output.find(f=>f.type==='chunk'&&f.isEntry).code;
 const css=bundle.output.find(f=>f.fileName.endsWith('.css')).source;
 const html=join(dir,'fixture.html');
 writeFileSync(html,`<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline';style-src 'unsafe-inline'"><style>${css}</style><div id="app" style="width:320px"></div><pre id="result"></pre><script>${js.replace(/<\/script/gi,'<\\/script')}</script>`);
 const run=spawnSync(exe,['--headless=new','--disable-background-networking','--disable-sync','--disable-component-update','--disable-extensions','--no-first-run','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND',`--user-data-dir=${join(dir,'profile')}`,'--virtual-time-budget=8000','--dump-dom',pathToFileURL(html).href],{encoding:'utf8',timeout:30000,maxBuffer:4_000_000});
 const trace=run.stdout?.match(/<pre id="result">([^<]*)<\/pre>/)?.[1]||'';
 console.log('FIXTURE',process.version,version,'isolated Chromium, synthetic bridge');console.log(trace);
 if(run.status!==0||!trace.endsWith('complete')||trace.match(/^PASS /gm)?.length!==8)throw Error('Incomplete browser assertions');
}finally{rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:150})}
