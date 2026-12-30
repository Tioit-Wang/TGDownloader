// No network, server, user profile or dist output. Actual React + synthetic Tauri IPC.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'vite';

async function exercise(React,createRoot,Settings){
 const checks=[];
 function check(ok,label){if(!ok)throw Error(label);checks.push(label)}
 const rows=[['-1','photo',10,6],['-2','cover',0,6],['-1','index',25,0],['-2','dedup',12,0],['unassigned','playback',128,0]]
  .map(([peer,category,bytes,shared])=>({peer,category,bytes,shared,count:1}));
 const calls=[];
 window.__TAURI_INTERNALS__={invoke:async (name,args)=>{
  calls.push({name,args});
  if(name==='preview_usage')return {directory:'fixture',total:144,managed:16,common:6,playback:128,index_payload:37,index_shared:0,rows};
  if(name==='preview_cleanup')return {count:1,bytes:10,busy:0,token:'synthetic'};
  throw Error('unexpected IPC');
 }};
 const wait=async fn=>{for(let i=0;i<120;i++){if(fn())return;await new Promise(r=>setTimeout(r,20))}throw Error('timeout')};
 const all=s=>[...document.querySelectorAll(s)];
 const text=()=>document.body.innerText;
 const button=label=>all('button').find(b=>b.textContent===label);
 createRoot(document.getElementById('root')).render(React.createElement(Settings,{account:'1',root:'fixture-download'}));
 await wait(()=>all('tbody tr').length===5);
 check(all('.ps-totals b').map(x=>x.textContent).join(',')==='144 B,16 B,128 B','files 16+128=144, shared counted once');
 check(text().includes('SQLite 索引文本 37 B')&&text().includes('未归属'),'SQLite payload separate, unassigned slot visible');
 check(['资源索引','查重索引','播放缓存'].every(k=>text().includes(k+'（只读）')),'indexes and playback read-only');
 check(all('label').map(x=>x.textContent).join(',')==='图片预览,视频封面'&&button('预览清理').disabled,'only two selectable categories');
 all('input[type=checkbox]')[0].click();
 await wait(()=>!button('预览清理').disabled);
 button('预览清理').click();await wait(()=>button('确认清理'));
 check(calls.length===2&&calls[1].name==='preview_cleanup'&&calls[1].args.scope.categories.join()==='photo'&&!('token' in calls[1].args),'only selected scope previewed, no confirmation');
 check(text().includes('预计释放 10 B')&&text().includes('迁移整个预览目录（16 B）'),'release estimate distinct from migration size');
 return checks;
}
const entry=`import React from 'react'; import {createRoot} from 'react-dom/client'; import Settings from '/src/PreviewSettings.tsx';
(${exercise.toString()})(React,createRoot,Settings).then(result=>document.title=JSON.stringify(result),e=>document.title='failed: '+e.message);`;
const bundle=await build({configFile:false,publicDir:false,logLevel:'error',build:{write:false,rolldownOptions:{input:'fixture'}},
 plugins:[{name:'fixture',resolveId:id=>id==='fixture'?'\0fixture':null,load:id=>id==='\0fixture'?entry:null}]});
const js=bundle.output.find(f=>f.type==='chunk'&&f.isEntry).code;
const exe=[process.env.CHROMIUM_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium'].find(p=>p&&existsSync(p));
assert(exe&&process.env.PI_SCRATCH_DIR);
const tmp=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'t3b-ui-'));
try{
 const page=join(tmp,'fixture.html');
 writeFileSync(page,`<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src 'none';script-src 'unsafe-inline'"><title>pending</title><div id=root></div><script type=module>${js.replaceAll('</script','<\\/script')}</script>`);
 const dom=execFileSync(exe,['--headless=new','--no-first-run','--disable-extensions','--disable-background-networking','--disable-sync','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND',`--user-data-dir=${join(tmp,'profile')}`,'--virtual-time-budget=5000','--dump-dom',pathToFileURL(page).href],{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:25000,maxBuffer:4194304});
 const result=dom.match(/<title>(.*?)<\/title>/)?.[1];
 assert(result?.startsWith('['),result);
 const checks=JSON.parse(result);assert.equal(checks.length,6);
 for(const check of checks)console.log('UI_ASSERT '+check);
}finally{rmSync(tmp,{recursive:true,force:true,maxRetries:10})}
