// Vite only. Production MediaHost, library, player and IPC bindings; only native responses are simulated.
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import MediaHost from '../src/MediaHost.tsx';
import MediaLibrary from '../src/MediaLibrary.tsx';
import {configurePreviewStore} from '../src/previewStore.ts';

const root = createRoot(document.getElementById('root'));
const scope = JSON.stringify(['420','demo']);
const p = window.probe = {queries:0, mode:'full', folders:[], videos:[], errors:[]};
const row = (id,name,bytes=12582912) => ({id, name:`合成 · ${name}.webm`, media_id:`document:${id}`, peer:`-${400+id}`, message:20+id,
  format:'webm', bytes, finished:1700000000, durationMs:30000, favorite:false});
const target = row(1,'原视频');
const rows = [target, {...row(9,'图片'),format:'png',name:'合成图片.png'}];
const item = (row,evidence) => ({row,evidence:[evidence],width:1920,height:1080,codec:'H.264',quality:'1080p',status:'ready'});
const full = {target:item(target,'已核验本地文件'), exact:[item(row(2,'跨群副本'),'正文 SHA-256 相同')],
  otherQuality:[{...item({...row(3,'低码率',6500000),peer:target.peer,message:target.message},'同一版本的不同视频源'),width:1280,height:720,quality:'720p'}],
  similar:[{...item(row(4,'等时长重编码',8100000),'黑屏或同封面，正文摘要不同，证据不足'),codec:'HEVC'}], pending:2,missing:1};
const empty = {...full,exact:[],otherQuality:[],similar:[],pending:0,missing:0};
const blank = document.createElement('canvas').toDataURL('image/jpeg');
window.isTauri = true;
window.__TAURI_INTERNALS__ = {
  convertFileSrc(id,protocol) {
    if (protocol !== 'tgdvideo' || !['1','4'].includes(id)) p.errors.push('unexpected-protocol');
    p.videos.push(+id);return window.clips[id];
  },
  async invoke(cmd, args={}) {
    if (cmd==='report_playback' && args.sample) return;
    const {filter,id,action} = args;
    if (cmd==='media_page') return {rows:filter.favorites?[]:filter.coverId?[{...target,coverKey:'a'.repeat(64)}]:structuredClone(rows),more:false};
    if (cmd==='media_groups') return [];
    if (cmd==='preview_cache' || (cmd==='media_action' && action==='thumb')) return blank;
    if (cmd==='media_action' && action==='folder') {p.folders.push(id);if(p.failFolder)throw Error('demo');return '';}
    if (cmd==='media_duplicates') {
      if (args.workspaceScope!==scope || !Object.keys(target).every(k=>args.row[k]===target[k])) p.errors.push('wrong-input');
      p.queries++;
      if (p.mode==='late') return new Promise(resolve=>{p.release=()=>resolve(full);});
      if (p.mode==='error') throw Error('demo');
      if (p.mode==='full') return structuredClone(full);
      if (p.mode==='empty') return empty;
      return {...empty,target:{...empty.target,status:p.mode,codec:null,width:null,height:null,quality:null,evidence:[],row:{...target,durationMs:null}}};
    }
    p.errors.push(cmd);throw Error('Unexpected mock IPC');
  },
};
configurePreviewStore({account:'420',root:'demo'});
p.render=(workspace=scope)=>root.render(h(MediaHost,{scope:workspace,jobs:[],proxy:'',view:'media'},h(MediaLibrary,{path:'demo'})));
p.render();
