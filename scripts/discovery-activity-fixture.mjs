import React from 'react';
import {createRoot} from 'react-dom/client';
import DiscoverySettings from '/src/DiscoverySettings.tsx';
const $=s=>document.querySelector(s), all=s=>[...document.querySelectorAll(s)];
const trace=s=>$('#result').textContent+=s;
const tick=()=>new Promise(r=>setTimeout(r,20));
const wait=async fn=>{for(let i=0;i<80;i++){if(fn())return;await tick()}throw Error('timeout')};
const verify=(test,name)=>{if(!test)throw Error(name);trace(`PASS ${name}\n`)};
const base={mode:'media',quality:'original',minBytes:null,maxBytes:null,minSeconds:null,maxSeconds:null,minHeight:null,include:[],exclude:[],directory:''};
const group={peer:'-7',grantRevision:3,revision:7,baseline:100,watermark:102,cursor:null,paused:false,indexPaused:false,rules:null,replacement:false,candidates:2};
const state={generation:8,global:base,globalRevision:4,groups:[group]};
const requests=[],saves=[];
window.mock={
 async read(account){if(account!=='1')throw Error('scope');return structuredClone(state)},
 async save(request){saves.push(request);group.revision++;group.rules=request.rules??null;return {...structuredClone(state),change:{effective:1000,updated:2,withdrawn:1,protected:4,started:5,decided:6}}},
 async invoke(cmd,{request:q}){
  if(cmd!=='discovery_activity'||q.account!=='1'||q.generation!==8)throw Error('scope');requests.push(q);
  if(q.detail)return {snapshot:42,next:null,entries:[{id:3,at:3,attempt:3,result:'completed',reason:'completed'},{id:2,at:2,attempt:2,result:'failed',reason:'failed'},{id:1,at:1,attempt:1,result:'failed',reason:'failed'}]};
  const row={peer:'-7',message:102,version:'document:1',item:0,matched:true,firstSeen:50,published:49,ruleRevision:2,grantRevision:3,result:'duplicate',reason:'reuse'};
  return {snapshot:42,next:q.before?null:2,totals:{discovered:2,matched:2,completed:0,waiting:0,duplicate:2,review:0,failed:0,filtered:0,withdrawn:0},entries:[{...row,id:q.before?1:2}]};
 },
};
const change=async(el,value)=>{Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,value);el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));await tick()};
const click=async s=>{$(s).click();await tick()};
async function run(){
 createRoot($('#app')).render(React.createElement(DiscoverySettings,{account:'1',proxy:'fixture',groups:[{peer:'-7',dialog:{title:'Synthetic A'}}]}));
 await wait(()=>$('.ds-editor summary'));await click('.ds-editor summary');await wait(()=>$('[name=recheck]'));
 verify(!requests.length&&!$('[name=recheck]').checked&&$('.ds-editor input').checked,'B1 lazy query and recheck off');
 await click('.ds-editor input');await change($('.ds-editor [name=mode]'),'video');await click('.ds-editor button');
 verify(saves.length===1&&saves[0].action==='group'&&saves[0].rules.mode==='video'&&!saves[0].recheck&&saves[0].revision===7&&saves[0].globalRevision===4&&saves[0].grantRevision===3,'B1 scoped override without recheck');
 await click('.ds-editor summary');await wait(()=>$('[name=recheck]'));await click('.ds-editor input');await click('[name=recheck]');await click('.ds-editor button');
 verify(saves[1].action==='inherit'&&saves[1].peer==='-7'&&saves[1].revision===8&&saves[1].recheck&&$('[role=status]').textContent.includes('撤出 1'),'B2 opt-in inherit and outcome');
 await click('.ds-activity summary');await wait(()=>$('.ds-totals button'));verify(all('.ds-totals button').length===7&&requests.length===1,'C1 seven totals');
 await change($('.ds-activity select'),'-7');for(const input of all('.ds-activity input'))await change(input,'2026-12-30');await click('.ds-totals button:nth-child(5)');
 const q=requests.at(-1);verify(q.peer==='-7'&&q.result==='duplicate'&&q.snapshot===42&&q.from===+new Date(2026,11,30)/1000&&q.until===+new Date(2026,11,31)/1000,'C2 local midnight and result snapshot');
 await click('.ds-activity button:last-child:not(.ds-row button):not(.ds-totals button)');await wait(()=>all('.ds-resource').length===2);
 verify(requests.at(-1).before===2&&requests.at(-1).snapshot===42,'C2 keyset continuation');
 await click('.ds-resource summary');await wait(()=>all('.ds-resource li').length===3);verify(requests.at(-1).detail===2&&requests.at(-1).snapshot===42&&all('.ds-resource li').filter(e=>e.textContent.includes('传输失败')).length===2,'C1 two failures in detail');
 await click('.ds-activity .ds-row button');const reset=requests.at(-1);verify(!reset.peer&&!reset.from&&!reset.until&&!reset.snapshot&&reset.result==='discovered'&&!saves[2],'C2 clear no mutation');trace('complete');
}
run().catch(e=>trace('FAIL '+e.message));
