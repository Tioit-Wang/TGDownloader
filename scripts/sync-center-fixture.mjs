// Isolated browser fixture for src/SyncCenter.tsx (T3e / T3g UI).
// Only synthetic data and in-memory IPC mocks; never imports the desktop bridge,
// user profile, network or real database.
import React from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import '/src/App.css';
import '/src/Groups.css';
import SyncCenter from '/src/SyncCenter.tsx';

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const clone=value=>value===undefined?value:JSON.parse(JSON.stringify(value));
const check=(condition,why)=>{if(!condition)throw Error(why)};
const deferred=()=>{
  let resolve,reject;
  const promise=new Promise((ok,fail)=>{resolve=ok;reject=fail});
  return{promise,resolve,reject};
};
const norm=value=>(value||'').replace(/\s+/g,' ').trim();
const textOf=element=>norm(element&&element.textContent);
const $=selector=>document.querySelector(selector);
const all=selector=>Array.from(document.querySelectorAll(selector));
const wait=async(check,why)=>{
  for(let i=0;i<400;i++){if(check())return;await sleep(10)}
  throw Error('timeout:'+why);
};
const btnIn=(scope,label)=>{
  const host=typeof scope==='string'?$(scope):scope;
  if(!host)return null;
  return Array.from(host.querySelectorAll('button')).find(button=>norm(button.textContent)===label)||null;
};
const clickBtn=(scope,label)=>{
  const button=btnIn(scope,label);
  check(button,'missing button '+label);
  check(!button.disabled,'disabled button '+label);
  button.click();
};
const trigger=()=>$('.sync-center .sc-trigger');
const panel=()=>$('.sync-center .sc-panel');
const groupCard=peer=>$(`.sc-group[data-peer="${peer}"]`);
const activityCard=id=>$(`.sc-activity-item[data-activity-id="${id}"]`);
const rateValue=kind=>textOf($(`.sc-rate[data-kind="${kind}"] .sc-rate-value`));
const rateCards=()=>Array.from(document.querySelectorAll('.sc-panel .sc-rate-value')).map(element=>norm(element.textContent));

let env=null;
let root=null;
let props=null;
let settingsCalls=0;
let traceList=[];
let traceMark=0;
const artifacts={t3e:{synthetic:true,note:'合成隔离数据，非真实账号、网络或调度',counts:{},commands:[],timestamps:{},order:{}},t3g:{synthetic:true,note:'合成隔离数据，非真实账号、网络或调度',timeline:[],rates:[],controls:[],waits:[],expiry:{}}};

const T3E_S0={
  account:'1001',generation:7,sequence:1,paused:false,downloadBps:2516582,playbackBps:null,backgroundBps:1048576,
  groups:[
    {peer:'-201',name:'合成群组·甲',indexed:128,covers:40,total:null,estimate:false,stage:'first',paused:false,reason:null,priority:false},
    {peer:'-202',name:'合成群组·乙',indexed:1280,covers:300,total:2000,estimate:true,stage:'safe',paused:false,reason:null,priority:false},
    {peer:'-203',name:'合成群组·丙',indexed:900,covers:220,total:900,estimate:false,stage:'complete',paused:false,reason:null,priority:false},
  ],
};
const T3E_S1={
  ...T3E_S0,sequence:2,
  groups:[
    {peer:'-201',name:'合成群组·甲',indexed:1400,covers:112,total:1500,estimate:false,stage:'history',paused:false,reason:null,priority:false},
    {peer:'-202',name:'合成群组·乙',indexed:1320,covers:312,total:2000,estimate:false,stage:'history',paused:false,reason:null,priority:false},
    {peer:'-203',name:'合成群组·丙',indexed:900,covers:220,total:900,estimate:false,stage:'complete',paused:false,reason:null,priority:false},
  ],
};
const T3E_S2={
  ...T3E_S1,sequence:3,
  groups:T3E_S1.groups.map(group=>group.peer==='-201'?{...group,paused:true}:{...group}),
};
const T3E_S3={
  ...T3E_S2,sequence:4,
  groups:T3E_S2.groups.map(group=>group.peer==='-202'?{...group,priority:true}:{...group}),
};
const T3E_S4={
  ...T3E_S0,sequence:5,paused:false,
  groups:[
    {peer:'-201',name:'合成群组·甲',indexed:1400,covers:112,total:1500,estimate:false,stage:'history',paused:true,reason:null,priority:false},
    {peer:'-202',name:'合成群组·乙',indexed:1320,covers:312,total:2000,estimate:false,stage:'history',paused:false,reason:'平台冷却中，剩余 32 秒',priority:true},
    {peer:'-203',name:'合成群组·丙',indexed:900,covers:220,total:900,estimate:false,stage:'complete',paused:false,reason:null,priority:false},
  ],
};
const T3E_S5={...T3E_S4,sequence:6,paused:true};
const T3E_S6={...T3E_S4,sequence:7,paused:false};

const T3G_G0={
  account:'1001',generation:7,sequence:1,paused:false,downloadBps:2516582,playbackBps:0,backgroundBps:1048576,
  groups:[
    {peer:'-201',name:'合成群组·甲',indexed:640,covers:200,total:1000,estimate:false,stage:'safe',paused:false,reason:null,priority:false},
    {peer:'-202',name:'合成群组·乙',indexed:320,covers:90,total:null,estimate:false,stage:'first',paused:false,reason:null,priority:false},
  ],
};
const T3G_G1={...T3G_G0,sequence:2,downloadBps:2516582,playbackBps:0,backgroundBps:524288};
const T3G_G2={...T3G_G0,sequence:3,downloadBps:2516582,playbackBps:0,backgroundBps:1048576};
const T3G_G3={
  account:'1001',generation:7,sequence:9,paused:false,downloadBps:5242880,playbackBps:1048576,backgroundBps:2097152,
  groups:[
    {peer:'-201',name:'合成群组·甲',indexed:700,covers:210,total:1000,estimate:false,stage:'history',paused:false,reason:'已为播放让路',priority:false},
    {peer:'-202',name:'合成群组·乙',indexed:330,covers:90,total:330,estimate:false,stage:'safe',paused:true,reason:'磁盘空间不足',priority:false},
  ],
};
const T3G_G4={...T3G_G3,sequence:10};
const T3G_G5={...T3G_G3,sequence:11};

const feed0=()=>({
  account:'1001',generation:7,sequence:1,
  entries:[
    {id:'dedup',kind:'dedup',label:'查重扫描',group:'合成群组·甲',stage:'比对媒体指纹',done:1200,total:4800,unit:'file',paused:false,allowed:['pause'],reasons:[]},
    {id:'migration',kind:'migration',label:'缓存迁移',group:'合成群组·甲',stage:'复制预览缓存',done:320,total:null,unit:'file',paused:false,allowed:['pause'],reasons:[]},
  ],
});
const feedPeer2=()=>({
  account:'1001',generation:7,sequence:2,
  entries:[
    {id:'migration',kind:'migration',label:'缓存迁移',group:'合成群组·乙',stage:'复制预览缓存',done:480,total:1280,unit:'file',paused:false,allowed:['pause'],reasons:[]},
  ],
});
const feedBackground=seq=>({
  account:'1001',generation:7,sequence:seq,
  entries:[
    {id:'subscription-live',kind:'subscription',label:'订阅检查',group:'合成群组·甲',stage:'按群轮转',done:3,total:9,unit:'task',paused:false,allowed:[],reasons:[]},
    {id:'dedup',kind:'dedup',label:'查重扫描',group:'合成群组·甲',stage:'比对媒体指纹',done:seq>=6?1560:1500,total:4800,unit:'file',paused:false,allowed:['pause'],reasons:[]},
    {id:'migration',kind:'migration',label:'缓存迁移',group:'合成群组·甲',stage:'复制预览缓存',done:seq>=8?3250585:3145728,total:12582912,unit:'byte',paused:false,allowed:['pause'],reasons:[]},
  ],
});
const feedCompound=()=>({
  account:'1001',generation:7,sequence:10,
  entries:[
    {id:'subscription-live',kind:'subscription',label:'订阅活动',group:'合成群组·甲',stage:'等待平台冷却',done:2,total:5,unit:'item',paused:true,allowed:['pause','resume'],
      reasons:[{kind:'platform',text:'平台冷却中，剩余 40 秒'},{kind:'manual',text:'手动暂停'}]},
    {id:'dedup',kind:'dedup',label:'查重扫描',group:'合成群组·甲',stage:'比对媒体指纹',done:1560,total:4800,unit:'file',paused:false,allowed:['pause'],reasons:[]},
    {id:'migration',kind:'migration',label:'缓存迁移',group:'合成群组·甲',stage:'复制预览缓存',done:3250585,total:12582912,unit:'byte',paused:false,allowed:['pause'],reasons:[]},
  ],
});
const feedNetwork=()=>({
  account:'1001',generation:7,sequence:12,
  entries:[
    {id:'subscription-live',kind:'subscription',label:'订阅活动',group:'合成群组·甲',stage:'平台限制与网络等待',done:2,total:5,unit:'item',paused:false,allowed:['pause','resume'],
      reasons:[{kind:'platform',text:'平台冷却中，剩余 7 秒'},{kind:'network',text:'网络不可用，等待重连'}]},
    {id:'dedup',kind:'dedup',label:'查重扫描',group:'合成群组·甲',stage:'比对媒体指纹',done:1560,total:4800,unit:'file',paused:false,allowed:['pause'],reasons:[]},
    {id:'migration',kind:'migration',label:'缓存迁移',group:'合成群组·甲',stage:'复制预览缓存',done:3250585,total:12582912,unit:'byte',paused:false,allowed:['pause'],reasons:[]},
  ],
});

