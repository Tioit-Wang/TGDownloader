// Node 22, installed Chromium, PI_SCRATCH_DIR. Run from the project root.
import {createServer as viteServer, version} from 'vite';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {appendFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import installWorkspace from './tracking-fixture.mjs';
import installSearchWorkspace,{exerciseSearchWorkspace} from './workspace-search-fixture.mjs';

const dir=process.env.TGD_WORKSPACE_REPORT_DIR||'v1.1/process/T2a/workspace', tests=join(dir,'tests');
mkdirSync(tests,{recursive:true});
const files=['index.html','package-lock.json','scripts/check-workspace-search.mjs','scripts/workspace-search-fixture.mjs',
  'scripts/tracking-fixture.mjs',...readdirSync('src',{recursive:true}).filter(f=>/\.(tsx?|css)$/.test(f)).map(f=>'src/'+f.replaceAll('\\','/'))].sort();
const digest=()=>createHash('sha256').update(Buffer.concat(files.flatMap(f=>[Buffer.from(f+'\0'),readFileSync(f)]))).digest('hex');
const stamp=()=>{
  const now=new Date(), offset=-now.getTimezoneOffset(), pad=n=>String(n).padStart(2,'0');
  return new Date(+now+offset*60000).toISOString().slice(0,-1)+(offset<0?'-':'+')+pad(Math.floor(Math.abs(offset)/60))+':'+pad(Math.abs(offset)%60);
};
const log=line=>appendFileSync(join(dir,'RUN.md'),`- ${stamp()} ${line}\n`);
const cases={
  W1:'独立搜索页：范围、排序、过期响应、移除群组与仅文件名。悬停不播放；点击只请求指定视频。B#42 在原群历史时间线居中、高亮、上下翻页，无重复卡片。',
  W2:'T2a-A1/A3 A 双画质 document MP4 与 ZIP（archive）：媒体/视频 #84，文件/压缩包 #83，全部 #84/#83；B 默认媒体，返回 A 全部。',
  W3:'T2a-A3 A 72 项 next=329，最早排序 #329..400 无历史请求；B 默认、回 A 保留最早。',
  W4:'T1a-A3/T2a-S3 A 7 列切列表，滚到 #372 −13px，切 B 默认 5 列回 A，底栏和添加框各恢复一次，锚点偏移差≤1px、布局及列数一致。',
  W5:'T2a-A1 复现未细分的 ZIP（kind=file、catalog.category=other），与 W2 同样要求媒体/视频 1、文件/压缩包 1、全部 2。',
  W6:'T2b-A2 窗口内 A/B/A 两个头页请求，移除后立即恢复新代次必须第三次头页；不允许沿用旧检查。',
};
const modes=process.argv.length>2?process.argv.slice(2):Object.keys(cases);
if(modes.some(mode=>!Object.hasOwn(cases,mode))) throw Error('Expected W1..W6');
const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if(!exe||!process.env.PI_SCRATCH_DIR) throw Error('Local Chromium and PI_SCRATCH_DIR required');
const work=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'workspace-search-')), profile=join(work,'profile');
const pending=new Map(), start=stamp(), before=digest();
const run=start.replace(/[:.-](?=\d)/g,'');
let browser,exited,vite,http,ws,id=0,loaded=false,errors=[],passed=0,failed=0;
const send=(method,params={})=>new Promise((resolve,reject)=>{
  const key=++id;
  const timer=setTimeout(()=>{pending.delete(key);reject(Error('timeout:'+method));},35000);
  pending.set(key,m=>{clearTimeout(timer); if(m.error) reject(Error(method)); else resolve(m.result);});
  ws.send(JSON.stringify({id:key,method,params}));
});
log(`${run} 开始 node scripts/check-workspace-search.mjs ${modes.join(' ')}；隔离联验，运行中。`);
try {
  vite=await viteServer({configFile:false,envFile:false,cacheDir:join(work,'cache'),
    resolve:{dedupe:['react','react-dom']},
    optimizeDeps:{include:['react','react-dom/client','react/jsx-runtime','react/jsx-dev-runtime','@tauri-apps/api/core','@tauri-apps/api/event']},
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
    if(method==='Runtime.exceptionThrown') errors.push(params.exceptionDetails.exception?.description?.split('\n').slice(0,3).join(' ')??'page-exception');
    if(method==='Fetch.requestPaused') {
      const {requestId,request}=params, local=new URL(request.url).origin===origin;
      if(!local) errors.push('nonlocal-request');
      void (local?send('Fetch.continueRequest',{requestId}):send('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'}))
        .catch(()=>errors.push('request-handling'));
    }
  };
  const env=[process.platform,process.arch,process.version,'Vite',version,(await send('Browser.getVersion')).product].join(' ');
  await send('Page.enable'); await send('Runtime.enable');
  await send('Fetch.enable',{patterns:[{urlPattern:'http*'}]});
  await send('Page.addScriptToEvaluateOnNewDocument',{source:`(${installSearchWorkspace})(${installWorkspace})`});
  for(const mode of modes) {
    const started=stamp(), name=`${started.replace(/[:.-](?=\d)/g,'')}-${mode}.md`;
    const prior=readdirSync(tests).filter(f=>f.endsWith(`-${mode}.md`)).sort().at(-1);
    let result;
    errors=[];
    try {
      for(const url of ['about:blank',`${origin}/?${mode}`]) {
        loaded=false;await send('Page.navigate',{url});
        for(let i=0;!loaded;i++) {
          if(i>=300) throw Error('load');
          await delay(100);
        }
        if(url==='about:blank') await send('Storage.clearDataForOrigin',{origin,storageTypes:'all'});
      }
      const response=await send('Runtime.evaluate',{expression:`(${exerciseSearchWorkspace})()`,awaitPromise:true,returnByValue:true,userGesture:true});
      result=response.result.value;
    } catch(e) { errors.push('driver-'+e.name); }
    result??={violations:['evaluation'],trace:[]};
    const end=stamp(), after=digest();
    result.violations.push(...errors);
    if(before!==after) result.violations.push('source-changed');
    const bad=!!result.violations.length, status=bad?'失败':'通过';
    if(bad) { failed++;process.exitCode=1; } else passed++;
    const line=`${bad?'FIXTURE':'UI_ASSERT'} ${JSON.stringify({mode,...result})}`;
    writeFileSync(join(tests,name),`# B2 ${mode} · ${status}
- 关联：[时间线](../RUN.md) · ${prior?`[上次](${prior})`:'首次'} · 批次运行 ${run}。${started} → ${end}，${Date.parse(end)-Date.parse(started)} ms。fixer 脚本，${env}。
- 复跑：项目根、PI_SCRATCH_DIR 下隔离 Chromium，node scripts/check-workspace-search.mjs ${mode}；每例清空源存储，结束删除本次临时配置。真实 React 入口 + 内存合成 IPC，不验证 Rust、真实持久化、联网或用户资料。
- SHA-256（脚本 files 列表：index、锁文件、三脚本、src 下 ts/tsx/css，排序后相对路径 + NUL + 内容）：${before} → ${after}。
- 预期：${cases[mode]} 所有 IPC 按阶段白名单和入参核对，其他拒绝并记失败。
- 场景 1，通过 ${+!bad}，失败 ${+bad}，跳过 0；单例判定码 ${+bad}，整次命令退出码另见时间线。合成轨迹：

    ${line}
`,{flag:'wx'});
    log(`[${mode} ${status}](tests/${name})，${bad?`差异 ${result.violations.join('；')}，待定位`:'待独验'}。`);
    console.log(name,line);
  }
} catch(e) {
  process.exitCode=1;
  const name=`${run}-driver.md`;
  writeFileSync(join(tests,name),`# 工作台驱动失败\n${start} → ${stamp()}，${process.platform} ${process.version}，源码 ${before}。项目根 node scripts/check-workspace-search.mjs ${modes.join(' ')}；预期完成 ${modes.length} 例，驱动 ${e.name}，已执行 ${passed+failed}，退出 1。见[时间线](../RUN.md)。\n`,{flag:'wx'});
  log(`[驱动失败](tests/${name})，未完成，待定位。`); throw e;
} finally {
  if(ws?.readyState===WebSocket.OPEN) { ws.send(JSON.stringify({id:++id,method:'Browser.close'}));ws.close(); }
  if(browser?.pid && browser.exitCode===null) {
    const fallback=setTimeout(()=>browser.kill(),3000);await exited;clearTimeout(fallback);
  }
  if(http?.listening){http.closeAllConnections();await new Promise(resolve=>http.close(resolve));}
  await vite?.close();rmSync(work,{recursive:true,force:true,maxRetries:10,retryDelay:150});
  log(`${run} 结束，${passed} 通过 / ${failed} 失败 / ${modes.length-passed-failed} 未完成，退出 ${process.exitCode??0}，临时配置已清理。`);
  console.log('FIXTURE cleanup complete', {passed,failed});
}
