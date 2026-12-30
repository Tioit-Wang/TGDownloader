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
import install,{exercise} from './b3-settings-fixture.mjs';

const dir='v1.1/process/T5d/host', tests=join(dir,'tests');
mkdirSync(tests,{recursive:true});
const files=['index.html','package-lock.json','scripts/check-b3-settings.mjs','scripts/b3-settings-fixture.mjs',
  'scripts/tracking-fixture.mjs',...readdirSync('src',{recursive:true}).filter(f=>/\.(tsx?|css)$/.test(f)).map(f=>'src/'+f.replaceAll('\\','/'))].sort();
const digest=()=>createHash('sha256').update(Buffer.concat(files.flatMap(f=>[Buffer.from(f+'\0'),readFileSync(f)]))).digest('hex');
const stamp=()=>{
  const now=new Date(), offset=-now.getTimezoneOffset(), pad=n=>String(n).padStart(2,'0');
  return new Date(+now+offset*60000).toISOString().slice(0,-1)+(offset<0?'-':'+')+pad(Math.floor(Math.abs(offset)/60))+':'+pad(Math.abs(offset)%60);
};
const log=line=>appendFileSync(join(dir,'RUN.md'),`- ${stamp()} ${line}\n`);
const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
if(!exe||!process.env.PI_SCRATCH_DIR) throw Error('Local Chromium and PI_SCRATCH_DIR required');
const work=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'b3-settings-')), profile=join(work,'profile');
const pending=new Map(), start=stamp(), before=digest();
const run=start.replace(/[:.-](?=\d)/g,'');
let browser,exited,vite,http,ws,id=0,loaded=false,errors=[],env=[process.platform,process.arch,process.version,'Vite',version].join(' ');
const send=(method,params={})=>new Promise((resolve,reject)=>{
  const key=++id;
  const timer=setTimeout(()=>{pending.delete(key);reject(Error('timeout:'+method));},35000);
  pending.set(key,m=>{clearTimeout(timer); if(m.error) reject(Error(method)); else resolve(m.result);});
  ws.send(JSON.stringify({id:key,method,params}));
});
const phases=[],command='node scripts/check-b3-settings.mjs';
log(run+' H1 开始 '+command+'，运行中。');
try {
  vite=await viteServer({configFile:false,envFile:false,cacheDir:join(work,'cache'),
    // Vite still injects a client socket with server.hmr=false. Disable only
    // that dev-tool connection, keeping CSP strict for the application.
    plugins:[{name:'offline-client',enforce:'post',transform(code,id){
      if(id.replaceAll('\\','/').endsWith('/vite/dist/client/client.mjs'))
        return code.replace('transport.connect(createHMRHandler(handleMessage));','');
    }}],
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
    if(method==='Page.downloadWillBegin'||method==='Browser.downloadWillBegin')errors.push('download');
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
  await send('Browser.setDownloadBehavior',{behavior:'deny',eventsEnabled:true});
  await send('Fetch.enable',{patterns:[{urlPattern:'http*'}]});
  await send('Page.addScriptToEvaluateOnNewDocument',{source:`(${install})(${installWorkspace})`});
  for(const revisit of [false,true]){
    loaded=false;
    if(revisit)await send('Page.reload',{ignoreCache:true});
    else await send('Page.navigate',{url:origin+'/'});
    for(let i=0;!loaded;i++){
      if(i>=300)throw Error('load');
      await delay(100);
    }
    const response=await send('Runtime.evaluate',{expression:`(${exercise})(${revisit})`,awaitPromise:true,returnByValue:true,userGesture:true});
    const result=response.result.value;
    if(!result)throw Error('evaluation');
    phases.push({revisit,...result});
    errors.push(...result.violations);
    if(errors.length)break;
  }
}catch(e){errors.push('driver:'+e.name)}finally{
  try{
    if(ws?.readyState===WebSocket.OPEN) { ws.send(JSON.stringify({id:++id,method:'Browser.close'}));ws.close(); }
    if(browser?.pid && browser.exitCode===null) {
      const fallback=setTimeout(()=>browser.kill(),3000);await exited;clearTimeout(fallback);
    }
    if(http?.listening){http.closeAllConnections();await new Promise(resolve=>http.close(resolve));}
    await vite?.close();rmSync(work,{recursive:true,force:true,maxRetries:10,retryDelay:150});
  }catch{errors.push('cleanup')}
}
const end=stamp(),after=digest(),ms=Date.parse(end)-Date.parse(start);
if(before!==after)errors.push('source-changed');
if(phases.length!==2)errors.push('incomplete');
const code=process.exitCode=Number(errors.length>0),status=code?'失败':'通过';
const name=run+'-H1.md',prior=readdirSync(tests).filter(f=>f.endsWith('-H1.md')).sort().at(-1);
const stats=`1 场景，通过 ${1-code}，失败 ${code}，跳过 0；${ms} ms，退出 ${code}`;
const line='HOST_UI '+JSON.stringify({phases,errors});
writeFileSync(join(tests,name),`# B3 H1 · Groups 设置宿主 · ${status}
- [场景及时间线](../RUN.md)；${prior?`[上次](${prior})`:'首次'}。${start} → ${end}；fixer 脚本；${env}。
- 项目根 ${command}；PI_SCRATCH_DIR 临时浏览器配置、Vite 缓存，结束自动清理（异常见 errors）。真实 React + 隔离合成账号、已选目录、A 暂停订阅/B 未开启/C 已移除。照片用真实 localStorage，原生状态仅夹具 sessionStorage 跨刷新；非 Rust 持久化、联网或真机验收。
- SHA-256（脚本 files 清单：入口、锁文件、三脚本、src 的 ts/tsx/css，按路径排序后路径+NUL+内容）：${before} → ${after}。
- 预期：右键 B 查看本群规则并取消；设置→下载规则全局视频、A 暂停索引、去重 A 继承待确认/B 覆盖继续；媒体目录→均衡；传输与额度→关闭。整页重载回访无回写；仅预期五笔 IPC 写入，无下载或外联。失败定位见 errors 和末次动作；待主代理核验。
- ${stats}；脱敏轨迹（按阶段记录可见控件、IPC 次数及写入）：

    ${line}

`,{flag:'wx'});
log(`[H1 ${status}](tests/${name})，${stats}；${code?errors.join('；'):'待主代理独验'}。`);
console.log(name,stats,line);