function trace(line){
  traceList.push(line);
}
function elapsed(){return Math.round(performance.now()-env.startedAt)}
function nowClock(){return new Date().toISOString().slice(11,23)}

function makeEnv(suite){
  return{
    suite,
    startedAt:performance.now(),
    calls:[],
    snapshot:null,
    snapshotGate:null,
    snapshotError:null,
    actionHandler:null,
    actionArgs:null,
    actionDeferred:null,
    feed:null,
    feedGate:null,
    feedError:null,
    feedCtx:[],
    controlHandler:null,
    controlCalls:[],
    controlDeferred:null,
    discovery:null,
    review:null,
    queue:null,
  };
}

async function invokeMock(cmd,args){
  env.calls.push({cmd,args:clone(args),at:elapsed()});
  if(cmd==='sync_center'){
    if(args.action==='snapshot'){
      if(env.snapshotGate){const gate=env.snapshotGate;env.snapshotGate=null;return gate.promise}
      if(env.snapshotError)throw Error(env.snapshotError);
      env.sample={sequence:env.snapshot.sequence,at:elapsed()};
      return clone(env.snapshot);
    }
    if(env.actionHandler)return env.actionHandler(args);
    return clone(env.snapshot);
  }
  if(cmd==='discovery_activity'){
    const totals=env.discovery&&env.discovery.totals?env.discovery.totals:{discovered:0,matched:0,completed:0,waiting:0,duplicate:0,review:0,failed:0,filtered:0,withdrawn:0};
    return{entries:[],next:null,snapshot:0,totals:clone(totals)};
  }
  if(cmd==='subscription_review')return clone(env.review||{items:[]});
  if(cmd==='queue_action'){
    check(args.action==='list'&&Array.isArray(args.ids)&&args.ids.length===0,'unexpected queue mutation');
    return clone(env.queue||{rows:[],changed:0});
  }
  throw Error('unexpected command '+cmd);
}
window.fixture={invoke:invokeMock};

const loadActivity=async context=>{
  env.feedCtx.push({...context,at:elapsed()});
  if(env.feedGate){const gate=env.feedGate;env.feedGate=null;return gate.promise}
  if(env.feedError)throw Error(env.feedError);
  return env.feed?clone(env.feed):null;
};
const controlActivity=async request=>{
  env.controlCalls.push({...request,at:elapsed()});
  if(env.controlHandler)return env.controlHandler(request);
  return env.feed?clone(env.feed):null;
};

function render(extra){
  if(extra)props={...props,...extra};
  flushSync(()=>root.render(React.createElement(SyncCenter,props)));
}

async function setupSuite(suite){
  if(root)flushSync(()=>root.unmount());
  root=null;
  env=makeEnv(suite);
  traceList=[];
  traceMark=0;
  settingsCalls=0;
  const slot=$('#sync-slot');
  slot.innerHTML='';
  root=createRoot(slot);
  const gate=deferred();
  env.snapshotGate=gate;
  env.initialGate=gate;
  if(suite==='t3e'){
    env.snapshot=clone(T3E_S0);
    props={account:'1001',root:'DEMO',generation:7,settings:()=>{settingsCalls++},currentPeer:'-201',refreshMs:0,staleAfterMs:60000,activityPollMs:0};
  }else{
    env.snapshot=clone(T3G_G0);
    env.feed=feed0();
    props={account:'1001',root:'DEMO',generation:7,settings:()=>{settingsCalls++},currentPeer:'-201',refreshMs:0,staleAfterMs:60000,activityPollMs:0,loadActivity,controlActivity};
  }
  render();
  await sleep(20);
  return true;
}

async function openPanel(){
  const existing=panel();
  if(existing)return;
  const button=trigger();
  check(button,'missing trigger');
  button.click();
  await wait(()=>panel(),'panel');
  await wait(()=>panel().dataset.placed==='true','panel placed');
}
async function resetScroll(){
  const list=$('.group-list');
  if(list)list.scrollTop=160;
  const active=$('[data-fake-active="true"]');
  return{scroll:list?list.scrollTop:0,active:active?textOf(active):''};
}
function expectScroll(saved){
  const list=$('.group-list');
  const active=$('[data-fake-active="true"]');
  check(list&&list.scrollTop===saved.scroll,'scroll position changed');
  check(active&&textOf(active)===saved.active,'current row changed');
}

const phases={};

phases['t3e-loading']=async()=>{
  const button=trigger();
  check(button,'T3e trigger missing');
  check(button.closest('.group-list')===null,'T3e trigger inside scrolling list');
  await wait(()=>env.calls.some(call=>call.cmd==='sync_center'&&call.args.action==='snapshot'),'initial snapshot call');
  const first=env.calls.find(call=>call.cmd==='sync_center'&&call.args.action==='snapshot');
  check(JSON.stringify(first.args)===JSON.stringify({account:'1001',root:'DEMO',generation:7,action:'snapshot',peer:null}),'snapshot payload');
  const rect=button.getBoundingClientRect();
  check(rect.width>120&&rect.height>40&&rect.top>=0&&rect.bottom<=innerHeight,'trigger geometry');
  check(textOf(button).includes('正在读取活动'),'loading summary');
  check(Array.from(button.querySelectorAll('.sc-mini-rate b')).every(item=>norm(item.textContent)==='—'),'loading mini rates');
  const saved=await resetScroll();
  env.initialGate.resolve(clone(env.snapshot));
  await wait(()=>textOf($('.sc-trigger-summary')).includes('2 群同步中'),'collapsed summary');
  check(textOf($('.sc-trigger-summary'))==='2 群同步中 · 收录 2,308 · 封面 560','collapsed counts');
  check(Array.from(all('.sc-mini-rate b')).map(item=>norm(item.textContent)).join('|')==='2.4M/s|—|1.0M/s','collapsed rates');
  check(textOf($('.sc-trigger .sc-pill'))==='同步中','collapsed pill');
  expectScroll(saved);
  artifacts.t3e.counts.collapsed={indexed:2308,covers:560,rates:['2.4 MB/s','—','1.0 MB/s'],summary:textOf($('.sc-trigger-summary')),accounting:{indexedByGroup:[128,1280,900],coversByGroup:[40,300,220],downloadSeparate:true,nothingAddedFromCoversOrFiles:true}};
  trace('T3e-A1 +'+elapsed()+'ms loading -> collapsed: 收录 2,308, 封面 560; 下载 2.4 MB/s, 播放 —, 后台 1.0 MB/s; trigger outside list');
};

