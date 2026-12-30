import {createElement} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {mockIPC} from '@tauri-apps/api/mocks';
import {emit} from '@tauri-apps/api/event';
import {useDiscovery} from '../src/useDiscovery';
import {cadenceHead} from '../src/cadenceBridge';
import CadenceSettings from '../src/CadenceSettings';
const result=document.getElementById('result');
const check=(ok,label)=>{if(!ok)throw Error(label);result.textContent+=`UI_ASSERT ${label}\n`};
const wait=()=>new Promise(resolve=>setTimeout(resolve,40));
const calls=[],errors=[];
let policy={index:true,cover:true,subscription:true},updates=0,reject=false;
mockIPC(async(cmd,args)=>{
 calls.push({cmd,args});
 if(cmd==='cadence_settings'){
  if(args.settings){if(reject)throw Error('save');policy=args.settings}
  return policy;
 }
 if(cmd==='cadence_focus')return;
 if(cmd==='cadence_head')return {root:'fixture',rows:[],bytes:0,count:0};
 if(cmd==='catalog_feed')return {root:'fixture',rows:[],cooling:false};
 errors.push(cmd);throw Error('unexpected IPC');
},{shouldMockEvents:true});
const root=createRoot(document.getElementById('app'));
const tracked=[{peer:'-1',removed:false,permission:'allowed',dialog:{id:'-1',protected:false}}];
function Host({peer,visit}){
 useDiscovery('1','fixture',2,tracked,'fixture-proxy',e=>errors.push(e),peer,visit);
 return createElement(CadenceSettings);
}
const draw=(peer,visit)=>flushSync(()=>root.render(createElement(Host,{peer,visit})));
const buttons=()=>Array.from(document.querySelectorAll('input[role=switch]'));
const count=cmd=>calls.filter(x=>x.cmd===cmd).length;
const scope={account:'1',generation:2,peer:'-1'};
window.addEventListener('catalog-committed',()=>updates++);
async function main(){
 draw(null);await wait();
 check(buttons().length===3&&buttons().every(b=>b.checked),'A3 read three enabled switches');
 for(let i=0;i<3;i++){
  buttons()[i].click();await wait();
  check(buttons().every((b,j)=>b.checked===(j>i))&&Object.values(policy).every((v,j)=>v===(j>i)),`A3 independent persisted switch ${i+1}`);
 }
 reject=true;buttons()[2].click();await wait();
 check(!buttons()[2].checked&&document.querySelector('[role=alert]'),'A3 rejected write retains prior policy');
 draw('-1');await cadenceHead('-1','fixture-proxy',undefined,true);
 check(calls.at(-1).cmd==='cadence_head'&&calls.at(-1).args.force&&calls.at(-2).args.peer==='-1','A1 manual waits for focus and bypasses receipt');
 await emit('cadence-committed',{...scope,generation:1});await emit('cadence-committed',scope);
 check(updates===1,'A1 stale generation rejected');
 await emit('cadence-cover',{...scope,peer:'-2'});await emit('cadence-cover',scope);
 check(count('catalog_feed')===1,'A3 cover hint only reads authorized local group');
 draw('-2','fixture-visit');await wait();
 check(calls.at(-1).args.visit==='fixture-visit'&&calls.at(-2).args.peer===null,'A2 leave before explicit visit');
 window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));await wait();
 window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));await wait();
 check(calls.at(-1).args.peer===null,'A2 cached page cannot renew removed visit');
 root.unmount();await wait();await emit('cadence-committed',scope);
 check(updates===1&&calls.at(-1).args.peer===null&&!errors.length,'A2 unmount releases focus and listeners; no tick or task IPC');
 result.textContent+='FIXTURE complete';
}
main().catch(e=>{result.textContent+='FIXTURE failed '+e.message});
