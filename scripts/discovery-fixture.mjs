// Imported only by the isolated Vite entry. No production bridge or data.
import React from 'react';
import {createRoot} from 'react-dom/client';
import '/src/App.css';
import '/src/Groups.css';
import GrantDialog from '/src/GrantDialog.tsx';
import DiscoverySettings from '/src/DiscoverySettings.tsx';

const root=createRoot(document.querySelector('.settings-stack'));
const title='合成群组 · 01';
const group={peer:'-11',subscribed:false,dialog:{title}};
const base={mode:'media',quality:'original',minBytes:null,maxBytes:null,minSeconds:null,maxSeconds:null,minHeight:null,include:[],exclude:[],directory:''};
const state={generation:8,global:base,globalRevision:4,groups:[{peer:'-11',grantRevision:7,revision:12,baseline:100,watermark:102,cursor:145,paused:false,indexPaused:false,rules:null,replacement:false,candidates:2}]};
const g=state.groups[0];
const grants=[],actions=[];
let fail=true,late,deny=true,reads=0;
window.fixture={
 async discovery(account){
  reads++;
  if(account==='late'){late=Promise.withResolvers();return late.promise}
  if(account==='empty')return {...state,groups:[]};
  if(account!=='1')throw Error('unexpected-account');
  if(fail){fail=false;throw Error('fixture-read-denied')}
  return structuredClone(state);
 },
 async discoveryControl(req,proxy){
  actions.push([req,proxy]);
  if(deny){deny=false;throw Error('fixture-write-denied')}
  if(req.action==='global'){state.global=req.rules;state.globalRevision++}
  else{
   if(req.action==='pauseIndex'||req.action==='resumeIndex')g.indexPaused=req.action==='pauseIndex';
   else g.paused=req.action==='pause';
   g.revision++;
  }
  return structuredClone(state);
 },
};
function grant(){
 root.render(React.createElement(GrantDialog,{row:group,root:'DEMO',submit:async c=>grants.push(c),close:()=>root.render(null)}));
}
function settings(account='1'){
 root.render(React.createElement(DiscoverySettings,{account,proxy:'demo-proxy',groups:[group]}));
}
const $=s=>document.querySelector(s),all=s=>[...document.querySelectorAll(s)];
const check=(v,why)=>{if(!v)throw Error(why)};
const wait=async(fn,why)=>{for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,10))}throw Error('timeout-'+why)};
const btn=text=>all('button').find(b=>b.innerText===text);
const click=async text=>{const b=btn(text);check(b&&!b.disabled,'missing-'+text);b.click();await new Promise(r=>setTimeout(r,20))};
async function set(name,value){
 const el=$(`[name=${name}]`);check(el,'missing-'+name);
 Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,value);
 el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));
 await wait(()=>el.value===value,'change-'+name);await Promise.resolve();
}
const confirm='开启订阅下载';
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const matches=(o,expected)=>equal(Object.keys(o).sort(),Object.keys(expected).sort())&&Object.keys(o).every(k=>equal(o[k],expected[k]));
window.test=async phase=>{
 if(phase==='open'){
  grant();await wait(()=>$('dialog:modal'),'grant');
  check($('#grant-scope').innerText.includes('开启基线')&&$('#grant-scope').innerText.includes('不会补下载历史'),'scope');
  check(!$('input').checked&&$('select').value==='inherit'&&all('input,button,select,a').length===4,'defaults');
  $('summary').focus();
 }else if(phase==='keyboard'){
  await wait(()=>$('[name=mode]'),'keyboard');
  check(document.activeElement===$('summary')&&$('summary').matches(':focus-visible')&&getComputedStyle($('summary')).outlineStyle!=='none','focus');
  check(!all('button,label,summary,option').some(el=>/历史|补齐|补下/.test(el.innerText)),'history-option');
  await click(confirm);await wait(()=>!$('dialog'),'close');
  check(matches(grants[0],{enabled:true,mode:'inherit',replacement:false}),'untouched');
  grant();await wait(()=>$('dialog:modal'),'grant2');$('summary').click();await wait(()=>$('[name=mode]'),'fields');
  await set('mode','all');await click('恢复快捷选择');check($('[name=mode]').value==='inherit'&&!$('.grant-mode select').disabled,'reset');
  await set('minBytes','500');await set('maxBytes','499');
  check(btn(confirm).disabled&&$('[role=alert]').innerText.includes('体积'),'range');
  await set('maxBytes','4096');await set('minSeconds','10');await set('maxSeconds','9');check(btn(confirm).disabled,'duration');
  await set('maxSeconds','60');await set('minHeight','-1');check(btn(confirm).disabled,'negative');await set('minHeight','720');
  for(const path of ['../demo','a\b','a//b','NUL.txt']){await set('directory',path);check(btn(confirm).disabled,'directory')}
  await set('directory','demo/videos');await set('include','风景\n测试');await set('exclude','预告');await set('mode','video');await set('quality','720p');
  check(grants.length===1&&!btn(confirm).disabled&&$('.grant-mode select').disabled,'valid');
  $('dialog').scrollTop=0;
 }else if(phase==='narrow'){
  check(innerWidth===340&&matchMedia('(prefers-reduced-motion: reduce)').matches,'emulation');
  check(all('dialog,fieldset,label,summary').every(el=>el.scrollWidth<=el.clientWidth+1),'narrow-layout');
  check(getComputedStyle(btn(confirm)).transitionDuration==='0s','reduced');
  $('summary').click();await wait(()=>!$('[name=mode]'),'collapse');await click(confirm);
  check(grants.length===2&&matches(grants[1].rules,{mode:'video',quality:'720p',minBytes:500,maxBytes:4096,minSeconds:10,maxSeconds:60,minHeight:720,include:['风景','测试'],exclude:['预告'],directory:'demo/videos'}),'full-rule');
 }else if(phase==='global'){
  settings();await wait(()=>$('[role=alert]'),'read-fail');await click('重新读取');await wait(()=>$('.ds-group'),'settings');
  $('summary').click();await set('quality','best');await set('mode','all');
  check(!$('[name=mode] option[value=inherit]'),'global-inherit');
  const save='保存全局规则';await click(save);check($('[role=alert]')&&$('[name=quality]').value==='best','deny-draft');
  await click(save);check($('[role=status]').innerText.includes('已保存')&&btn(save).disabled,'saved');
  check(actions.length===2&&actions.every(([r,p])=>p==='demo-proxy'&&matches(r,{account:'1',generation:8,revision:4,action:'global',rules:{...base,mode:'all',quality:'best'}})),'global-payload');
 }else if(phase==='progress'){
  check(all('dd').map(e=>e.innerText).join()==='100,102,145,2','cursor');
  Object.assign(g,{watermark:170,cursor:null,candidates:5});
  const b=btn('刷新状态');b.click();b.click();await wait(()=>$('dd:nth-child(2)')&&all('dd')[1].innerText==='170','refresh');
  check(all('dd').map(e=>e.innerText).join()==='100,170,无,5'&&reads===3&&actions.length===2,'refresh-once');
 }else if(phase==='pause'){
  await click('暂停索引');check(btn('暂停订阅')&&btn('恢复索引'),'index-only');
  await click('暂停订阅');await click('恢复订阅');check(actions.length===4&&btn('补齐暂停期新增')&&btn('跳过，仅从现在开始'),'explicit');
 }else if(phase==='resume'){
  await click('取消恢复');check(actions.length===4,'cancel');await click('恢复订阅');await click('补齐暂停期新增');
  check(btn('暂停订阅')&&btn('恢复索引'),'catch-up');await click('暂停订阅');await click('恢复订阅');await click('跳过，仅从现在开始');
  check(btn('暂停订阅')&&btn('恢复索引'),'skip');await click('恢复索引');check(btn('暂停索引'),'resume-index');
  const expected=['pauseIndex','pause','resumeCatchUp','pause','resumeSkip','resumeIndex'];
  check(actions.length===8&&actions.slice(2).every(([r,p],i)=>p==='demo-proxy'&&matches(r,{action:expected[i],account:'1',generation:8,revision:12+i,grantRevision:7,peer:'-11'})),'control-payload');
 }else if(phase==='late'){
  settings('late');await wait(()=>late,'late');check($('.discovery').ariaBusy==='true'&&!$('.ds-group'),'loading');
  settings('empty');await wait(()=>document.body.innerText.includes('还没有启用订阅'),'empty');late.resolve(state);await new Promise(r=>setTimeout(r,50));
  check(!$('.ds-group')&&reads===5&&actions.length===8,'stale');
 }else throw Error('unknown-phase');
 return true;
};