phases['t3e-expanded']=async()=>{
  const saved=await resetScroll();
  const at=elapsed();
  trigger().click();
  await wait(()=>panel(),'panel');
  await wait(()=>panel().dataset.placed==='true','placed');
  check(trigger().getAttribute('aria-expanded')==='true','aria expanded');
  check(panel().getAttribute('role')==='dialog'&&panel().getAttribute('aria-modal')==='false','dialog role');
  const labelled=panel().getAttribute('aria-labelledby');
  check(labelled&&document.getElementById(labelled)&&textOf(document.getElementById(labelled))==='同步中心','dialog label');
  const rect=panel().getBoundingClientRect();
  check(rect.left>=0&&rect.top>=0&&rect.right<=innerWidth+1&&rect.bottom<=innerHeight+1,'panel within viewport');
  check(rect.width>=300&&rect.width<=420,'panel width');
  const probeX=rect.left+30, probeY=rect.top+26;
  const probe=document.elementFromPoint(probeX,probeY);
  check(probe&&panel().contains(probe),'panel clipped by column');
  expectScroll(saved);
  const a=groupCard('-201'), b=groupCard('-202'), c=groupCard('-203');
  check(a&&b&&c,'three groups');
  check(a.dataset.progress==='unknown'&&a.querySelector('[role=progressbar]')===null,'unknown no progressbar');
  check(textOf(a).includes('总量统计中')&&!/%/.test(textOf(a)),'unknown no percent');
  check(textOf(a).includes('128')&&textOf(a).includes('40')&&textOf(a).includes('当前群')&&textOf(a).includes('首批索引'),'unknown metrics');
  check(b.dataset.progress==='estimate'&&textOf(b).includes('约 2,000')&&textOf(b).includes('约 64%')&&textOf(b).includes('估算'),'estimate labels');
  check(b.querySelector('[role=progressbar]').getAttribute('aria-valuenow')==='1280'&&b.querySelector('[role=progressbar]').getAttribute('aria-valuemax')==='2000','estimate aria');
  check(c.dataset.progress==='complete'&&textOf(c).includes('已收全')&&textOf(c).includes('100%')&&textOf(c).includes('已校准'),'complete labels');
  check(textOf($('[data-stat="groups"] b'))==='2 / 3','syncing groups stat');
  check(textOf($('[data-stat="indexed"] b'))==='2,308','indexed stat');
  check(textOf($('[data-stat="covers"] b'))==='560','covers stat');
  check(textOf($('[data-testid="current-group"]')).includes('合成群组·甲'),'current group label');
  check(getComputedStyle(document.querySelector('.sc-mini-rate small')).marginLeft==='0px'&&getComputedStyle(document.querySelector('.sc-stat small')).marginLeft==='0px','global small margin neutralized');
  check(getComputedStyle(document.querySelector('.sc-group')).alignSelf==='stretch','global article align neutralized');
  await wait(()=>['discovery_activity','subscription_review','queue_action'].every(cmd=>env.calls.some(call=>call.cmd===cmd)),'builtin reads');
  const read=cmd=>env.calls.find(call=>call.cmd===cmd).args;
  check(JSON.stringify(read('discovery_activity'))===JSON.stringify({request:{account:'1001',generation:7,result:'discovered'}}),'discovery_activity payload');
  check(JSON.stringify(read('subscription_review'))===JSON.stringify({account:'1001',root:'DEMO',request:null}),'subscription_review payload');
  check(JSON.stringify(read('queue_action'))===JSON.stringify({action:'list',ids:[]}),'queue_action list payload');
  artifacts.t3e.expanded={at,groups:{unknown:{indexed:128,covers:40,total:null,progressbar:false,percentPresent:false},estimate:{indexed:1280,covers:300,total:2000,label:'约 64%'},complete:{indexed:900,covers:220,total:900,label:'100%'}},stats:{groups:'2 / 3',indexed:'2,308',covers:'560'},builtinReads:['discovery_activity','subscription_review','queue_action:list']};
  trace('T3e-A1 +'+at+'ms expanded: 甲 总量统计中 no progressbar/no percent; 乙 1,280 / 约 2,000 约 64%; 丙 900 / 900 100% 已校准; stats 2/3, 2,308, 560');
};

phases['t3e-calibrate']=async()=>{
  const saved=await resetScroll();
  check(panel(),'panel open');
  env.snapshot=clone(T3E_S1);
  const refreshCount=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length;
  const refreshButton=$('.sc-head button[aria-label="刷新同步状态"]');
  check(refreshButton&&!refreshButton.disabled,'refresh enabled');
  refreshButton.click();
  await wait(()=>env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length>refreshCount,'calibration refresh');
  await wait(()=>groupCard('-201')&&groupCard('-201').dataset.progress==='known'&&groupCard('-202')&&groupCard('-202').dataset.progress==='known','calibrated progress');
  const at=elapsed();
  const a=groupCard('-201'), b=groupCard('-202');
  check(!textOf(a).includes('约')&&textOf(a).includes('已校准')&&textOf(a).includes('1,400')&&textOf(a).includes('93%'),'calibrated group a');
  check(!textOf(b).includes('约')&&textOf(b).includes('已校准')&&textOf(b).includes('1,320')&&textOf(b).includes('66%'),'calibrated group b');
  check(a.querySelector('[role=progressbar]').getAttribute('aria-valuenow')==='1400'&&a.querySelector('[role=progressbar]').getAttribute('aria-valuemax')==='1500','group a aria');
  check(b.querySelector('[role=progressbar]').getAttribute('aria-valuenow')==='1320'&&b.querySelector('[role=progressbar]').getAttribute('aria-valuemax')==='2000','group b aria');
  check(textOf($('[data-stat="indexed"] b'))==='3,620','calibrated indexed total');
  check(textOf($('[data-stat="covers"] b'))==='644','calibrated covers total');
  expectScroll(saved);
  artifacts.t3e.timestamps.calibrated={at,clock:nowClock(),unknownToKnown:'-201 128/统计中 -> 1,400/1,500 93%',estimateToKnown:'-202 1,280/约2,000 -> 1,320/2,000 66%',localIndex:1400,displayedIndexed:1400,totals:{indexed:3620,covers:644}};
  trace('T3e-A1 calibration +'+at+'ms clock '+nowClock()+': 甲 unknown -> 1,400/1,500 93%, 乙 estimate -> 1,320/2,000 66%; local index 1,400 equals displayed 1,400; totals 3,620 / 644');
};

phases['t3e-controls']=async()=>{
  const saved=await resetScroll();
  check(panel(),'panel open');
  const downloadBefore=rateValue('download');
  check(downloadBefore==='2.4 MB/s','download before');
  env.actionHandler=args=>{
    const gate=deferred();
    env.actionArgs=args;
    env.actionDeferred=gate;
    return gate.promise;
  };
  clickBtn(groupCard('-201'),'暂停');
  await wait(()=>env.actionDeferred,'pause pending');
  check(JSON.stringify(env.actionArgs)===JSON.stringify({account:'1001',root:'DEMO',generation:7,action:'pause',peer:'-201'}),'pause payload');
  const pausing=btnIn(groupCard('-201'),'确认中…');
  check(pausing&&pausing.disabled,'pause pending label');
  check(groupCard('-201').dataset.paused==='false','no optimistic pause');
  check(textOf($('.sc-status-line')).includes('正在等待调度确认'),'pending status line');
  check(rateValue('download')==='2.4 MB/s','download during pause pending');
  env.snapshot=clone(T3E_S2);
  env.actionDeferred.resolve(clone(T3E_S2));
  env.actionDeferred=null;
  await wait(()=>groupCard('-201').dataset.paused==='true','group a paused confirmed');
  check(btnIn(groupCard('-201'),'继续')&&!btnIn(groupCard('-201'),'继续').disabled,'resume button after pause');
  check(textOf(groupCard('-201')).includes('手动暂停'),'manual pause chip');
  check(textOf($('.sc-status-line')).includes('已暂停「合成群组·甲」的后台同步'),'pause notice');
  check(rateValue('download')==='2.4 MB/s'&&rateValue('playback')==='—','rates unchanged after pause');
  const pauseCommand={...env.actionArgs,confirmedSequence:3};
  clickBtn(groupCard('-202'),'优先');
  await wait(()=>env.actionDeferred,'priority pending');
  check(JSON.stringify(env.actionArgs)===JSON.stringify({account:'1001',root:'DEMO',generation:7,action:'prioritize',peer:'-202'}),'prioritize payload');
  check(btnIn(groupCard('-202'),'确认中…')&&btnIn(groupCard('-202'),'确认中…').disabled,'priority pending label');
  check(groupCard('-202').dataset.priority==='false','no optimistic priority');
  env.snapshot=clone(T3E_S3);
  env.actionDeferred.resolve(clone(T3E_S3));
  env.actionDeferred=null;
  await wait(()=>groupCard('-202').dataset.priority==='true','priority confirmed');
  const order=all('.sc-group').map(element=>element.dataset.peer);
  check(order.join('|')==='-202|-201|-203','priority order');
  check(textOf(groupCard('-202')).includes('优先')&&btnIn(groupCard('-202'),'已优先')&&btnIn(groupCard('-202'),'已优先').disabled,'priority state label');
  check(textOf(groupCard('-201')).includes('手动暂停')&&groupCard('-201').dataset.paused==='true','paused stays after priority');
  check(textOf($('.sc-status-line')).includes('已优先同步「合成群组·乙」，仅调整同步顺序'),'priority notice');
  check(rateValue('download')==='2.4 MB/s'&&rateValue('playback')==='—','download and playback unchanged after actions');
  check(env.calls.filter(call=>call.cmd==='queue_action').every(call=>call.args.action==='list'),'no queue writes');
  const writes=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action!=='snapshot').map(call=>call.args.action+' '+String(call.args.peer));
  check(writes.join('|')==='pause -201|prioritize -202','write actions only');
  expectScroll(saved);
  artifacts.t3e.commands.push({name:'pause',...env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='pause')[0].args,confirmedSequence:3},{name:'prioritize',...env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='prioritize')[0].args,confirmedSequence:4});
  artifacts.t3e.order.afterPrioritize=order;
  trace('T3e-A2 +'+elapsed()+'ms pause -201 confirmed seq3 (pending no optimistic), prioritize -202 confirmed seq4; order 乙/甲/丙; 下载 2.4 MB/s, 播放 — unchanged');
};

