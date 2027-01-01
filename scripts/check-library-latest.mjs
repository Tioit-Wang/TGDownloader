// Run from the project root with Node 22, PI_SCRATCH_DIR and an installed Chromium.
import {createServer as viteServer,version} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {appendFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import installWorkspace from './tracking-fixture.mjs';
import installLibrary,{exerciseLibrary} from './library-latest-fixture.mjs';

const cases={
  history:'L1/L2：C→媒体库旧收藏 704→原群 A #47 最新单卡 v2 未下载；旧原始源不可播放/定位，切回 720p 精确定位旧源 110、旧版 100，收藏保留。',
  reject:'L3：查询被拒绝，显示后端错误，保留媒体库、C 和原目录。',
  'wrong-peer':'L3：返回 B 而非 A，显示来源已改变，保留媒体库、C 和原目录。',
  'wrong-message':'L3：返回 #48 而非 #47，显示来源已改变，保留媒体库、C 和原目录。',
  'wrong-item':'L3：返回 item=1 而非 0，显示来源已改变，保留媒体库、C 和原目录。',
  'late-group':'L4：A 请求挂起，手动回群选择 B，释放旧返回后 B 和目录不变，无定位。',
  'late-root':'L4：A 请求挂起，在设置更换媒体目录后重返空库，释放后仍空库、新目录、未选群。',
  'late-order':'L4：A 请求挂起，同页随后右键 B #47 回执 703 被拒绝，释放 A 后保留后发错误，不得导航。',
};
const modes=process.argv.length>2?process.argv.slice(2):Object.keys(cases);
if(modes.some(m=>!Object.hasOwn(cases,m))) throw Error('Expected '+Object.keys(cases).join(', '));
const dir=process.env.TGD_LIBRARY_REPORT_DIR||'v1.1/process/T2d/library', tests=join(dir,'tests');
mkdirSync(tests,{recursive:true});
const files=['index.html','package-lock.json','scripts/check-library-latest.mjs','scripts/library-latest-fixture.mjs',
  'scripts/tracking-fixture.mjs',...readdirSync('src',{recursive:true}).filter(f=>/\.(tsx?|css)$/.test(f)).map(f=>'src/'+f.replaceAll('\\','/'))].sort();
function digest() {
  const hash=createHash('sha256');
  for(const f of files) hash.update(f+'\0').update(readFileSync(f));
  return hash.digest('hex');
}
function stamp() {
  const now=new Date(), offset=-now.getTimezoneOffset(), pad=n=>String(n).padStart(2,'0');
  return new Date(+now+offset*60000).toISOString().slice(0,-1)+(offset<0?'-':'+')+pad(Math.floor(Math.abs(offset)/60))+':'+pad(Math.abs(offset)%60);
}
const fileStamp=s=>s.slice(0,19).replace(/[-:]/g,'')+s.slice(23).replace(':','')+'-'+s.slice(20,23);
const start=stamp(), run=fileStamp(start), before=digest();
const command='node scripts/check-library-latest.mjs '+modes.join(' ');
const log=(event,status,evidence='—',next='待独验')=>appendFileSync(join(dir,'RUN.md'),
  `|${stamp()}|${run}|S3 ${event}|${status}|隔离 Chromium 合成 IPC|${evidence}|${next}|\n`);
const pending=new Map();
let work, browser, exited, vite, http, ws, id=0, loaded=false, errors=[], passed=0, failed=0;
let env=[process.platform,process.arch,process.version,'Vite',version].join(' ');
function send(method,params={}) {
  return new Promise((resolve,reject)=>{
    const key=++id;
    const timer=setTimeout(()=>{pending.delete(key);reject(Error('timeout:'+method));},35000);
    pending.set(key,m=>{clearTimeout(timer); if(m.error)reject(Error(method));else resolve(m.result);});
    ws.send(JSON.stringify({id:key,method,params}));
  });
}
log('启动',command,'—','运行中');
try {
  const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
  if(!exe||!process.env.PI_SCRATCH_DIR) throw Error('Local Chromium and PI_SCRATCH_DIR required');
  work=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'library-latest-'));
  const profile=join(work,'profile');
  vite=await viteServer({configFile:false,envFile:false,cacheDir:join(work,'cache'),
    server:{middlewareMode:true,hmr:false,watch:null},logLevel:'silent'});
  http=createServer((req,res)=>{
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src blob:");
    vite.middlewares(req,res);
  });
  http.listen(0,'127.0.0.1'); await once(http,'listening');
  const origin=`http://127.0.0.1:${http.address().port}`;
  browser=spawn(exe,['--headless=new','--disable-background-networking','--disable-sync','--no-first-run',
    '--disable-extensions','--disable-component-update','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-port=0','--window-size=1520,1000',`--user-data-dir=${profile}`,'about:blank'],{stdio:'ignore'});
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
  await send('Page.addScriptToEvaluateOnNewDocument',{source:`(${installLibrary})(${installWorkspace})`});
  for(const mode of modes) {
    const started=stamp(), name=`${fileStamp(started)}-${mode}.md`;
    const prior=readdirSync(tests).filter(f=>f.endsWith(`-${mode}.md`)).sort().at(-1);
    let result;
    errors=[];
    try {
      for(const url of ['about:blank',`${origin}/?${mode}`]) {
        loaded=false; await send('Page.navigate',{url});
        for(let i=0;!loaded;i++) {
          if(i>=300) throw Error('page load');
          await delay(100);
        }
        if(url==='about:blank') await send('Storage.clearDataForOrigin',{origin,storageTypes:'all'});
      }
      const response=await send('Runtime.evaluate',{expression:`(${exerciseLibrary})()`,awaitPromise:true,returnByValue:true,userGesture:true});
      result=response.result.value;
    } catch(e) {errors.push('driver-'+e.name);}
    result??={violations:['evaluation'],trace:[]};
    const end=stamp(), after=digest();
    result.violations.push(...errors);
    if(before!==after) result.violations.push('source-changed');
    if(result.trace.at(-1)!=='no-playback:0') result.violations.push('incomplete');
    const bad=!!result.violations.length, status=bad?'失败':'通过';
    if(bad){failed++;process.exitCode=1;} else passed++;
    const line=`${bad?'FIXTURE':'UI_ASSERT'} ${JSON.stringify({mode,...result})}`;
    writeFileSync(join(tests,name),`# B2 · T2d-S3 A2/A4 · ${mode} · ${status}
- [时间线](../RUN.md) · ${prior?`[同例上次](${prior})`:'首次'} · 运行 ${run}。${started} → ${end}，${Date.parse(end)-Date.parse(started)} ms。${process.env.TGD_PRIMARY==='1'?'主代理 Astra':'fixer'}，${env}。
- 复跑：项目根 node scripts/check-library-latest.mjs ${mode}；PI_SCRATCH_DIR 临时配置，每例清空源存储，结束删除临时配置。真实 React 入口 + 内存合成 IPC，未跑 Rust/原生文件管理器/真网。
- SHA-256（脚本 files 列表：index、锁文件、三脚本、src 下 ts/tsx/css，排序后相对路径 + NUL + 内容）：${before} → ${after}。
- 输入及预期：${cases[mode]} 两群同 #47；右键旧卡精确校验账号/目录/群/消息/回执/源；禁点播、队列写入及外网。
- 场景 1，通过 ${+!bad}，失败 ${+bad}，跳过 0；单例判定码 ${+bad}，整次命令退出码与清理另见时间线。合成事件轨迹及 IPC 次数：

    ${line}
`,{flag:'wx'});
    log(mode,`${status}；${bad?result.violations.join('；'):'完整轨迹见附件'}`,`[${mode}](tests/${name})`,bad?'定位复核':'待独验');
    console.log(line);
  }
} catch(e) {
  process.exitCode=1;
  const name=`${run}-driver.md`;
  writeFileSync(join(tests,name),`# T2d-S3 驱动失败\n${start} → ${stamp()}，fixer，${env}，源码 ${before}。项目根 ${command}；预期隔离完成 ${modes.length} 例，驱动 ${e.name}，已执行 ${passed+failed}，退出 1。见[时间线](../RUN.md)。\n`,{flag:'wx'});
  log('驱动','失败',`[证据](tests/${name})`,'定位复核'); throw e;
} finally {
  if(ws?.readyState===WebSocket.OPEN){ws.send(JSON.stringify({id:++id,method:'Browser.close'}));ws.close();}
  if(browser?.pid && browser.exitCode===null) {
    const fallback=setTimeout(()=>browser.kill(),3000); await exited; clearTimeout(fallback);
  }
  if(http?.listening){http.closeAllConnections();await new Promise(resolve=>http.close(resolve));}
  await vite?.close(); if(work)rmSync(work,{recursive:true,force:true,maxRetries:10,retryDelay:150});
  log('结束',`${passed} 通过 / ${failed} 失败 / ${modes.length-passed-failed} 未完成，退出 ${process.exitCode??0}，无临时配置残留`,'—',process.exitCode?'定位复核':'待独验');
  console.log('FIXTURE cleanup complete',{passed,failed});
}
