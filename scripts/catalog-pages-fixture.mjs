// Vite-only entry. Keep React, the grid, IntersectionObserver and desktop bindings real.
import {createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import GroupFeed from '../src/GroupFeed';
import MediaHost from '../src/MediaHost';
import '../src/App.css';
import '../src/Groups.css';

const mode = location.search.slice(1), account = '202', root = 'sandbox', date = 1700000000;
const A = '-201', B = '-202', trace = [], failures = [], fixture = [];
const gate = Promise.withResolvers(), request = [], anchors = [];
const range = n => Array.from({length:n}, (_, i) => n-i);
const check = (ok, reason) => { if (!ok) failures.push(reason); };
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const row = (peer, id, i) => ({peer, line:i+1, message_id:id, media_id:`document:${id}`,
  name:`fixture-${id}.mp4`, kind:'video', date, size:4096, width:320, height:180, duration:2,
  catalog:{remote:'normal', local:'none', versions:1, version:`document:${id}`, item:0, sources:[]}});
let ids = {offline:range(241), gaps:[10,9,4,3], empty:[10,9], switch:[10], sync:[4,3]}[mode];
const historyCase = ['stall','race','resume','unknown','cycle'].includes(mode);
if (mode === 'newgap' || historyCase) ids = [10,9];
const syncCalls=[];
let gaps = mode === 'gaps' ? [{lo:5,hi:8}] : [];
let next = gaps.length || mode === 'empty' ? 9 : null;
if (mode === 'newgap' || historyCase) next = 9;
const page = (peer, list) => ({root, rows:list.map((id,i) => row(peer,id,i)), count:list.length,
  bytes:list.length*4096, newest:list[0], next, gaps, anchor:null});
window.isTauri = true;
window.__TAURI_INTERNALS__ = {async invoke(cmd, args = {}) {
  const peer = args.peer ?? args.group;
  if (cmd === 'preview_cache' && args.account===account && args.root===root && [A,B].includes(args.key?.peer) && args.value==null) return null;
  if (cmd === 'catalog_preferences' && args.account===account && args.root===root && [A,B].includes(peer) && args.settings==null) return {category:'media',sort:'newest',filenameOnly:false};
  if (cmd === 'media_covers' && mode !== 'offline' && [A,B].includes(peer)) return args.choices.map(() => null);
  if (cmd === 'catalog_feed' && args.account === account && args.root === root && [A,B].includes(peer)) {
    const after = args.after?.key?.message ?? null;
    if (args.after != null) check(args.after.published === date && args.after.key?.item === 0, 'anchor-fields');
    anchors.push(after);
    const list = (peer === B ? [21,20] : ids).filter(id => after === null || id < after).slice(0,120);
    trace.push(`feed${peer}:${after ?? 'head'}:${list.length}`);
    const result = page(peer,list);
    if (list.length === 120) result.anchor = {published:date,key:{message:list.at(-1),item:0}};
    return result;
  }
  if (cmd==='sync_all' && mode==='sync') {
    const r=args.request;
    check(r.account===account&&r.root===root&&r.peer===A&&r.proxy==='','sync-scope');
    syncCalls.push(r.action);trace.push(`sync:${r.action}`);
    if(r.action==='start'&&!r.token)return {token:'fixture',state:'running',pages:0,rows:0};
    if(r.action==='status'&&r.token==='fixture'){
      ids=[4,3,2,1];return {token:r.token,state:'complete',pages:1,rows:2};
    }
    failures.push('bad-sync-action');throw Error('unexpected sync');
  }
  const head = cmd === 'cadence_head' && args.proxy === '' && args.visit === null && typeof args.force === 'boolean' && !('before' in args);
  const history = cmd === 'preview_links' && args.root === root && Number.isInteger(args.before);
  if ((head || history) && peer === A && mode !== 'offline') {
    const before = args.before ?? null;
    request.push(before); trace.push(`remote:${before ?? 'head'}`);
    if (mode === 'switch') {
      await gate.promise; trace.push('late-A'); ids = [11,10]; return page(A,[11]);
    }
    if(mode==='sync'&&before===null)return page(A,ids);
    if (historyCase) {
      if (before === null) return page(A,ids);
      if (mode === 'cycle') {
        next=before===9?14:9;gaps=next===14?[{lo:11,hi:13}]:[];
        ids=[14,10,9];return page(A,[]);
      }
      if (before === 9 && request.length === 2) {
        if (mode === 'race') { next=5; throw Error('收录失败或页面已过期'); }
        if (mode === 'unknown') { next=null;ids=[]; }
        return {...page(A,[]),next:null}; // bare empty transport is not an end marker
      }
      if (before === (mode === 'stall'?9:5)) { next=null;ids=[10,9,2];return page(A,[2]); }
    }
    if (mode === 'newgap') {
      if (before === null) return page(A,ids);
      if (before === 9) { ids=[14,10,9]; gaps=[{lo:11,hi:13}]; next=14; return page(A,[]); }
      if (before === 14) { ids=[14,13,12,11,10,9,8]; gaps=[]; next=null; return page(A,[13,12,11,10,9,8]); }
    }
    if (mode === 'gaps' && before === 9 && request.length === 1) {
      gaps = []; next = null; ids = [10,9,8,7,6,5,4,3]; return page(A,[8,7,6,5]);
    }
    if (mode === 'empty') {
      if (before === null) return page(A,[10,9]);
      if (before === 9) { next = 5; trace.push('empty:9-5'); return page(A,[]); }
      if (before === 5) throw Error('fixture-offline');
    }
  }
  failures.push(`unexpected:${cmd}`); throw Error('blocked IPC');
}};

const tree = createRoot(document.getElementById('root'));
const enqueue = async () => { failures.push('download'); throw Error('blocked'); };
function open(group) {
  const scope = JSON.stringify([account,root,group]);
  const localOnly = mode === 'offline' || group === B;
  tree.render(h(MediaHost,{scope:'sandbox', jobs:[], view:'groups', proxy:'', download:enqueue},
    h('main',{className:'desk-pane',style:{height:'660px',width:'1240px',overflowY:'auto'}},
      h(GroupFeed,{key:scope, scope, account, args:{group,root,proxy:''}, active:true, busy:false, localOnly, enqueue}))));
}
const sleep = ms => new Promise(resolve => setTimeout(resolve,ms));
const cards = () => Array.from(document.querySelectorAll('.candidate-slot .cg-id'),
  el => Number(el.textContent.slice(1)));
async function wait(fn, reason) {
  for (let i=0; i<160; i++) { if (fn()) return; await sleep(40); }
  throw Error(reason);
}
function verify(expected) {
  const actual = cards();
  trace.push(`dom:${actual.length}:${actual[0]}-${actual.at(-1)}:unique=${new Set(actual).size}`);
  check(same(actual,expected), `dom-order-${expected.length}`);
  check(document.querySelector('.cg-count')?.innerText.includes(`${expected.length} / ${expected.length}`), 'count');
}
window.exercisePages = async () => {
  try {
    open(A);
    await wait(() => cards().length, 'initial-grid');
    const main = document.querySelector('main');
    if (historyCase) {
      if (mode === 'cycle') {
        await wait(()=>main.innerText.includes('历史补充已暂停'),'cycle-not-stopped');
        await sleep(1700);
        check(same(request,[null,9,14,9]),'duplicate-redirect');
        return {trace,failures,fixture};
      }
      await wait(()=>request.length>=2,'no-history');
      await sleep(950);
      if (mode !== 'race') {
        check(same(request,[null,9]),'automatic-retry');
        check(!/已到末尾|已同步/.test(main.innerText),'unconfirmed-end');
        check(main.innerText.includes('历史未收全'),'missing-pause');
        if (mode === 'unknown') return {trace,failures,fixture};
        if (mode === 'stall') main.querySelector('[role=alert] button')?.click();
        else { next=5;window.dispatchEvent(new CustomEvent('cadence-committed',{detail:{account,peer:A}})); }
      }
      await wait(()=>cards().length===3&&main.innerText.includes('已到末尾'),'no-recovery');
      check(same(request,[null,9,mode==='stall'?9:5])&&!main.querySelector('[role=alert]'),'wrong-resume');
      verify([10,9,2]);
    } else if(mode==='sync'){
      await wait(()=>anchors.length===2&&main.querySelector('.feed-sync time'),'initial-sync');
      verify([4,3]);
      check(!syncCalls.length,'unexpected-auto-sync');
      main.querySelector('.cg-more-btn')?.click();
      await wait(()=>main.querySelector('.sync-all button')?.checkVisibility(),'history in more');
      const button=main.querySelector('.sync-all button');
      check(button?.innerText==='同步全部'&&!button.disabled,'missing-sync-all');
      button.click();
      await wait(()=>cards().length===4&&main.innerText.includes('收录完成'),'sync-missing');
      verify([4,3,2,1]);
      check(same(syncCalls,['start','status'])&&same(request,[null])&&anchors.length===3,'sync-extra-network');
      check(main.innerText.includes('只收录，不下载'),'missing-no-download');
    } else if (mode === 'offline') {
      for (const n of [120,240,241]) {
        await wait(() => cards().length >= n, `scroll-${n}`);
        verify(range(241).slice(0,n));
        main.scrollTop = main.scrollHeight;
        check(main.scrollTop > 0, 'no-scroll');
      }
      await sleep(450);
      check(main.innerText.includes('已到末尾'), 'missing-end');
      check(same(anchors,[null,122,2]) && !request.length, 'offline-ipc');
    } else if (mode === 'gaps') {
      await wait(() => request.length, 'no-gap-request');
      check(same(request,[9]), 'exclusive-gap-first');
      await wait(() => cards().length === 8, 'gap-not-merged');
      verify([10,9,8,7,6,5,4,3]);
      check(anchors.length === 2 && main.innerText.includes('已到末尾'), 'gap-reread');
    } else if (mode === 'newgap') {
      await wait(() => cards().length === 7 || main.innerText.includes('暂未推进'), 'no-gap-resume');
      check(same(request,[null,9,14]), 'new-gap-first');
      verify([14,13,12,11,10,9,8]);
    } else if (mode === 'empty') {
      verify([10,9]);
      await wait(() => main.innerText.includes('fixture-offline'), 'history-not-resumed');
      verify([10,9]);
      check(same(request,[null,9,5]) && anchors.length === 3, 'empty-progress');
      check(!main.innerText.includes('已到末尾') && main.innerText.includes('本地索引尚未收全'), 'false-end');
    } else {
      await wait(() => request.length, 'no-pending-A'); verify([10]);
      open(B); await wait(() => same(cards(),[21,20]), 'switch-B');
      trace.push('B-visible'); gate.resolve();
      await wait(() => trace.includes('late-A'), 'no-late-result'); await sleep(500);
      verify([21,20]);
      check(anchors.length === 2 && same(request,[null]) && !main.querySelector('[role=alert]'), 'stale-ipc');
    }
  } catch (e) { failures.push(e.message); }
  return {trace, failures, fixture};
};