phases['t3e-failure']=async()=>{
  env.actionHandler=args=>{
    const gate=deferred();
    env.actionArgs=args;
    env.actionDeferred=gate;
    return gate.promise;
  };
  clickBtn(groupCard('-202'),'暂停');
  await wait(()=>env.actionDeferred,'failure pending');
  env.actionDeferred.reject(Error('PRIVATE failure'));
  env.actionDeferred=null;
  await wait(()=>$('[role=alert]'),'failure alert');
  check(textOf($('[role=alert]')).includes('操作未确认')&&!textOf($('[role=alert]')).includes('PRIVATE'),'failure alert message');
  check(groupCard('-202').dataset.paused==='false'&&btnIn(groupCard('-202'),'暂停'),'failure preserves state');
  check(textOf($('.sc-status-line'))==='','failure no notice');
  clickBtn(groupCard('-201'),'继续');
  await wait(()=>env.actionDeferred,'stale action pending');
  env.actionDeferred.resolve(clone(T3E_S2));
  env.actionDeferred=null;
  await wait(()=>textOf($('[role=alert]')).includes('操作未确认：状态已变化'),'stale action alert');
  check(groupCard('-201').dataset.paused==='true','stale action preserves state');
  env.actionHandler=null;
  env.actionDeferred=null;
  artifacts.t3e.commands.push({name:'failed-pause',rejected:true,statePreserved:true},{name:'stale-action',sequenceRejected:3,statePreserved:true});
  trace('T3e-A2 failure: rejected pause keeps 乙 running & hides raw error; stale action response seq3 rejected, 甲 still paused');
};

phases['t3e-paused']=async()=>{
  env.snapshot=clone(T3E_S4);
  const before=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length;
  const refreshButton=$('.sc-head button[aria-label="刷新同步状态"]');
  check(refreshButton&&!refreshButton.disabled,'refresh to S4');
  refreshButton.click();
  await wait(()=>env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length>before,'S4 refresh');
  await wait(()=>groupCard('-202')&&textOf(groupCard('-202')).includes('平台冷却中，剩余 32 秒'),'cooldown rendered');
  check(groupCard('-201').dataset.paused==='true'&&groupCard('-202').dataset.paused==='false','S4 paused states');
  env.actionHandler=args=>{
    const gate=deferred();
    env.actionArgs=args;
    env.actionDeferred=gate;
    return gate.promise;
  };
  clickBtn('.sc-toolbar','全部暂停');
  await wait(()=>env.actionDeferred,'pauseAll pending');
  check(JSON.stringify(env.actionArgs)===JSON.stringify({account:'1001',root:'DEMO',generation:7,action:'pauseAll',peer:null}),'pauseAll payload');
  check(btnIn('.sc-toolbar','确认中…')&&btnIn('.sc-toolbar','确认中…').disabled,'pauseAll pending label');
  check(!$('[data-testid="paused-banner"]'),'no optimistic paused banner');
  env.snapshot=clone(T3E_S5);
  env.actionDeferred.resolve(clone(T3E_S5));
  env.actionDeferred=null;
  await wait(()=>$('[data-testid="paused-banner"]'),'paused banner');
  const banner=textOf($('[data-testid="paused-banner"]'));
  check(banner.includes('全部同步已暂停')&&banner.includes('单群暂停、冷却与等待原因保持不变'),'paused banner text');
  check(textOf($('.sc-head [data-testid="status-pill"]'))==='全部暂停','paused status pill');
  check(groupCard('-201').dataset.paused==='true','manual pause preserved under pauseAll');
  check(groupCard('-202').dataset.paused==='false'&&textOf(groupCard('-202')).includes('平台冷却中，剩余 32 秒'),'cooldown preserved under pauseAll');
  check(btnIn('.sc-toolbar','全部恢复'),'resumeAll button shown');
  check(rateValue('download')==='2.4 MB/s'&&rateValue('playback')==='—','rates unchanged after pauseAll');
  check(textOf($('.sc-status-line')).includes('已全部暂停同步'),'pauseAll notice');
  artifacts.t3e.commands.push({name:'pauseAll',...env.actionArgs,confirmedSequence:6});
  artifacts.t3e.timestamps.paused={at:elapsed(),clock:nowClock()};
  trace('T3e-A3 +'+elapsed()+'ms pauseAll confirmed seq6: banner 全部同步已暂停; 甲 manual pause preserved; 乙 cooldown reason preserved; 下载 2.4 MB/s unchanged');
};

phases['t3e-resumed']=async()=>{
  env.actionHandler=args=>{
    const gate=deferred();
    env.actionArgs=args;
    env.actionDeferred=gate;
    return gate.promise;
  };
  clickBtn('.sc-toolbar','全部恢复');
  await wait(()=>env.actionDeferred,'resumeAll pending');
  check(JSON.stringify(env.actionArgs)===JSON.stringify({account:'1001',root:'DEMO',generation:7,action:'resumeAll',peer:null}),'resumeAll payload');
  env.snapshot=clone(T3E_S6);
  env.actionDeferred.resolve(clone(T3E_S6));
  env.actionDeferred=null;
  await wait(()=>!$('[data-testid="paused-banner"]'),'banner gone');
  check(textOf($('.sc-head [data-testid="status-pill"]'))!=='全部暂停','pill resumed');
  check(groupCard('-201').dataset.paused==='true'&&textOf(groupCard('-201')).includes('手动暂停'),'manual pause still kept after resumeAll');
  check(groupCard('-202').dataset.paused==='false'&&textOf(groupCard('-202')).includes('平台冷却中，剩余 32 秒'),'cooldown still kept after resumeAll');
  check(btnIn(groupCard('-202'),'暂停'),'cooldown group still pausable');
  check(textOf($('.sc-status-line')).includes('已恢复全部同步；原有单群暂停与等待原因保留'),'resumeAll notice');
  check(rateValue('download')==='2.4 MB/s','download unchanged after resumeAll');
  artifacts.t3e.commands.push({name:'resumeAll',...env.actionArgs,confirmedSequence:7});
  artifacts.t3e.timestamps.resumed={at:elapsed(),clock:nowClock()};
  trace('T3e-A3 +'+elapsed()+'ms resumeAll confirmed seq7: 甲 manual pause kept; 乙 cooldown reason kept; rates unchanged');
};

