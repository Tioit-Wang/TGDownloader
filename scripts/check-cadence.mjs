// Synthetic Tauri events and an isolated file:// renderer, no server or build output.
import {build} from 'vite';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const chrome=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','/usr/bin/chromium'].find(x=>x&&existsSync(x));
if(!chrome||!process.env.PI_SCRATCH_DIR)throw Error('Isolated Chrome fixture unavailable');
const bundle=await build({configFile:false,envFile:false,publicDir:false,logLevel:'error',build:{write:false,rolldownOptions:{input:'scripts/cadence-fixture.mjs',output:{format:'iife'}}}});
const js=bundle.output.find(f=>f.type==='chunk'&&f.isEntry).code;
const dir=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'cadence-'));
try{
 const html=join(dir,'test.html');
 writeFileSync(html,`<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline';style-src 'unsafe-inline'"><div id="app"></div><pre id="result"></pre><script>${js.replace(/<\/script/gi,'<\\/script')}</script>`);
 const run=spawnSync(chrome,['--headless=new','--disable-background-networking','--disable-sync','--disable-component-update','--disable-extensions','--no-first-run','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND',`--user-data-dir=${join(dir,'profile')}`,'--virtual-time-budget=5000','--dump-dom',pathToFileURL(html).href],{encoding:'utf8',timeout:30000,maxBuffer:4000000});
 const result=run.stdout?.match(/<pre id="result">([^<]*)<\/pre>/)?.[1]||'';
 console.log(result);
 if(run.status!==0||!result.endsWith('FIXTURE complete')||result.match(/^UI_ASSERT /gm)?.length!==11)throw Error('Incomplete cadence fixture');
}finally{rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:150})}
