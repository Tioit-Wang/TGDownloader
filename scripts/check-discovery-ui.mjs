// Run at repo root with Node 22 and Chromium. In-memory build, isolated profile and loopback-only fixture.
import {build,version} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createHash} from 'node:crypto';
const exe=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(p=>p&&existsSync(p));
if(!exe)throw Error('Missing Chromium');
const bundle=await build({configFile:false,envFile:false,publicDir:false,logLevel:'error',build:{write:false,rolldownOptions:{input:'scripts/discovery-fixture.mjs'}},
 plugins:[{name:'isolate',enforce:'pre',resolveId:id=>id==='./desktop'?'\0mock':null,load:id=>id==='\0mock'?`export const desktop={discovery:(...args)=>window.fixture.discovery(...args),discoveryControl:(...args)=>window.fixture.discoveryControl(...args)}`:null}]});
const js=bundle.output.find(f=>f.type==='chunk'&&f.isEntry).code;
const css=bundle.output.find(f=>f.fileName.endsWith('.css')).source;
const server=createServer((req,res)=>{
 res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'");
 if(req.url==='/fixture.js'){res.setHeader('Content-Type','text/javascript');res.end(js);return}
 if(req.url!=='/'){res.writeHead(404).end();return}
 res.setHeader('Content-Type','text/html; charset=utf-8');
 res.end(`<!doctype html><html lang="zh"><style>${css} .settings-stack{width:100%;align-content:start}</style><div class="desk"><div class="settings-stack"><b>合成数据 · T4</b></div></div><script type="module" src="/fixture.js"></script>`);
});
const profile=mkdtempSync(join(process.env.PI_SCRATCH_DIR||tmpdir(),'discovery-'));
const dir='v1.1/process/T4/ui',shots=[],key=new Date().toISOString().replace(/[:.]/g,'');
mkdirSync(`${dir}/tests`,{recursive:true});
let browser,ws,id=0,errors=0;
const pending=new Map();
function send(method,params={}){
 return new Promise((resolve,reject)=>{
  const seq=++id,timer=setTimeout(()=>reject(Error('timeout-'+method)),15000);
  pending.set(seq,m=>{clearTimeout(timer);pending.delete(seq);if(m.error)reject(Error(method));else resolve(m.result)});
  ws.send(JSON.stringify({id:seq,method,params}));
 });
}
async function shot(name){
 const path=`tests/${key}-${name}.png`;
 const png=Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64');
 writeFileSync(`${dir}/${path}`,png,{flag:'wx'});shots.push(path);
 console.log('FIXTURE',path,createHash('sha256').update(png).digest('hex'));
}
async function test(phase,description){
 const result=await send('Runtime.evaluate',{expression:`window.test('${phase}')`,awaitPromise:true,returnByValue:true,userGesture:true});
 if(result.result.value!==true||errors)throw Error(phase+' '+(result.exceptionDetails?.exception?.description?.split('\n')[0]||'page-error'));
 console.log('UI_ASSERT',phase,description);
}
const size=(width,height)=>send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
try{
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const origin=`http://127.0.0.1:${server.address().port}`;
 browser=spawn(exe,['--headless=new','--disable-background-networking','--disable-sync','--disable-component-update','--disable-extensions','--no-first-run','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'});
 const file=join(profile,'DevToolsActivePort');
 for(let i=0;!existsSync(file);i++){if(i>=150)throw Error('startup');await delay(100)}
 const port=Number(readFileSync(file,'utf8').split('\n')[0]);
 const pages=await(await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(5000)})).json();
 ws=new WebSocket(pages.find(p=>p.type==='page'&&p.url==='about:blank').webSocketDebuggerUrl);await once(ws,'open');
 ws.onmessage=({data})=>{
  const m=JSON.parse(data);if(m.id)pending.get(m.id)?.(m);
  if(m.method==='Runtime.exceptionThrown')errors++;
  if(m.method==='Network.requestWillBeSent'&&new URL(m.params.request.url).origin!==origin)errors++;
 };
 console.log('FIXTURE',process.version,version,(await send('Browser.getVersion')).product);
 await send('Runtime.enable');await send('Network.enable');await size(1000,1160);
 await send('Page.navigate',{url:origin});
 for(let i=0;!(await send('Runtime.evaluate',{expression:'!!window.test'})).result.value;i++){if(i>=150)throw Error('load');await delay(50)}
 await test('open','A1 baseline, no history, inherit and replacement off');await shot('grant');
 for(const type of ['keyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:type==='keyDown'?'\r':''});
 await test('keyboard','A1 Enter, focus, untouched omits rules, reset and invalid values rejected');await shot('rules');
 await size(340,640);await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
 await test('narrow','A1 340px, reduced motion, collapsed custom payload including 10 fields');
 await size(860,900);await test('global','A1 read denial, global save denied then retried with exact scope');
 await test('progress','A2 100/102/145/2 -> 100/170/null/5; rapid refresh sends once');
 await test('pause','A3 index and subscription independent, resume requires explicit choice');await shot('pause');
 await test('resume','A3 cancel, catch-up, skip and resumeIndex with revisions 12-17');
 await test('late','A2 late read after account switch cannot replace empty state');
 const page=`${dir}/preview.html`;
 writeFileSync(page,readFileSync(page,'utf8').split('<!--shots-->')[0]+'<!--shots-->'+shots.map(path=>`<img alt="${path}" src="${path}">`).join(''));
}catch(e){console.error('error:',e.message);process.exitCode=1}
finally{
 ws?.close();server.close();server.closeAllConnections();
 if(browser?.pid&&browser.exitCode===null){const done=once(browser,'exit');browser.kill();await done}
 rmSync(profile,{recursive:true,force:true,maxRetries:10});
}
