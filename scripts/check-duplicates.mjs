// Run from the project root with Node 22, PI_SCRATCH_DIR and an installed Chromium.
import {createServer as viteServer,version} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const dir='v1.1/process/T5a/ui/shots/'+Date.now();mkdirSync(dir,{recursive:true});
import {setTimeout as delay} from 'node:timers/promises';
const pending=new Map();
let work, browser, exited, vite, http, ws, id=0, loaded=false, errors=[], passed=0;
let env=[process.platform,process.arch,process.version,'Vite',version].join(' ');
function send(method,params={}) {
  return new Promise((resolve,reject)=>{
    const key=++id;
    const timer=setTimeout(()=>{pending.delete(key);reject(Error('timeout:'+method));},35000);
    pending.set(key,m=>{clearTimeout(timer); if(m.error)reject(Error(method));else resolve(m.result);});
    ws.send(JSON.stringify({id:key,method,params}));
  });
}
try {
  const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
  if(!exe||!process.env.PI_SCRATCH_DIR) throw Error('Local Chromium and PI_SCRATCH_DIR required');
  work=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'duplicates-'));
  const profile=join(work,'profile');
  vite=await viteServer({configFile:false,envFile:false,cacheDir:join(work,'cache'),
    server:{middlewareMode:true,hmr:false,watch:null},logLevel:'silent'});
  http=createServer((req,res)=>{
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src blob:");
    if(req.url==='/') {
      res.setHeader('Content-Type','text/html;charset=utf-8');
      return res.end('<!doctype html><html lang="zh"><style>*{box-sizing:border-box}body{font:14px system-ui;padding:24px}#root{height:92vh}</style>合成数据 · 模拟桌面 IPC<div id="root"></div><script type="module" src="/scripts/duplicates-fixture.mjs"></script></html>');
    }
    vite.middlewares(req,res);
  });
  http.listen(0,'127.0.0.1'); await once(http,'listening');
  const origin=`http://127.0.0.1:${http.address().port}`;
  browser=spawn(exe,['--headless=new','--disable-background-networking','--disable-sync','--no-first-run',
    '--disable-extensions','--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0','--window-size=1440,1200',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'});
  exited=once(browser,'exit');
  const portFile=join(profile,'DevToolsActivePort');
  for(let i=0;!existsSync(portFile);i++) {
    if(i>=200||browser.exitCode!==null) throw Error('Chromium startup');
    await delay(100);
  }
  const port=Number(readFileSync(portFile,'utf8').split('\n')[0]);
  const pages=await (await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(5000)})).json();
  ws=new WebSocket(pages.find(p=>p.type==='page'&&p.url==='about:blank').webSocketDebuggerUrl);
  await once(ws,'open');
  ws.onmessage=({data})=>{
    const {id,method,params,...message}=JSON.parse(data);
    if(id){pending.get(id)?.(message);pending.delete(id);return;}
    if(method==='Page.loadEventFired') loaded=true;
    if(method==='Runtime.exceptionThrown') errors.push('page-exception');
    if(method==='Fetch.requestPaused') {
      const {requestId,request}=params, local=new URL(request.url).origin===origin;
      if(!local) errors.push('nonlocal-request');
      void (local?send('Fetch.continueRequest',{requestId}):send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'}))
        .catch(()=>errors.push('request-handling'));
    }
  };
  env+=' '+(await send('Browser.getVersion')).product;
  await send('Page.enable'); await send('Runtime.enable');
  await send('Fetch.enable',{patterns:[{urlPattern:'http*'}]});
  console.log('FIXTURE',env,dir);
  async function run(expression) {
    const response=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture:true});
    if(response.exceptionDetails) throw Error('page-evaluation: '+expression.slice(0,90));
    return response.result.value;
  }
  async function wait(expr) {
    for(let i=0;i<100;i++){if(await run(`!!(${expr})`))return;await delay(50);}
    throw Error('timeout '+expr);
  }
  async function check(expr,label) {
    if(!await run(expr))throw Error(label);
    console.log('UI_ASSERT',++passed,label);
  }
  async function snap(name) {
    await delay(180);
    const {data}=await send('Page.captureScreenshot',{format:'png'});
    writeFileSync(join(dir,name+'.png'),Buffer.from(data,'base64'));
  }
  async function key(key,modifiers=0){
    for(const type of ['keyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key,code:key,modifiers,windowsVirtualKeyCode:{Tab:9,Escape:27,ArrowRight:39}[key]});
    await delay(80);
  }
  async function menu(id){
    await run(`q('.media-card[data-id="${id}"]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:260,clientY:180}))`);
    await wait(`q('.media-menu')`);
  }
  async function click(label,selector='.dup-panel'){
    await run(`Array.from(q('${selector}').querySelectorAll('button')).find(b=>b.innerText==='${label}').click()`);
    await delay(65);
  }
  const open=async()=>{await menu(1);await click('查找本地重复','.media-menu');};
  await send('Page.navigate',{url:origin});
  await wait(`window.probe && document.querySelector('.media-card[data-id="9"]')`);
  const sample=readFileSync('scripts/check-video.mjs','utf8').split('// BEGIN WEBVIEW VP8 FIXTURE')[1].split('// END WEBVIEW VP8 FIXTURE')[0];
  await run(`(async()=>{window.q=s=>document.querySelector(s);window.txt=()=>q('.dup-panel')?.innerText||'';window.clips={};for(const id of [1,4]){${sample.replace("i%2?'teal':'orange'","id===1?'black':'teal'")} clips[id]=URL.createObjectURL(new Blob(chunks,{type:'video/webm'}));}})()`);
  await menu(9);await check(`!q('.media-menu').innerText.includes('查找本地重复')`,'A1 image excluded');await key('Escape');
  for(const id of [1,9])await run(`q('.media-card[data-id="${id}"] input').click()`);
  await menu(1);await check(`q('.media-menu').innerText.includes('已选 2')&&!q('.media-menu').innerText.includes('查找本地重复')`,'A1 multi excluded');await key('Escape');
  for(const id of [1,9])await run(`q('.media-card[data-id="${id}"] input').click()`);
  await menu(1);await snap('menu');await click('查找本地重复','.media-menu');await wait(`q('.dup-list')`);
  await check(`probe.queries===1&&!probe.errors.length&&['完全重复','同源不同画质','疑似重复','SHA-256','来源 -402','消息 #22','时长 30 秒','大小 12','720p','HEVC','2 项尚未索引','1 项缺失'].every(t=>txt().includes(t))&&!/清理|删除/.test(txt())&&['exact','otherQuality','similar'].every((v,i)=>q('[data-group='+v+'] article').dataset.id==i+2)`,'A1 exact=2 otherQuality=3 similar=4 metadata, scope and no cleanup');
  await key('Tab');await check(`document.activeElement.matches('.dup-panel button:focus-visible')`,'A1 Tab focus');await snap('groups');
  await click('对比','[data-group=similar]');await check(`txt().includes('黑屏或同封面')&&txt().includes('证据不足')&&q('.dup-columns').children.length===2`,'A2 pair weak evidence');
  const side=id=>`.dup-columns [data-id="${id}"]`;
  for(const id of [1,4]) await click('定位文件',side(id));
  await check(`probe.folders.join()==='1,4'&&q('.dup-columns').querySelectorAll('[role=status]').length===2`,'A2 folder=1,4');await snap('compare-folders');
  await run('probe.failFolder=true');await click('定位文件',side(4));await check(`txt().includes('定位失败')`,'A2 folder failure visible');
  const decoded=id=>`q('.fp-video')?.currentSrc===clips[${id}]&&q('.fp-video').videoWidth===300`;
  await click('播放',side(1));await wait(decoded(1));await snap('player-1');await key('ArrowRight',2);await wait(decoded(4));await snap('player-4');
  await key('Escape');await wait(`!q('.fp-window')`);await check(`!!q('.dup-columns')`,'A2 decoded 1 then Ctrl+Right decoded 4; Esc keeps comparison');
  await click('播放',side(4));await wait(decoded(4));await key('Escape');await wait(`!q('.fp-window')`);
  await check(`probe.videos.join()==='1,4,4'`,'A2 direct candidate decoded 4; no other video reads');
  await send('Emulation.setDeviceMetricsOverride',{width:390,height:720,deviceScaleFactor:1,mobile:false});
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});await delay(180);
  await check(`q('.dup-compare').scrollWidth<=q('.dup-compare').clientWidth&&getComputedStyle(q('.dup-panel button')).transitionDuration==='0s'`,'A2 390px reflow and reduced motion');await snap('compact');
  await send('Emulation.clearDeviceMetricsOverride');await click('← 返回结果');
  for(const [status,label] of [['changed','文件已变化'],['missing','文件缺失'],['pending','尚未索引']]){
    await run(`probe.mode='${status}'`);await click('重新查询');await wait(`txt().includes('${label}')`);
    await check(`!q('.dup-list section')&&q('.dup-entry').querySelectorAll('button:disabled').length===2&&txt().includes('编码 未知')&&txt().includes('时长 未知')`,'A3 disabled '+status);await snap(status);
  }
  await run(`probe.mode='error'`);await click('重新查询');await wait(`txt().includes('查询失败')`);
  await run(`probe.mode='empty'`);await click('重试');await check(`txt().includes('未找到重复项')`,'A3 error retry empty');
  await run(`probe.mode='late'`);await click('重新查询');await wait(`txt().includes('正在核对')`);await key('Escape');await run(`probe.mode='empty'`);await open();await run('probe.release()');await delay(120);
  await check(`txt().includes('未找到重复项')&&!txt().includes('跨群副本')`,'A3 stale full ignored');
  await run(`probe.mode='late'`);await click('重新查询');await run(`probe.render(JSON.stringify(['421','demo']))`);await delay(100);await run('probe.release()');await delay(100);
  await check(`!q('.dup-panel')&&probe.queries===9&&!probe.errors.length`,'A3 scope switch closed, 9 scoped queries; no forbidden IPC');
  if(errors.length) throw Error(errors.join());
} catch(e) {
  process.exitCode=1;console.log('FIXTURE failure',e.message,'passed',passed,errors);
  if(ws?.readyState===WebSocket.OPEN)console.log('FIXTURE IPC', (await send('Runtime.evaluate',{expression:'window.probe?.errors.join()'})).result.value);
} finally {
  if(ws?.readyState===WebSocket.OPEN){ws.send(JSON.stringify({id:++id,method:'Browser.close'}));ws.close();}
  if(browser?.pid && browser.exitCode===null) {
    const fallback=setTimeout(()=>browser.kill(),3000); await exited; clearTimeout(fallback);
  }
  if(http?.listening){http.closeAllConnections();await new Promise(resolve=>http.close(resolve));}
  await vite?.close(); if(work)rmSync(work,{recursive:true,force:true,maxRetries:10,retryDelay:150});
}