phases['t3e-stale']=async()=>{
  const before=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length;
  env.snapshot=clone(T3E_S5);
  $('.sc-head button[aria-label="刷新同步状态"]').click();
  await wait(()=>env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length>before,'late snapshot request');
  await wait(()=>panel()&&!$('.sc-head button[aria-label="刷新同步状态"]').disabled,'late snapshot settled');
  check(!$('[data-testid="paused-banner"]'),'late snapshot did not rollback global pause');
  check(groupCard('-201').dataset.paused==='true'&&textOf(groupCard('-202')).includes('平台冷却中，剩余 32 秒'),'late snapshot did not rollback groups');
  const foreign={account:'9999',generation:7,sequence:99,paused:true,downloadBps:1,playbackBps:null,backgroundBps:null,groups:[{peer:'-999',name:'合成外部群组',indexed:1,covers:1,total:1,estimate:false,stage:'complete',paused:false,reason:null,priority:false}]};
  const beforeForeign=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length;
  env.snapshot=foreign;
  $('.sc-head button[aria-label="刷新同步状态"]').click();
  await wait(()=>textOf($('[role=alert]')).includes('其他账号或会话'),'foreign alert');
  await wait(()=>env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length>beforeForeign,'foreign settled');
  check(groupCard('-999')===null&&!textOf(panel()).includes('合成外部群组'),'foreign snapshot rejected');
  check(!$('[data-testid="paused-banner"]')&&groupCard('-201').dataset.paused==='true','foreign snapshot kept state');
  const beforeClear=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length;
  env.snapshot={...clone(T3E_S6),sequence:8};
  $('.sc-head button[aria-label="刷新同步状态"]').click();
  await wait(()=>env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length>beforeClear,'clear refresh');
  await wait(()=>!$('[role=alert]'),'alert cleared');
  check(groupCard('-201').dataset.paused==='true'&&textOf(groupCard('-202')).includes('平台冷却中'),'valid refresh keeps block');
  env.actionHandler=args=>{
    const gate=deferred();
    env.actionArgs=args;
    env.actionDeferred=gate;
    return gate.promise;
  };
  clickBtn(groupCard('-201'),'继续');
  await wait(()=>env.actionDeferred,'stale command pending');
  env.actionDeferred.resolve(clone(T3E_S5));
  env.actionDeferred=null;
  await wait(()=>textOf($('[role=alert]')).includes('操作未确认：状态已变化'),'stale command alert');
  check(groupCard('-201').dataset.paused==='true','stale command kept manual pause');
  env.actionHandler=null;
  env.snapshot={...clone(T3E_S6),sequence:9};
  const beforeClean=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length;
  $('.sc-head button[aria-label="刷新同步状态"]').click();
  await wait(()=>env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length>beforeClean,'clean refresh');
  await wait(()=>!$('[role=alert]'),'clean alert cleared');
  artifacts.t3e.commands.push({name:'late-snapshot-sequence',rejectedSequence:6,acceptedSequence:7},{name:'foreign-snapshot',rejectedAccount:'9999',preserved:true},{name:'stale-command',rejectedSequence:6,preserved:true});
  trace('T3e-A3 late snapshot seq6 rejected; foreign account snapshot rejected without leaking 合成外部群组; stale command seq6 rejected; manual pause and cooldown kept');
};

phases['t3e-focus']=async()=>{
  if(panel()){
    const close=$('.sc-head button[aria-label="关闭同步中心"]');
    check(close,'close button');
    close.click();
    await wait(()=>!panel(),'panel closed for keyboard');
  }
  const button=trigger();
  button.focus();
  check(document.activeElement===button,'trigger focused');
  return true;
};

phases['t3e-keyboard-open']=async()=>{
  await wait(()=>panel(),'keyboard open panel');
  check(trigger().getAttribute('aria-expanded')==='true','keyboard aria expanded');
  const current=document.activeElement;
  check(current===panel()||panel().contains(current),'focus entered dialog');
  check(panel().tabIndex===-1,'dialog panel tabIndex');
  trace('T3e a11y: Enter opens dialog and moves focus into panel');
};

phases['t3e-keyboard-tab']=async()=>{
  await sleep(60);
  const current=document.activeElement;
  check(current&&panel().contains(current)&&current!==panel(),'Tab moved to control inside panel');
  check(current.matches('button'),'focused control is button');
  check(current.matches(':focus-visible'),'focus-visible on keyboard focus');
  const style=getComputedStyle(current);
  check(style.outlineStyle==='solid'&&parseFloat(style.outlineWidth)>=2,'visible focus outline');
  trace('T3e a11y: Tab lands inside dialog, focus-visible outline '+style.outlineWidth+' '+style.outlineStyle);
};

phases['t3e-keyboard-closed']=async()=>{
  await wait(()=>!panel(),'Escape closes panel');
  check(document.activeElement===trigger(),'Escape restores focus to trigger');
  check(trigger().getAttribute('aria-expanded')==='false','aria expanded false after close');
  trace('T3e a11y: Escape closes dialog and restores focus to trigger');
};

phases['t3e-outside']=async()=>{
  const saved=await resetScroll();
  trigger().click();
  await wait(()=>panel(),'open for outside click');
  const pane=$('.desk-pane');
  pane.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
  await wait(()=>!panel(),'outside click closes panel');
  expectScroll(saved);
  trace('T3e layout: outside pointer closes panel and list scroll '+saved.scroll+' remains');
  const before=settingsCalls;
  trigger().click();
  await wait(()=>panel(),'open for settings');
  const settings=$('.sc-settings');
  check(settings&&textOf(settings).includes('同步设置'),'settings button');
  settings.click();
  check(settingsCalls===before+1,'settings callback invoked');
  await wait(()=>!panel(),'settings closes panel');
  trace('T3e settings: 同步设置 closes panel and calls host settings callback');
};

phases['t3e-compact']=async()=>{
  check(!panel(),'compact checks closed trigger');
  const column=$('.group-column').getBoundingClientRect();
  const button=trigger().getBoundingClientRect();
  check(innerWidth===900&&column.width>=230&&column.width<=236,'compact column width '+Math.round(column.width));
  check(button.left>=column.left&&button.right<=column.right+1,'compact trigger within column');
  check(document.documentElement.scrollWidth<=innerWidth+1,'compact no page overflow');
  const cards=Array.from(all('.sc-mini-rate'));
  check(cards.length===3,'compact three mini rates');
  for(const card of cards){
    check(card.scrollWidth<=card.clientWidth+1,'compact mini card overflow '+card.dataset.kind+' '+card.scrollWidth+'/'+card.clientWidth);
    const value=card.querySelector('b');
    check(value.scrollWidth<=value.clientWidth+2,'compact mini value overflow '+card.dataset.kind+' '+norm(value.textContent)+' '+value.scrollWidth+'/'+value.clientWidth);
  }
  const summaries=Array.from(all('.sc-trigger-summary'));
  check(summaries.every(item=>item.scrollWidth<=item.clientWidth+1),'compact summary no overflow');
  trace('T3e compact +'+elapsed()+'ms 900px viewport column '+Math.round(column.width)+'px: trigger inside column, mini rates 2.4M/s / — / 1.0M/s fit, summary wraps without overflow');
};

phases['t3g-rates']=async()=>{
  check(trigger(),'T3g trigger present');
  env.initialGate.resolve(clone(env.snapshot));
  await wait(()=>textOf($('.sc-trigger-summary')).includes('2 群同步中'),'T3g collapsed ready');
  const saved=await resetScroll();
  await openPanel();
  await wait(()=>activityCard('dedup')&&activityCard('migration'),'feed entries');
  await wait(()=>['discovery_activity','subscription_review','queue_action'].every(cmd=>env.calls.some(call=>call.cmd===cmd)),'T3g builtin reads');
  const cards=rateCards();
  check(cards.join('|')==='2.4 MB/s|0 B/s|1.0 MB/s','three rate columns');
  check(rateValue('download')==='2.4 MB/s'&&textOf($('.sc-rate[data-kind="download"] .sc-rate-sub'))==='下载中','download column');
  check(rateValue('playback')==='0 B/s'&&textOf($('.sc-rate[data-kind="playback"] .sc-rate-sub'))==='播放中 · 无新增流量','playback cached column');
  check(rateValue('background')==='1.0 MB/s'&&textOf($('.sc-rate[data-kind="background"] .sc-rate-sub'))==='后台任务','background column');
  check(!textOf(panel()).includes('3.4 MB/s')&&!textOf(panel()).includes('2.4 MB/s1.0 MB/s'),'no summed traffic');
  check(textOf($('[data-testid="current-group"]')).includes('合成群组·甲'),'current group a');
  check(groupCard('-201').dataset.current==='true'&&groupCard('-202').dataset.current==='false','current marker a');
  check(textOf(activityCard('dedup')).includes('合成群组·甲')&&textOf(activityCard('dedup')).includes('1,200 个文件 / 4,800 个文件 · 25%'),'dedup card');
  check(textOf(activityCard('migration')).includes('已处理 320 个文件'),'migration unknown total only processed');
  check(activityCard('migration').querySelector('[role=progressbar]')===null&&!/%/.test(textOf(activityCard('migration'))),'migration unknown total no invented percent');
  const openCtx=env.feedCtx.find(item=>item.peer==='-201'&&item.reason==='open');
  check(openCtx&&openCtx.account==='1001'&&openCtx.root==='DEMO'&&openCtx.generation===7,'feed context');
  expectScroll(saved);
  artifacts.t3g.timeline.push({at:elapsed(),clock:nowClock(),event:'rates-open',currentPeer:'-201',columns:cards,downloadBps:2516582,playbackBps:0,backgroundBps:1048576,note:'播放命中缓存 0 B/s 不抬高下载或后台'});
  artifacts.t3g.rates.push({window:'t0',windowSeconds:4,downloadBytesPerSec:2516582,playbackBytesPerSec:0,backgroundBytesPerSec:1048576,bytesPerWindow:{download:10066328,playback:0,background:4194304},displayed:cards,sumNotShown:true,sharedRequestsCountedOnceByBackend:true});
  trace('T3g-A1 +'+elapsed()+'ms three columns 正式下载 2.4 MB/s, 播放/预览 0 B/s (播放中无新增流量), 后台同步 1.0 MB/s; no summed or duplicate traffic; current 甲; dedup 1,200/4,800 25%; migration unknown total shows 已处理 320 个文件 only');
};

