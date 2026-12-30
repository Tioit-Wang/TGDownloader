// Synthetic IPC only. No actual file or remote stream is ever opened.
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import '../src/App.css';
import ReviewPanel from '../src/ReviewPanel.tsx';
import {desktop} from '../src/desktop.ts';
const media={name:'合成片段 · 雨滴.mp4',peer:'-41',message:12,width:1280,height:720,durationMs:30000,bytes:4734000};
const item={candidateId:3,taskId:1,revision:'v1',incoming:media,existing:{...media,name:'合成片段 · 窗景.mp4',message:9,bytes:4900000},reasons:['封面感知距离 2','分辨率相同','时长接近']};
const rows=[item,{...item,revision:'v2',candidateId:4,incoming:{...media,durationMs:null}},{...item,revision:'v3',candidateId:5}];
const log=[];
let changed=true;
window.__TAURI_INTERNALS__={async invoke(cmd,{account,root,request}){
  if(cmd!=='subscription_review'||account!=='420'||root!=='fixture')throw Error();
  if(!request){log.push('list');return {items:rows.slice()}}
  const {candidateId,taskId,action,revision}=request;
  const i=rows.findIndex(x=>x.candidateId===candidateId&&x.taskId===taskId&&x.revision===revision);
  if(i===-1||Object.keys(request).length!==4)throw Error();
  log.push(action);
  if(action==='compare')return {state:'review',local:100,remote:{peer:'-41',message_id:12,media_id:'document:12'}};
  if(action==='manual'&&changed){changed=false;return {state:'review',conflict:'文件已变化，请重新核验'}}
  rows.splice(i,1);return {state:action};
}};
desktop.stream=async(_proxy,row,close)=>{log.push(close===200?'close':row?.media_id==='document:12'?'open':'invalid');return 200};
desktop.releaseLocal=async id=>{log.push(id===100?'release':'invalid')};
const video=URL.createObjectURL(new Blob([],{type:'video/webm'}));
desktop.videoUrl=()=>video;
const root=createRoot(document.querySelector('#root'));
const frame=()=>new Promise(resolve=>setTimeout(resolve,35));
const q=s=>document.querySelector(s);
const click=t=>[...document.querySelectorAll('button')].find(b=>b.textContent===t).click();
function check(ok,why){if(!ok)throw Error(why)}
async function wait(fn){for(let i=0;i<100;i++){if(fn())return;await frame()}throw Error('timeout')}
async function run(){
  const mount=()=>root.render(h(ReviewPanel,{account:'420',root:'fixture',proxy:''}));
  mount();await wait(()=>q('article'));
  const [a,b]=document.querySelectorAll('.review-side');
  check(a.offsetTop===b.offsetTop&&a.offsetLeft<b.offsetLeft&&q('h3 span').textContent==='3','columns or count');
  check(log.join()==='list'&&!q('video')&&document.body.innerText.includes('未知'),'unexpected playback or missing value');
  if(location.hash==='#capture')return;
  click('播放对比');await wait(()=>document.querySelectorAll('video').length===2);
  check(log.join()==='list,compare,open'&&rows.length===3,'preview decided');
  root.render(null);await wait(()=>log.includes('close'));mount();await wait(()=>q('article'));
  check(log.join()==='list,compare,open,release,close,list'&&!q('video'),'leaked lease');
  click('使用已有文件');await wait(()=>q('[role=status]').textContent.includes('重新核验'));
  check(rows.length===3,'replacement incorrectly accepted');
  click('使用已有文件');await wait(()=>q('h3 span').textContent==='2');
  click('继续下载');await wait(()=>q('h3 span').textContent==='1');
  click('忽略本次');await wait(()=>q('.review-empty'));
  check(log.join()==='list,compare,open,release,close,list,manual,manual,download,ignored','wrong IPC trace');
  document.body.textContent='PASS '+log.join('>');
}
run().catch(e=>{document.body.textContent='FAIL '+e.message+' '+log.join('>')});
