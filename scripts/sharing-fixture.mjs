// Test-only Tauri boundary. Session storage survives a page reload in the temporary browser.
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import '../src/App.css';
import '../src/Groups.css';
import SharingSettings from '../src/SharingSettings.tsx';
import MediaHost from '../src/MediaHost.tsx';
import MediaLibrary from '../src/MediaLibrary.tsx';
import {configurePreviewStore} from '../src/previewStore.ts';
const root=createRoot(document.getElementById('root'));
const p=window.probe={copies:[],errors:[],pages:0,policies:[]};
const rows=[1,9,-1].map(id=>({id,name:`合成 ${id}`,media_id:`document:${Math.abs(id)}`,peer:'-41',message:20+id,
  format:id===1?'webm':'png',bytes:55555,finished:1700000000,durationMs:null,favorite:false}));
const blank=document.createElement('canvas').toDataURL('image/jpeg');
window.isTauri=true;
window.__TAURI_INTERNALS__={async invoke(cmd,args={}){
 if(cmd==='sharing_policy'){
  const {account,peer,write,policy}=args;
  p.policies.push(args);
  if(p.fail){p.fail=false;throw Error('fixture')}
  if(p.hold){p.hold=false;await new Promise(resolve=>{p.release=resolve})}
  const data=JSON.parse(sessionStorage.getItem(account)||'{"global":"mark"}');
  if(write){data[peer??'global']=policy;sessionStorage.setItem(account,JSON.stringify(data))}
  const override=peer?data[peer]??null:null;
  return {global:data.global,override,effective:override??data.global,source:override?'group':'global'};
 }
 if(cmd==='save_media_copy'){
  p.copies.push(args);
  await new Promise(resolve=>{p.finish=resolve});
  if(p.copies.length===1)throw Error('fixture');
  return;
 }
 if(cmd==='media_page'){
  const f=args.filter;
  if(!f.coverId&&!f.favorites)p.pages++;
  return {rows:f.favorites?[]:f.coverId?[{...rows[0],coverKey:'b'.repeat(64)}]:structuredClone(rows),more:false};
 }
 if(cmd==='media_groups')return [];
 if(cmd==='preview_cache'||(cmd==='media_action'&&args.action==='thumb'))return blank;
 p.errors.push(cmd);throw Error('unexpected');
}};
const groups=['-41','-42'].map((peer,i)=>({peer,dialog:{title:i?'合成 B'.repeat(60):'合成 A'}}));
p.settings=(account='420',empty=false)=>root.render(h('div',{className:'settings-stack'},h(SharingSettings,{account,groups:empty?[]:groups})));
configurePreviewStore({account:'420',root:'demo'});
p.library=(account='420',directory='demo')=>root.render(h(MediaHost,{scope:JSON.stringify([account,directory]),jobs:[],proxy:'',view:'media'},h(MediaLibrary,{path:'demo'})));
window.q=s=>document.querySelector(s);
window.change=(i,v)=>{const el=document.querySelectorAll('.sharing-settings select')[i];el.value=v;el.dispatchEvent(new Event('change',{bubbles:true}))};
window.activePolicy=()=>q('.sharing-effective')?.innerText||'';
window.button=text=>[...document.querySelectorAll('button')].find(b=>b.innerText.trim()===text);
p.settings();