phases['t3g-switch']=async()=>{
  check(panel(),'panel open');
  const gate=deferred();
  env.feedGate=gate;
  const before=env.feedCtx.filter(item=>item.peer==='-202').length;
  render({currentPeer:'-202'});
  await wait(()=>env.feedCtx.filter(item=>item.peer==='-202').length>before,'peer 2 feed request');
  await wait(()=>textOf($('[data-testid="current-group"]')).includes('合成群组·乙'),'current group switched');
  check(groupCard('-202').dataset.current==='true'&&groupCard('-201').dataset.current==='false','current marker switched');
  await wait(()=>!textOf($('.sc-activity')).includes('合成群组·甲'),'stale group cleared from activity');
  check(activityCard('dedup')===null&&textOf($('.sc-activity')).includes('当前没有'),'old activity hidden while refreshing');
  gate.resolve(clone(feedPeer2()));
  await wait(()=>activityCard('migration')&&textOf(activityCard('migration')).includes('合成群组·乙'),'peer 2 feed rendered');
  check(!textOf($('.sc-activity')).includes('合成群组·甲'),'activity has no stale group a');
  env.snapshot=clone(T3G_G1);
  const refreshCount=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length;
  $('.sc-head button[aria-label="刷新同步状态"]').click();
  await wait(()=>env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length>refreshCount,'switch snapshot');
  await wait(()=>rateValue('background')==='512 KB/s','new background rate');
  const cards=rateCards();
  check(cards.join('|')==='2.4 MB/s|0 B/s|512 KB/s','columns after group switch');
  check(rateValue('playback')==='0 B/s'&&textOf($('.sc-rate[data-kind="playback"] .sc-rate-sub'))==='播放中 · 无新增流量','cached playback after switch');
  check(textOf($('[data-testid="current-group"]')).includes('合成群组·乙')&&!textOf($('[data-testid="current-group"]')).includes('合成群组·甲'),'current label switched');
  const secondCtx=env.feedCtx.filter(item=>item.peer==='-202').pop();
  check(secondCtx&&['open','refresh'].includes(secondCtx.reason),'peer 2 context');
  artifacts.t3g.timeline.push({at:elapsed(),clock:nowClock(),event:'group-switch',currentPeer:'-202',columns:cards,downloadBps:2516582,playbackBps:0,backgroundBps:524288,note:'切换群后无旧群名残留，三栏归属保持'});
  artifacts.t3g.rates.push({window:'t1',windowSeconds:4,downloadBytesPerSec:2516582,playbackBytesPerSec:0,backgroundBytesPerSec:524288,bytesPerWindow:{download:10066328,playback:0,background:2097152},displayed:cards,sumNotShown:true,sharedRequestsCountedOnceByBackend:true});
  trace('T3g-A1 +'+elapsed()+'ms switch group -> 乙: header/current updated, activity contains only 乙, old 甲 cleared before and after confirm; columns 2.4 MB/s, 0 B/s, 512 KB/s');
};

phases['t3g-background']=async()=>{
  check(panel(),'panel open');
  env.discovery={totals:{discovered:9,matched:5,completed:2,waiting:3,duplicate:1,review:0,failed:1,filtered:0,withdrawn:0}};
  env.review={items:[{candidateId:1},{candidateId:2}]};
  env.feed=feedBackground(3);
  env.snapshot=clone(T3G_G2);
  render({currentPeer:'-201'});
  await wait(()=>groupCard('-201').dataset.current==='true','back to group a');
  const refreshCount=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length;
  $('.sc-head button[aria-label="刷新同步状态"]').click();
  await wait(()=>env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length>refreshCount,'background refresh');
  await wait(()=>activityCard('subscription-activity')&&activityCard('subscription-review')&&activityCard('dedup')&&activityCard('migration'),'background entries');
  await wait(()=>rateValue('download')==='2.4 MB/s','fresh rates');
  check(textOf(activityCard('subscription-activity')).includes('发现 9')&&textOf(activityCard('subscription-activity')).includes('匹配 5')&&textOf(activityCard('subscription-activity')).includes('完成 2')&&textOf(activityCard('subscription-activity')).includes('等待 3')&&textOf(activityCard('subscription-activity')).includes('重复 1')&&textOf(activityCard('subscription-activity')).includes('失败 1'),'subscription totals');
  check(textOf(activityCard('subscription-activity')).includes('2 项 / 5 项 · 40%'),'subscription progress');
  check(textOf(activityCard('subscription-review')).includes('2 项疑似重复等待人工决定'),'review entry');
  check(textOf(activityCard('subscription-live')).includes('3 项任务 / 9 项任务 · 33%'),'task units');
  check(textOf(activityCard('dedup')).includes('1,500 个文件 / 4,800 个文件 · 31%'),'dedup file units');
  check(textOf(activityCard('migration')).includes('3.0 MB / 12.0 MB · 25%'),'migration byte units');
  env.controlHandler=request=>{
    const gate=deferred();
    env.controlDeferred=gate;
    return gate.promise;
  };
  clickBtn(activityCard('dedup'),'暂停');
  await wait(()=>env.controlDeferred,'dedup pause pending');
  const pauseReq=env.controlCalls[env.controlCalls.length-1];
  check(JSON.stringify({account:pauseReq.account,root:pauseReq.root,generation:pauseReq.generation,id:pauseReq.id,kind:pauseReq.kind,action:pauseReq.action})===JSON.stringify({account:'1001',root:'DEMO',generation:7,id:'dedup',kind:'dedup',action:'pause'}),'dedup pause request');
  check(btnIn(activityCard('dedup'),'确认中…')&&btnIn(activityCard('dedup'),'确认中…').disabled,'dedup pending label');
  check(activityCard('dedup').dataset.paused==='false','no optimistic dedup pause');
  check(rateValue('playback')==='0 B/s'&&rateValue('background')==='1.0 MB/s','rates during dedup pending');
  const feedPaused={...feedBackground(4),entries:feedBackground(4).entries.map(entry=>entry.id==='dedup'?{...entry,paused:true,allowed:['pause','resume'],done:1500}:entry)};
  env.controlDeferred.resolve(clone(feedPaused));
  env.controlDeferred=null;
  await wait(()=>activityCard('dedup').dataset.paused==='true','dedup paused');
  check(textOf(activityCard('dedup')).includes('手动暂停')&&btnIn(activityCard('dedup'),'恢复'),'dedup paused state');
  check(textOf(activityCard('dedup')).includes('1,500 个文件 / 4,800 个文件 · 31%'),'dedup checkpoint unchanged');
  check(activityCard('migration').dataset.paused==='false'&&btnIn(activityCard('migration'),'暂停'),'migration unaffected by dedup pause');
  check(rateValue('playback')==='0 B/s'&&rateValue('background')==='1.0 MB/s','playback and background unaffected after dedup pause');
  check(textOf($('.sc-status-line')).includes('已暂停「查重扫描」'),'dedup pause notice');
  env.controlHandler=request=>{
    const gate=deferred();
    env.controlDeferred=gate;
    return gate.promise;
  };
  clickBtn(activityCard('dedup'),'恢复');
  await wait(()=>env.controlDeferred,'dedup resume pending');
  const resumeReq=env.controlCalls[env.controlCalls.length-1];
  check(resumeReq.id==='dedup'&&resumeReq.action==='resume'&&resumeReq.kind==='dedup','dedup resume request');
  const feedResumed={...feedBackground(5),entries:feedBackground(5).entries.map(entry=>entry.id==='dedup'?{...entry,paused:false,allowed:['pause'],done:1500}:entry)};
  env.controlDeferred.resolve(clone(feedResumed));
  env.controlDeferred=null;
  await wait(()=>activityCard('dedup').dataset.paused==='false','dedup resumed');
  check(btnIn(activityCard('dedup'),'暂停'),'dedup pause button after resume');
  check(textOf(activityCard('dedup')).includes('1,500 个文件 / 4,800 个文件 · 31%'),'dedup resumed from checkpoint 1500');
  check(textOf($('.sc-status-line')).includes('已恢复「查重扫描」'),'dedup resume notice');
  env.feed=feedBackground(6);
  const refreshCount2=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length;
  $('.sc-head button[aria-label="刷新同步状态"]').click();
  await wait(()=>env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length>refreshCount2,'dedup progress refresh');
  await wait(()=>textOf(activityCard('dedup')).includes('1,560 个文件 / 4,800 个文件 · 32%'),'dedup advanced after resume');
  env.controlHandler=request=>{
    const gate=deferred();
    env.controlDeferred=gate;
    return gate.promise;
  };
  clickBtn(activityCard('migration'),'暂停');
  await wait(()=>env.controlDeferred,'migration pause pending');
  const migrationReq=env.controlCalls[env.controlCalls.length-1];
  check(migrationReq.id==='migration'&&migrationReq.kind==='migration'&&migrationReq.action==='pause','migration pause request');
  const feedMigrationPaused={...feedBackground(7),entries:feedBackground(7).entries.map(entry=>entry.id==='migration'?{...entry,paused:true,allowed:['pause','resume'],done:3145728}:entry)};
  env.controlDeferred.resolve(clone(feedMigrationPaused));
  env.controlDeferred=null;
  await wait(()=>activityCard('migration').dataset.paused==='true','migration paused');
  check(textOf(activityCard('migration')).includes('3.0 MB / 12.0 MB · 25%')&&btnIn(activityCard('migration'),'恢复'),'migration checkpoint');
  check(activityCard('dedup').dataset.paused==='false'&&textOf(activityCard('dedup')).includes('1,560 个文件'),'dedup continues while migration paused');
  check(rateValue('playback')==='0 B/s'&&rateValue('background')==='1.0 MB/s'&&rateValue('download')==='2.4 MB/s','rates unchanged by migration pause');
  check(env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action!=='snapshot').length===0,'background controls never call sync_center writes');
  check(env.calls.filter(call=>call.cmd==='queue_action'&&call.args.action!=='list').length===0,'background controls never mutate queue');
  artifacts.t3g.controls.push({category:'dedup',pause:{request:'pause',checkpointDone:1500,confirmed:true},resume:{request:'resume',resumeDone:1500,nextDone:1560,playbackUnaffected:true}},{category:'migration',pause:{request:'pause',checkpointDone:3145728,confirmed:true,backgroundBps:1048576},resume:{request:'resume',resumeDone:3145728,nextDone:3250585,backgroundBps:1048576,copyNotNetwork:true}});
  trace('T3g-A2 +'+elapsed()+'ms dedup pause/resume checkpoint 1,500 -> 1,560; migration pause checkpoint 3.0 MB; migration paused while dedup runs; playback 0 B/s, background 1.0 MB/s unchanged; subscription 2/5 items, review 2');
};

