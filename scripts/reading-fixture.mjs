import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import GroupFeed from '../src/GroupFeed';
import {MediaContext} from '../src/mediaContext';
import '../src/App.css';
import '../src/Groups.css';
const account='123',peer='-1001234567890',root='synthetic',scope='reading-ui';
const $=s=>document.querySelector(s),sleep=ms=>new Promise(r=>setTimeout(r,ms));
const trace=[],issued=[],replies=[],pages=[],forces=[],bad=[];
const spans=[];
const wait=async(fn,label)=>{for(let i=0;i<90;i++){if(fn())return;await sleep(40)}throw Error('timeout '+label)};
const eq=(name,expected,actual)=>{if(JSON.stringify(expected)!==JSON.stringify(actual))throw Error(`${name} expected ${expected} got ${actual}`);trace.push({name,actual})};
const gates=[Promise.withResolvers(),Promise.withResolvers()];
const fence={epoch:1,generation:1};
let head=500,serial=0,saved,rawReads=0;
let preferences={status:'all',category:'video',sort:'newest',filenameOnly:false};
const date=id=>(head===1100?Date.UTC(2022,11,17,12)/1000+(id-150)*86400+(id>900?525*86400:0):1704067200+id*86400);
const canvas=document.createElement('canvas');canvas.width=1280;canvas.height=720;
const ctx=canvas.getContext('2d');ctx.fillStyle='#172033';ctx.fillRect(0,0,1280,720);ctx.fillStyle='#eee';ctx.fillRect(0,0,640,720);
const poster=canvas.toDataURL('image/jpeg');
let offscreenReads=0;
const coverGate=Promise.withResolvers();let missingAttempts=0,cancelGate,scenario;
let delays=[],batchScenario;const batchSizes=[];
const diagnostics=[];
const debug=console.debug;
console.debug=(tag,data,...args)=>{
 if(tag==='[comparison-covers]')diagnostics.push(JSON.parse(data));
 else debug(tag,data,...args);
};
ctx.fillStyle='#e6e6e6';ctx.fillRect(0,0,640,720);
const closePoster=canvas.toDataURL('image/jpeg');
ctx.fillStyle='#333';ctx.fillRect(0,0,1280,720);
const flat=canvas.toDataURL('image/jpeg');
const row=id=>({peer,message_id:id,date:date(id),kind:'video',line:id,media_id:`document:${id===499?500:id}`,name:'sample.mp4',size:512,duration:id===497?90:30,imageUrl:id===498?closePoster:id>=497&&id<=500?poster:[389,388].includes(id)?undefined:flat,catalog:{remote:'normal',item:0,version:'v',local:'none',sources:[]}});
const slot=message=>({message,published:date(message),item:0});
const cursor=id=>({...fence,id,rank:date(id)});
const statuses=['all','undownloaded','downloading','downloaded','favorite','similar','unavailable','missing'];
const base=()=>({root,newest:head,rows:[row(head)],bytes:512,count:1,next:null,anchor:null});
window.isTauri=true;
const cancelled=[],tokens=new Set();let cancelToken;
window.__TAURI_INTERNALS__={async invoke(cmd,args={}){
 if(cmd==='cancel_covers'){cancelled.push(args.token);return}
 if(cmd==='catalog_preferences')return preferences=args.settings??preferences;
 if(cmd==='catalog_anchor'){
  const r=args.request;
  if(r.op==='date')spans.push([r.from,r.to]);
  if(r.op==='save'){saved=r;return {saved:true}}
  if(r.op==='locate'){
   const id=r.key.message;
   return {fence,target:slot(id===222?223:id),offset:0,seen:head,newCount:0,after:cursor(id+61),exact:id!==222,needsFetch:false,matched:head};
  }
  if(r.op==='latest')return {fence,target:slot(head),offset:0,seen:head,newCount:0,after:null,exact:true,needsFetch:false,matched:head};
  if(r.query.status!=='all')return {fence,target:slot(statuses.indexOf(r.query.status)*10+1),offset:0,seen:head,newCount:0,after:null,exact:false,needsFetch:false,matched:2};
  const month=r.op==='date'?new Date(r.from*1000).getMonth()+1:0;
  const message=month?month===1?111:222:saved?.message;
  const target=message?slot(message):null;
  return {fence,target,offset:month?0:saved?.offset??0,seen:saved?.seen??0,newCount:saved?head-saved.seen:0,after:message&&head-message>12?cursor(message+13):null,exact:true,needsFetch:!!month&&!replies.includes(month),matched:head};
 }
 if(cmd==='catalog_feed'){
  if(!args.query){rawReads++;return base()}
  const {status,after}=args.query;
  pages.push([status,after?.id??0]);
  if(status!=='all'){
   const id=statuses.indexOf(status)*10;
   return {...base(),rows:[row(id+(after?0:1))],after:after?null:cursor(id+1)};
  }
  const first=after?after.id-1:head;
  return {...base(),rows:Array.from({length:Math.min(120,first)},(_,n)=>row(first-n)),after:null};
 }
 if(cmd==='catalog_nearby'){
  const m=new Date(args.from*1000).getMonth()+1;issued.push(m);
  await gates[m-1].promise;replies.push(m);return {committed:true};
 }
 if(cmd==='cadence_head'){forces.push(args.force);return base()}
 if(cmd==='preview_frame'&&scenario)throw '视频大小不符合受限取帧条件';
 if(cmd==='comparison_wait')return delays.shift()??0;
 if(cmd==='media_covers'&&args.comparison){
  if(args.small||args.idle||!args.stream||!args.token||tokens.has(args.token)||args.choices.length>32)bad.push('comparison contract');
  tokens.add(args.token);if(cancelGate)cancelToken=args.token;
  batchSizes.push(args.choices.length);
  if(batchScenario)return batchScenario(args.choices,args.stream);
 }
 if(cmd==='media_covers')return Promise.all(args.choices.map(async c=>{
  if(scenario&&args.comparison){try{return scenario(c.message_id)}catch(error){return {failure:String(error)}}}
  if(c.message_id===389){offscreenReads++;if(cancelGate)await cancelGate.promise;return poster.split(',')[1]}
  if(c.message_id===388){missingAttempts++;await coverGate.promise;return missingAttempts===1?null:flat.split(',')[1]}
  return null;
 }));
 if(cmd==='preview_cache')return null;
 bad.push(cmd);throw Error('unexpected command');
}};
window.__TAURI_INTERNALS__.transformCallback=()=>1;
const style=document.createElement('style');style.textContent='main.desk-pane{display:block!important;width:880px!important;height:400px!important;overflow-y:auto!important;overflow-anchor:none;padding:0!important}.candidate-slot{height:160px!important;animation:none!important}.candidate-grid{gap:0!important}.candidate{height:150px!important}';document.head.append(style);
const tree=createRoot($('#root'));
const open=target=>tree.render(h(MediaContext.Provider,{value:{scope:JSON.stringify([account,root]),proxy:'',hover(){},favorite:()=>false,progress:()=>0,local:()=>false}},h('main',{className:'desk-pane'},h(GroupFeed,{key:++serial,scope,account,target,args:{group:peer,root,proxy:''},busy:false,active:true,enqueue:()=>bad.push('enqueue')}))));
const card=id=>$(`[data-message="${id}"]`);
const offset=id=>Math.round(card(id).getBoundingClientRect().top-$('main').getBoundingClientRect().top);
const button=text=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent===text);
const signal=group=>window.dispatchEvent(new CustomEvent('cadence-committed',{detail:{peer:group,account}}));
window.exerciseReading=async(historyTop=false)=>{
 try{
  if(historyTop){
   head=1100;
   open();await wait(()=>card(head),'open latest');
   const pane=$('main');
   const firstYear=()=>new Date(date(Number($('.candidate-slot[data-message]').dataset.message))*1000).getFullYear();
   eq('latest window',2026,firstYear());
   return {trace};
   return {trace};
  }
  open();await wait(()=>card(450)&&forces.length,'mount');await sleep(350);
  const mode=()=>$('.feed-modes [aria-pressed=true]')?.textContent;
  eq('default grouped by date','按时间分类',mode());
  eq('one daily heading per fixture date',120,document.querySelectorAll('.feed-day').length);
  eq('calendar headings do not count as cards',120,document.querySelectorAll('.candidate-slot').length);
  const firstCard=card(head),layout=$('.candidate-grid').dataset.layout;
  let copied='';Object.defineProperty(navigator,'clipboard',{value:{async writeText(value){copied=value}}});
  firstCard.querySelector('.candidate').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:120,clientY:100}));
  await wait(()=>button('复制链接'),'copy menu');button('复制链接').click();await wait(()=>$('.od-notice'),'clipboard');
  eq('copy source message','https://t.me/c/1234567890/500',copied);
  const configure=async()=>{button('在线去重').click();await wait(()=>$('.od-config[open]'),'configuration')};
  const option=text=>Array.from(document.querySelectorAll('.od-config button')).find(b=>b.textContent===text);
  const input=(field,value)=>{
   Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,value);
   field.dispatchEvent(new Event('input',{bubbles:true}));
  };
  const run=async()=>{option('开始去重').click();await wait(()=>$('.od-dialog[open] .od-summary')?.textContent.includes('已完成'),'duplicate scan')};
  await configure();input($('.od-threshold input'),'89');await sleep(100);
  eq('no scan before confirmation',[0,null],[offscreenReads,$('.od-results')]);
  option('取消').click();await wait(()=>!$('.od-dialog'),'cancel settings');
  await configure();eq('cancel discards threshold','97',$('.od-threshold input').value);
  option('自定义日期').click();await wait(()=>$('.od-dates input'),'custom range');
  const [from,to]=document.querySelectorAll('.od-dates input');
  const day=id=>new Date(date(id)*1000).toLocaleDateString('sv-SE');
  input(from,day(500));input(to,day(499));await wait(()=>$('.od-summary').textContent.includes('不能晚于'),'reversed range');
  eq('invalid range disabled',true,option('开始去重').disabled);
  input(from,day(499));input(to,day(500));input($('.od-threshold input'),'94');
  await wait(()=>$('.od-summary').textContent==='将比对 2 项','inclusive range');await run();
  eq('only confirmed two days scanned',[2,'94',0],[document.querySelectorAll('.od-results article').length,$('.od-threshold input').value,offscreenReads]);
  $('.od-dialog header button').click();await wait(()=>!$('.od-dialog'),'close bounded scan');
  await configure();option('最近 24 小时').click();await wait(()=>option('开始去重').disabled,'empty preset');
  option('全选（全部时间）').click();input($('.od-threshold input'),'97');await wait(()=>$('.od-summary').textContent==='将比对 120 项','all dates');
  option('开始去重').click();
  await wait(()=>$('.od-summary[data-phase=downloading]')&&missingAttempts===1,'missing cover batch');
  eq('two covers share one batch, no premature comparison',[2,0,2,0],[batchSizes.at(-1),$('.od-dialog progress').value,$('.od-dialog progress').max,document.querySelectorAll('.od-results article').length]);
  coverGate.resolve();await wait(()=>$('.od-recovery'),'recover missing cover');
  eq('failure waits for user',true,!$('.od-results section')&&$('.od-recovery').textContent.includes('仍缺少 1 张'));
  eq('empty response is not blamed on network','未返回可用封面 1 张',$('.od-reasons').textContent);
  button('重试缺失封面').click();await wait(()=>$('.od-summary[data-phase=done]'),'finish after retry');
  eq('only missing cover retried',[1,2],[offscreenReads,missingAttempts]);
  eq('cumulative successful downloads',true,$('.od-dialog').innerText.includes('已补齐 2 张封面'));
  const sections=[...document.querySelectorAll('.od-results section')];
  eq('exact and visual matches include offscreen cover, exclude different duration',[['#500','#499'],['#500','#498','#389']],sections.map(s=>[...s.querySelectorAll('article')].map(a=>a.innerText.match(/#\d+/)?.[0])));
  await wait(()=>$('.od-cover img')?.naturalWidth===1280,'large comparison image');
  const threshold=$('.od-threshold input');eq('default cover threshold','97',threshold.value);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(threshold,'100');
  threshold.dispatchEvent(new Event('input',{bubbles:true}));
  await wait(()=>!$('.od-results').innerText.includes('#498'),'strict threshold');
  eq('ID matches independent of cover threshold',true,$('.od-results').innerText.includes('#499'));
  const cover=$('.od-cover'),width=cover.clientWidth;
  eq('large cover beside details',true,width>220&&cover.clientHeight>110);
  cover.click();await wait(()=>cover.clientWidth>width,'zoom cover');
  $('.od-dialog header button').click();await wait(()=>!$('.od-dialog'),'dismiss comparison');
  button('在线去重').click();await wait(()=>$('.od-threshold input'),'reopen comparison');
  eq('threshold retained','100',$('.od-threshold input').value);
  option('取消').click();await wait(()=>!$('.od-dialog'),'cancel scan');
  cancelGate=Promise.withResolvers();const previousAttempts=missingAttempts,beforeCancel=offscreenReads;
  await configure();option('开始去重').click();await wait(()=>offscreenReads>beforeCancel,'held cover request');
  $('.od-dialog header button').click();await wait(()=>!$('.od-dialog'),'cancel downloads');
  await wait(()=>cancelled.includes(cancelToken),'cancel_covers on close');
  eq('cancel only held comparison',true,cancelled.filter(token=>token===cancelToken).length===1);
  cancelGate.resolve();await sleep(120);eq('cancel stops after submitted batch',previousAttempts+1,missingAttempts);cancelGate=undefined;
  const tiny=document.createElement('canvas');tiny.width=tiny.height=32;
  for(const [name,handler,keys,words] of [
   ['network and access',id=>{throw id===389?'网络或引擎连接中断':'会话禁止保存'},['network','denied'],['网络或引擎连接中断','禁止保存']],
   ['damaged and tiny JPEG',id=>id===389?'AAAA':tiny.toDataURL('image/jpeg').split(',')[1],['decode','small'],['解码失败','尺寸不足']],
   ['frame eligibility and unknown failure',id=>{if(id===389)return {frame:true};throw Error('PRIVATE_FIXTURE_TEXT')},['frameSize','request'],['受限取帧','封面请求失败']],
  ]){
   scenario=handler;await configure();option('开始去重').click();await wait(()=>$('.od-reasons'),name);
   const log=diagnostics.at(-1),message=$('.od-reasons').textContent;
   eq(name,[2,1,1,true,false],[log.remote,...keys.map(k=>log[k]),words.every(s=>message.includes(s)),(JSON.stringify(log)+message).includes('PRIVATE_FIXTURE_TEXT')]);
   eq('no comparison until consent',0,document.querySelectorAll('.od-results section').length);
   button('使用现有封面继续').click();await wait(()=>$('.od-summary[data-phase=done]'),'consent');
   eq('ID comparison after explicit choice',true,$('.od-dialog').innerText.includes('2 项缺少可用封面')&&!!$('.od-results article'));
   $('.od-dialog header button').click();await wait(()=>!$('.od-dialog'),'close recovery');scenario=undefined;
  }
  let attempts=0;
  batchScenario=rows=>{if(++attempts===1)throw '群组核验暂缓5秒';return rows.map(()=>poster.split(',')[1])};
  await configure();option('开始去重').click();await wait(()=>$('.od-summary')?.textContent.includes('5 秒后自动重试'),'backoff');
  eq('no progress or comparison during backoff',[1,0,0],[attempts,$('.od-dialog progress').value,document.querySelectorAll('.od-results article').length]);
  await sleep(5200);await wait(()=>$('.od-summary[data-phase=done]'),'automatic recovery');
  eq('verified retry resumes missing covers',[2,1,2],[attempts,diagnostics.at(-1).wait5,diagnostics.at(-1).saved]);
  $('.od-dialog header button').click();await wait(()=>!$('.od-dialog'),'close recovered');
  attempts=0;batchScenario=()=>{attempts++;throw '群组核验暂缓5秒'};
  await configure();option('开始去重').click();await wait(()=>$('.od-summary')?.textContent.includes('自动重试'),'cancel countdown');
  $('.od-dialog header button').click();await wait(()=>!$('.od-dialog'),'closed during backoff');
  await sleep(5200);eq('no retry after close',1,attempts);
  attempts=0;batchScenario=()=>{attempts++;throw '平台等待尚未结束'};
  await configure();option('开始去重').click();await wait(()=>$('.od-reasons'),'platform wait');
  eq('platform wait stops remaining requests',[1,'平台要求等待 2 张'],[attempts,$('.od-reasons').textContent]);
  $('.od-dialog header button').click();await wait(()=>!$('.od-dialog'),'close platform wait');
  attempts=0;delays=[1,1,0];
  batchScenario=rows=>++attempts===1?[poster.split(',')[1],{failure:'平台等待尚未结束'}]:rows.map(()=>flat.split(',')[1]);
  await configure();option('开始去重').click();await wait(()=>$('.od-summary')?.textContent.includes('平台限流'),'platform countdown');
  eq('pause at 50% with no early results',[1,1,2,0],[attempts,$('.od-dialog progress').value,$('.od-dialog progress').max,document.querySelectorAll('.od-results article').length]);
  await sleep(1200);eq('extended cooldown observed',1,attempts);
  await wait(()=>$('.od-summary[data-phase=done]'),'resume after cooldown');
  eq('resume only missing after platform deadline',[[2,1],2,2],[batchSizes.slice(-2),diagnostics.at(-1).platformWait,diagnostics.at(-1).saved]);
  $('.od-dialog header button').click();await wait(()=>!$('.od-dialog'),'close resumed');batchScenario=undefined;
  attempts=0;delays=[1,0];
  batchScenario=(rows,stream)=>{
   if(++attempts>1)return rows.map(()=>flat.split(',')[1]);
   setTimeout(()=>stream.onmessage({index:1,value:poster.split(',')[1]}),80);
   return {streamed:1,error:'平台等待尚未结束'};
  };
  await configure();option('开始去重').click();await wait(()=>$('.od-summary')?.textContent.includes('平台限流'),'stream cooldown');
  eq('late success retained despite partial invoke error',1,$('.od-dialog progress').value);
  await wait(()=>$('.od-summary[data-phase=done]'),'stream recovery');
  eq('only unstreamed slot retried',[[2,1],2],[batchSizes.slice(-2),diagnostics.at(-1).saved]);
  $('.od-dialog header button').click();await wait(()=>!$('.od-dialog'),'close streamed recovery');batchScenario=undefined;
  const checkbox=firstCard.querySelector('input[type=checkbox]');
  checkbox.click();await wait(()=>checkbox.checked,'select first card');
  button('顺序列表').click();await wait(()=>mode()==='顺序列表'&&!$('.feed-day'),'sequence');
  eq('same media DOM and grid layout',true,firstCard===card(head)&&layout===$('.candidate-grid').dataset.layout);
  eq('selection survives mode change',true,checkbox.checked);checkbox.click();
  eq('last sync time',true,!!$('.feed-sync time')&&$('.feed-sync [role=status]').title.includes('上次同步'));
  firstCard.querySelector('.candidate').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:120,clientY:100}));
  const block=()=>[...document.querySelectorAll('.cg-menu-item')].find(el=>el.textContent.includes('屏蔽此媒体 ID'));
  await wait(block,'block menu');block().click();await wait(()=>!card(500)&&!card(499)&&card(498),'hide matching ID');
  eq('same ID hidden, similar cover preserved',118,document.querySelectorAll('.candidate-slot').length);
  open();await wait(()=>card(498)&&button('已屏蔽 · 1'),'restore blocks');
  eq('block retained after reopening',null,card(500));
  button('已屏蔽 · 1').click();await wait(()=>$('dialog[open] code'),'manage blocks');
  eq('blocked media ID','document:500',$('dialog[open] code').textContent);
  button('解除屏蔽').click();await wait(()=>card(500)&&card(499)&&!button('已屏蔽 · 1'),'restore media');
  const topButton=()=>$('button[aria-label="返回顶部"]');
  const pane=$('main');
  function clearOfContent(label){
   const btn=topButton(),r=btn.getBoundingClientRect(),box=pane.getBoundingClientRect();
   eq(label+' in view',true,r.width>=32&&r.top>=box.top&&r.bottom<=box.bottom&&r.right<=box.right&&btn.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)));
   const hit=Array.from(pane.querySelectorAll('.candidate-slot,.cg-face,video,button,input,a,select')).some(el=>{
    const b=el.getBoundingClientRect();return el!==btn&&b.width>0&&b.right>r.left&&b.left<r.right&&b.bottom>r.top&&b.top<r.bottom;
   });
   eq(label+' no overlap',false,hit);
  }
  eq('hidden at top',null,topButton());
  pane.scrollTop=24;await wait(topButton,'small scroll');clearOfContent('desktop');
  pane.scrollTop=0;await wait(()=>!topButton(),'manual return hides');
  $('main').scrollTop+=offset(450)-36;
  await wait(()=>saved?.message===450,'save');const stable=saved.offset;eq('A1 stable offset',36,Math.round(stable));
  head+=2;open();await wait(()=>card(head)&&!topButton(),'reopen latest');await sleep(250);
  eq('latest clears history cursor',0,pages.at(-1)[1]);
  const reads=rawReads;signal('-8');await sleep(100);eq('T3d other peer ignored',reads,rawReads);
  eq('saved watermark advances',true,saved.seen>=head);
  eq('A1 replay stays latest',head,Number($('.candidate-slot[data-message]').dataset.message));
  signal(peer);await sleep(250);eq('no banner, month or counts',false,!!$('.feed-time,.feed-latest')||/返回最新|条新资源|\d{4} 年 \d+ 月/.test(pane.innerText));
  pane.scrollTop=24;await wait(topButton,'latest scroll');clearOfContent('scrolled');topButton().click();await wait(()=>card(head)&&pane.scrollTop===0&&!topButton(),'latest');await sleep(320);eq('A1 latest watermark',head,saved.seen);
  pane.style.setProperty('width','340px','important');await sleep(150);
  button('按时间分类').click();await wait(()=>$('.feed-day'),'restore grouped display');
  eq('narrow tools fit pane',true,pane.scrollWidth<=pane.clientWidth+1);
  pane.scrollTop=1200;await wait(topButton,'narrow scroll');clearOfContent('narrow');
  topButton().focus();eq('keyboard focus',true,document.activeElement===topButton());
  topButton().click();await wait(()=>pane.scrollTop===0&&!topButton(),'narrow return');
  pane.style.setProperty('overflow','visible','important');
  pane.style.setProperty('height','auto','important');
  await sleep(150);window.scrollBy(0,900);await wait(topButton,'document scroll');
  clearOfContent('document scroll');
  topButton().click();await wait(()=>pane.getBoundingClientRect().top>=-1&&!topButton(),'document return');
  eq('document return hidden',null,topButton());
  pane.style.removeProperty('overflow');pane.style.removeProperty('height');
  pane.style.removeProperty('width');await sleep(250);
  $('.feed-sync button').click();await wait(()=>forces.includes(true)&&$('.feed-sync time'),'manual');eq('T3d manual force',true,forces.at(-1));
  $('.ff-more-btn').click();await wait(()=>$('.ff-more-pop:not([hidden])'),'open advanced');
  $('[aria-label="展开时间轴"]').click();await wait(()=>$('.feed-date-panel'),'timeline');
  async function month(n){const field=$('[aria-label="时间轴日期"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,`2024-0${n}-04`);field.dispatchEvent(new Event('change',{bubbles:true}));await sleep(40);button('按月').click();await wait(()=>issued.length>=n,'issue '+n)}
  await month(1);await month(2);gates[1].resolve();await wait(()=>card(222),'second target');gates[0].resolve();await sleep(320);
  eq('A2 request order',[1,2],issued);eq('A2 reply order',[2,1],replies);eq('A2 retained target',0,offset(222));
  button('按年').click();await wait(()=>card(111),'year');
  eq('A2 local year',[+new Date(2024,0,1)/1000,+new Date(2025,0,1)/1000-1],spans.at(-1));
  button('按日').click();await wait(()=>card(222),'day');
  eq('A2 local day',[+new Date(2024,1,4)/1000,+new Date(2024,1,5)/1000-1],spans.at(-1));
  eq('A2 indexed jumps no remote',[1,2],issued);
  const selector=$('[aria-label="资源状态"]');eq('A3 eight states',statuses,Array.from(selector.options,o=>o.value));
  for(const status of statuses.slice(1)){
   selector.value=status;selector.dispatchEvent(new Event('change',{bubbles:true}));
   const id=statuses.indexOf(status)*10;
   await wait(()=>card(id)&&card(id+1),status);
   eq('A3 '+status+' visible + page reads',[2,2],[document.querySelectorAll('.candidate-slot').length,pages.filter(p=>p[0]===status).length]);
  }
  button('清空高级').click();await wait(()=>selector.value==='all'&&preferences.status==='all'&&document.querySelectorAll('.candidate-slot').length>2&&!$('.ff-more-btn em'),'clear index status');
  button('完成').click();await wait(()=>$('.ff-more-pop').hidden,'close advanced');
  const category=$('.ff-cat');
  category.value='media';category.dispatchEvent(new Event('change',{bubbles:true}));
  await wait(()=>preferences.category==='media','media');
  eq('media differs from all','false',$('.ff-seg-btn').getAttribute('aria-pressed'));
  $('.ff-seg-btn').click();await wait(()=>preferences.category==='all'&&document.querySelectorAll('.candidate-slot').length>2,'all categories');
  const sample=Number($('.candidate-slot').dataset.message);
  $('.ff-time').click();await wait(()=>!$('.ff-time-pop').hidden,'time choices');
  button('最近 24 小时').click();await wait(()=>!$('.candidate-slot')&&$('.ff-time').textContent==='最近 24 小时','recent only');
  $('.ff-time').click();await wait(()=>!$('.ff-time-pop').hidden,'custom choices');
  $('.ff-custom-toggle').click();await wait(()=>!$('.ff-custom-panel').hidden,'custom dates');
  for(const field of document.querySelectorAll('.ff-custom-panel input')){
   Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,new Date(date(sample)*1000).toLocaleDateString('sv-SE'));
   field.dispatchEvent(new Event('change',{bubbles:true}));
  }
  await sleep(50);button('应用').click();await wait(()=>card(sample)&&document.querySelectorAll('.candidate-slot').length===1,'one custom day');
  eq('custom day count','1 项',$('.feed-day small').textContent);
  preferences={status:'downloaded',category:'image',sort:'oldest',filenameOnly:true};
  open(row(210));await wait(()=>card(210)?.dataset.located==='true','target despite saved filters');
  eq('single exact highlight despite persisted SQL and view filters',1,document.querySelectorAll('[data-located]').length);
  eq('saved preferences untouched',['image','oldest','downloaded'],[preferences.category,preferences.sort,preferences.status]);
  eq('centered in scroll pane',120,offset(210));
  const replaced=row(211);replaced.catalog.version='obsolete';open(replaced);
  await wait(()=>$('.group-feed [role=alert]')?.textContent.includes('已变更'),'replaced version');
  eq('replaced slot never highlighted',null,$('[data-located]'));
  open(row(222));await wait(()=>$('.group-feed [role=alert]')?.textContent.includes('已失效'),'deleted target');
  eq('no neighbour substitution for deleted slot',null,$('[data-located]'));
  eq('locating does not probe dates',[1,2],issued);
  eq('no unrelated IPC',[],bad);return {trace};
 }catch(e){return {trace,error:String(e)+' blocked='+bad.join(',')}}finally{tree.unmount()}
};
