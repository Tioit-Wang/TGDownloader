import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import GroupFeed from '../src/GroupFeed';
import {MediaContext} from '../src/mediaContext';
import '../src/App.css';
import '../src/Groups.css';
const account='123',peer='-5',root='synthetic',scope='reading-ui';
const $=s=>document.querySelector(s),sleep=ms=>new Promise(r=>setTimeout(r,ms));
const trace=[],issued=[],replies=[],pages=[],forces=[],bad=[];
const spans=[];
const wait=async(fn,label)=>{for(let i=0;i<90;i++){if(fn())return;await sleep(40)}throw Error('timeout '+label)};
const eq=(name,expected,actual)=>{if(JSON.stringify(expected)!==JSON.stringify(actual))throw Error(`${name} expected ${expected} got ${actual}`);trace.push({name,actual})};
const gates=[Promise.withResolvers(),Promise.withResolvers()];
const fence={epoch:1,generation:1};
let head=500,serial=0,saved,rawReads=0;
let preferences={status:'all',category:'video',sort:'newest',filenameOnly:false};
const date=id=>1704067200+id*86400;
const row=id=>({peer,message_id:id,date:date(id),kind:'video',line:id,media_id:`document:${id}`,name:'sample.mp4',size:512,catalog:{remote:'normal',item:0,version:'v',local:'none',sources:[]}});
const slot=message=>({message,published:date(message),item:0});
const cursor=id=>({...fence,id,rank:date(id)});
const statuses=['all','undownloaded','downloading','downloaded','favorite','similar','unavailable','missing'];
const base=()=>({root,newest:head,rows:[row(head)],bytes:512,count:1,next:null,anchor:null});
window.isTauri=true;
window.__TAURI_INTERNALS__={async invoke(cmd,args={}){
 if(cmd==='catalog_preferences')return preferences=args.settings??preferences;
 if(cmd==='catalog_anchor'){
  const r=args.request;
  if(r.op==='date')spans.push([r.from,r.to]);
  if(r.op==='save'){saved=r;return {saved:true}}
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
 if(cmd==='media_covers')return args.choices.map(()=>null);
 if(cmd==='preview_cache')return null;
 bad.push(cmd);throw Error('unexpected command');
}};
const style=document.createElement('style');style.textContent='main.desk-pane{display:block!important;width:880px!important;height:400px!important;overflow-y:auto!important;overflow-anchor:none;padding:0!important}.candidate-slot{height:160px!important;animation:none!important}.candidate-grid{gap:0!important}.candidate{height:150px!important}';document.head.append(style);
const tree=createRoot($('#root'));
const open=()=>tree.render(h(MediaContext.Provider,{value:{scope,hover(){},favorite:()=>false,progress:()=>0,local:()=>false}},h('main',{className:'desk-pane'},h(GroupFeed,{key:++serial,scope,account,args:{group:peer,root,proxy:''},busy:false,active:true,enqueue:()=>bad.push('enqueue')}))));
const card=id=>$(`[data-message="${id}"]`);
const offset=id=>Math.round(card(id).getBoundingClientRect().top-$('main').getBoundingClientRect().top);
const button=text=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent===text);
const signal=group=>window.dispatchEvent(new CustomEvent('cadence-committed',{detail:{peer:group,account}}));
window.exerciseReading=async()=>{
 try{
  open();await wait(()=>card(450)&&forces.length,'mount');await sleep(350);
  $('main').scrollTop+=offset(450)-36;
  await wait(()=>saved?.message===450,'save');const stable=saved.offset;eq('A1 stable offset',36,Math.round(stable));
  head+=2;open();await wait(()=>card(450)&&$('.feed-latest')?.innerText.includes('2 条'),'restore');await sleep(250);
  eq('A1 restored px',36,offset(450));eq('A1 seek cursor',463,pages.at(-1)[1]);
  eq('A1 subpixel retained',stable,card(450).getBoundingClientRect().top-$('main').getBoundingClientRect().top);
  const reads=rawReads;signal('-8');await sleep(100);eq('T3d other peer ignored',reads,rawReads);
  signal(peer);await wait(()=>rawReads>reads,'cadence event');await sleep(200);eq('A1 replay stable',36,offset(450));
  head+=2;signal(peer);await wait(()=>$('.feed-latest')?.innerText.includes('4 条'),'live update');
  eq('A1 live update pinned',36,offset(450));
  signal(peer);await sleep(250);eq('A1 replay not double counted',true,$('.feed-latest').innerText.includes('4 条'));
  $('.feed-latest').click();await wait(()=>card(head)&&$('main').scrollTop===0,'latest');await sleep(320);eq('A1 latest watermark',head,saved.seen);
  button('刷新').click();await wait(()=>forces.includes(true),'manual');eq('T3d manual force',true,forces.at(-1));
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
  eq('no unrelated IPC',[],bad);return {trace};
 }catch(e){return {trace,error:String(e)+' blocked='+bad.join(',')}}finally{tree.unmount()}
};