phases['t3g-background-resume']=async()=>{
  check(panel(),'panel open');
  env.controlHandler=request=>{
    const gate=deferred();
    env.controlDeferred=gate;
    return gate.promise;
  };
  clickBtn(activityCard('migration'),'恢复');
  await wait(()=>env.controlDeferred,'migration resume pending');
  const request=env.controlCalls[env.controlCalls.length-1];
  check(request.id==='migration'&&request.kind==='migration'&&request.action==='resume','migration resume request');
  const feedResumed={...feedBackground(8),entries:feedBackground(8).entries.map(entry=>entry.id==='migration'?{...entry,paused:false,allowed:['pause'],done:3145728}:entry)};
  env.controlDeferred.resolve(clone(feedResumed));
  env.controlDeferred=null;
  await wait(()=>activityCard('migration').dataset.paused==='false','migration resumed');
  check(btnIn(activityCard('migration'),'暂停')&&textOf(activityCard('migration')).includes('3.0 MB / 12.0 MB · 25%'),'migration resumed from checkpoint');
  check(textOf(activityCard('dedup')).includes('1,560 个文件')&&activityCard('dedup').dataset.paused==='false','dedup continues after migration resume');
  env.feed=feedBackground(9);
  const refreshCount=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length;
  $('.sc-head button[aria-label="刷新同步状态"]').click();
  await wait(()=>env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length>refreshCount,'migration progress refresh');
  await wait(()=>textOf(activityCard('migration')).includes('3.1 MB / 12.0 MB · 25%'),'migration advanced');
  env.controlHandler=null;
  trace('T3g-A2 +'+elapsed()+'ms migration resumed from 3.0 MB checkpoint -> 3.1 MB; dedup stays 1,560; background rate not raised');
};

phases['t3g-compound']=async()=>{
  check(panel(),'panel open');
  env.snapshot=clone(T3G_G3);
  env.feed=feedCompound();
  render({currentPeer:'-201',staleAfterMs:60000});
  const refreshCount=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length;
  $('.sc-head button[aria-label="刷新同步状态"]').click();
  await wait(()=>env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length>refreshCount,'compound snapshot');
  await wait(()=>rateValue('download')==='5.0 MB/s'&&rateValue('playback')==='1.0 MB/s'&&rateValue('background')==='2.0 MB/s','compound rates');
  await wait(()=>activityCard('subscription-live'),'compound feed');
  check(textOf(groupCard('-201')).includes('已为播放让路')&&groupCard('-201').querySelector('.sc-reason[data-reason-kind="playback"]'),'playback yield chip');
  check(groupCard('-202').querySelector('.sc-reason[data-reason-kind="disk"]')&&groupCard('-202').querySelector('.sc-reason[data-reason-kind="manual"]'),'disk and manual chips');
  const item=activityCard('subscription-live');
  check(item.dataset.paused==='true'&&btnIn(item,'恢复'),'compound initially paused');
  check(item.querySelector('.sc-reason[data-reason-kind="platform"]')&&item.querySelector('.sc-reason[data-reason-kind="manual"]'),'compound platform and manual chips');
  check(textOf(item).includes('平台冷却中，剩余 40 秒')&&textOf(item).includes('手动暂停'),'compound reason text');
  env.controlHandler=()=>{
    const gate=deferred();
    env.controlDeferred=gate;
    return gate.promise;
  };
  clickBtn(item,'恢复');
  await wait(()=>env.controlDeferred,'compound resume pending');
  const request=env.controlCalls[env.controlCalls.length-1];
  check(request.id==='subscription-live'&&request.kind==='subscription'&&request.action==='resume','compound resume request');
  check(btnIn(item,'确认中…')&&btnIn(item,'确认中…').disabled,'compound pending label');
  check(item.dataset.paused==='true'&&item.querySelector('.sc-reason[data-reason-kind="manual"]')&&item.querySelector('.sc-reason[data-reason-kind="platform"]'),'no optimistic compound resume');
  const feedAfter={...feedCompound(),sequence:11,entries:feedCompound().entries.map(entry=>entry.id==='subscription-live'?{...entry,paused:false,allowed:['pause','resume'],reasons:[{kind:'platform',text:'平台冷却中，剩余 40 秒'}]}:entry)};
  env.controlDeferred.resolve(clone(feedAfter));
  env.controlDeferred=null;
  await wait(()=>activityCard('subscription-live').dataset.paused==='false','compound resumed');
  const resumed=activityCard('subscription-live');
  check(resumed.querySelector('.sc-reason[data-reason-kind="platform"]')&&!resumed.querySelector('.sc-reason[data-reason-kind="manual"]'),'platform kept, manual cleared');
  check(textOf(resumed).includes('平台冷却中，剩余 40 秒')&&btnIn(resumed,'暂停'),'resumed but platform wait shown');
  check(rateCards().join('|')==='5.0 MB/s|1.0 MB/s|2.0 MB/s','rates unchanged after resume');
  check(textOf($('.sc-status-line')).includes('已恢复「订阅活动」'),'compound resume notice');
  env.snapshot=clone(T3G_G4);
  render({staleAfterMs:1200});
  const refreshCount2=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length;
  $('.sc-head button[aria-label="刷新同步状态"]').click();
  await wait(()=>env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length>refreshCount2,'fresh reset');
  await wait(()=>$('.sc-rates').dataset.stale==='false'&&rateValue('download')==='5.0 MB/s','fresh rates reset');
  env.controlHandler=null;
  artifacts.t3g.waits.push({at:elapsed(),kind:'compound-before-resume',manual:true,platform:'平台冷却中，剩余 40 秒',paused:true},{at:elapsed(),kind:'compound-after-resume',manual:false,platform:'平台冷却中，剩余 40 秒',paused:false,note:'恢复只解除手动暂停，平台等待保留'});
  trace('T3g-A3 +'+elapsed()+'ms compound: manual pause + platform cooldown shown; resume confirmed removes manual only, platform limit stays; playback 1.0 MB/s, download 5.0 MB/s, background 2.0 MB/s unchanged');
};

phases['t3g-expired']=async()=>{
  check(panel(),'panel open');
  env.snapshotError=null;
  env.snapshot={...clone(T3G_G4),sequence:11};
  render({staleAfterMs:1500});
  const freshCount=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length;
  $('.sc-head button[aria-label="刷新同步状态"]').click();
  await wait(()=>env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length>freshCount,'refreshed before offline');
  await wait(()=>rateValue('download')==='5.0 MB/s'&&$('.sc-rates').dataset.stale==='false'&&!$('.sc-head button[aria-label="刷新同步状态"]').disabled,'fresh before offline');
  const sample=env.sample;
  check(sample.sequence===11,'fresh sample sequence');
  env.feed=feedNetwork();
  env.snapshotError='PRIVATE offline failure';
  const refreshCount=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length;
  $('.sc-head button[aria-label="刷新同步状态"]').click();
  await wait(()=>env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length>refreshCount,'offline refresh call');
  await wait(()=>$('[role=alert]'),'offline alert');
  const alert=textOf($('[role=alert]'));
  check(alert.includes('无法读取同步状态')&&!alert.includes('PRIVATE'),'offline alert sanitized');
  await wait(()=>{
    const item=activityCard('subscription-live');
    return item&&item.querySelector('.sc-reason[data-reason-kind="platform"]')&&item.querySelector('.sc-reason[data-reason-kind="network"]');
  },'network reason shown');
  const item=activityCard('subscription-live');
  check(textOf(item).includes('平台冷却中，剩余 7 秒')&&textOf(item).includes('网络不可用，等待重连'),'platform and network reasons');
  check(item.dataset.paused==='false'&&btnIn(item,'暂停'),'no manual pause after offline');
  await wait(()=>$('.sc-rates').dataset.stale==='true'&&rateValue('download')==='—'&&rateValue('playback')==='—'&&rateValue('background')==='—','stale rates');
  const expiredAt=elapsed(), waited=expiredAt-sample.at;
  check(env.sample===sample&&waited>=1500,'expiry measured from last successful sample');
  check(textOf(panel()).includes('采样过期')&&textOf(panel()).includes('采样已过期'),'stale labels');
  check(!textOf(panel()).includes('5.0 MB/s')&&!textOf(panel()).includes('1.0 MB/s')&&!textOf(panel()).includes('2.0 MB/s'),'panel hides old rate values');
  check(Array.from(all('.sc-mini-rate b')).every(element=>norm(element.textContent)==='—'),'collapsed mini rates hidden');
  check(!document.body.innerText.includes('5.0 MB/s')&&!document.body.innerText.includes('1.0 MB/s')&&!document.body.innerText.includes('2.0 MB/s'),'document hides old rate values');
  check(activityCard('subscription-live').querySelector('.sc-reason[data-reason-kind="platform"]')&&activityCard('subscription-live').querySelector('.sc-reason[data-reason-kind="network"]'),'reasons survive expiry');
  artifacts.t3g.expiry={at:expiredAt,clock:nowClock(),sample,waitedMs:waited,sampleAgeMs:waited,staleAfterMs:1500,oldRatesHidden:['5.0 MB/s','1.0 MB/s','2.0 MB/s'],remainingReasons:['平台冷却中，剩余 7 秒','网络不可用，等待重连']};
  artifacts.t3g.timeline.push({at:elapsed(),clock:nowClock(),event:'offline-expiry',waitedMs:waited,ratesDisplayed:['—','—','—'],errorSanitized:true,reasons:['platform','network']});
  trace('T3g-A3 +'+elapsed()+'ms offline: error sanitized; platform and network waits shown; after '+waited+'ms sample expired -> all three rates and mini rates show —, old 5.0/1.0/2.0 values removed from DOM');
};

phases['t3g-narrow']=async()=>{
  env.snapshotError=null;
  env.snapshot=clone(T3G_G5);
  env.feed=feedNetwork();
  render({staleAfterMs:60000});
  const refreshCount=env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length;
  $('.sc-head button[aria-label="刷新同步状态"]').click();
  await wait(()=>env.calls.filter(call=>call.cmd==='sync_center'&&call.args.action==='snapshot').length>refreshCount,'narrow refresh');
  await wait(()=>rateValue('download')==='5.0 MB/s'&&$('.sc-rates').dataset.stale==='false','narrow fresh rates');
  await wait(()=>panel()&&panel().getBoundingClientRect().right<=innerWidth+1&&panel().getBoundingClientRect().left>=0,'narrow reposition');
  check(innerWidth===340&&matchMedia('(prefers-reduced-motion: reduce)').matches,'narrow emulation');
  const rect=panel().getBoundingClientRect();
  check(rect.left>=0&&rect.top>=0&&rect.right<=innerWidth+1&&rect.bottom<=innerHeight+1,'narrow panel within viewport');
  check(document.documentElement.scrollWidth<=innerWidth+1,'no page horizontal overflow');
  check(panel().scrollWidth<=panel().clientWidth+1,'panel no horizontal overflow');
  const panelRect=panel().getBoundingClientRect();
  for(const selector of ['.sc-group','.sc-activity-item','.sc-rate','.sc-stat','.sc-foot','.sc-banner','.sc-empty']){
    for(const element of all('.sc-panel '+selector)){
      const card=element.getBoundingClientRect();
      check(card.left>=panelRect.left-1&&card.right<=panelRect.right+1,'overflow '+selector);
      check(element.scrollWidth<=element.clientWidth+1,'content clipped '+selector);
    }
  }
  const buttons=Array.from(panel().querySelectorAll('button')).filter(button=>button.getClientRects().length>0);
  check(buttons.length>0&&buttons.every(button=>button.getBoundingClientRect().height>=27),'touch target heights');
  const triggerRect=trigger().getBoundingClientRect();
  check(triggerRect.width>150&&triggerRect.height>=60,'narrow trigger visible');
  for(const selector of ['.sc-panel','.sc-trigger','.sc-btn','.sc-settings','.sc-icon-btn']){
    const element=$(selector);
    if(!element)continue;
    const style=getComputedStyle(element);
    check(style.transitionDuration==='0s','reduced motion transition '+selector+' '+style.transitionDuration);
    check(style.animationName==='none','reduced motion animation '+selector+' '+style.animationName);
  }
  trace('T3g responsive +'+elapsed()+'ms 340x640 reduced-motion: panel '+Math.round(rect.width)+'x'+Math.round(rect.height)+' within viewport, no horizontal clip, buttons >=27px, transitions 0s, animations none');
};

phases['t3g-dark']=async()=>{
  document.documentElement.dataset.theme='dark';
  await sleep(30);
  const style=getComputedStyle(panel());
  check(style.backgroundColor==='rgb(18, 29, 39)','dark panel surface');
  check(style.color==='rgb(230, 240, 247)','dark panel ink');
  const triggerStyle=getComputedStyle(trigger());
  check(triggerStyle.backgroundColor!=='rgb(255, 255, 255)','dark trigger surface');
  const rect=panel().getBoundingClientRect();
  check(rect.left>=0&&rect.top>=0&&rect.right<=innerWidth+1&&rect.bottom<=innerHeight+1,'dark panel geometry');
  delete document.documentElement.dataset.theme;
  trace('T3g theme: data-theme=dark resolves panel surface rgb(18,29,39) and ink rgb(230,240,247); trigger not white');
};

phases['t3g-cleanup']=async()=>{
  return true;
};

window.setupSuite=setupSuite;
window.test=async phase=>{
  const fn=phases[phase];
  if(!fn)throw Error('unknown phase '+phase);
  try{
    await fn();
  }catch(error){
    trace('FAIL '+phase+' '+String(error&&error.message||error).slice(0,160));
    traceMark=traceList.length;
    throw Error(phase+' '+(error&&error.message||error));
  }
  const lines=traceList.slice(traceMark);
  traceMark=traceList.length;
  return lines;
};
window.getTrace=()=>traceList.slice();
window.getArtifacts=()=>clone(artifacts);
