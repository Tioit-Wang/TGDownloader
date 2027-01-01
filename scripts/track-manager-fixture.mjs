// Run inside the disposable browser, retaining the real desktop.ts IPC bindings.
export default function installManager(workspace) {
  workspace();
  const ipc = window.__TAURI_INTERNALS__, fallback = ipc.invoke;
  const {violations} = window.trackingProbe;
  const titles = ['C 合成频道', 'A 合成频道', 'B 合成频道', 'D 合成受限', 'E 合成群', 'F 合成未归档', 'G 对照'];
  const dialogs = titles.map((title,i) => ({title,id:String(-701-i), username:`${i===6?'extra':'demo'}_${i}`,
    kind:i===4?'supergroup':'channel', protected:i===3, archived:i!==5, favorite:false}));
  // list_groups exposes the merged result, not Telegram's page cursor.
  dialogs.splice(2,0,...Array.from({length:110},(_,i)=>({...dialogs[6],id:String(-900-i),title:`J 对照 ${i}`, username:null})));
  const index = peer => -701-Number(peer);
  const row = dialog => ({dialog,peer:dialog.id,permission:'allowed',removed:false,pinned:false,subscribed:false,
    pending:false,trackedAt:100,revision:1,grantRevision:0,rootEpoch:4,unread:0,latest:0,visited:0,resources:0});
  const groups = titles.slice(0,location.search==='?A1'?1:3).map((_,i)=>({
    ...row(dialogs.find(d=>index(d.id)===i)), unread:[2,0,3][i], resources:[60,80,40][i],
    latest:[120,90,130][i], visited:[130,140,150][i],
  }));
  const repick=location.search==='?A7';
  const grantCase=location.search.startsWith('?A5') || repick;
  if(grantCase) Object.assign(groups[2],{revision:7,grantRevision:11});
  const grant={count:0,queue:0};
  const snapshot = () => structuredClone({generation:1,groups:[...groups].sort((a,b)=>a.removed-b.removed || b.pinned-a.pinned)});
  const trace = [], calls = [], additions = [], actions = [];
  // Only narrowly scoped discovery scheduler calls and empty-feed statistics are served.
  const discovery = {reads:0, ticks:0, activeToken:undefined, hints:[], tokens:new Set(), stopped:new Set()};
  const searches = [], emptyFeeds = new Set(), committedChoices = new Map();
  const listeners = new Map(), callbacks = new Set(); let eventId = 0;
  const cadence = {focus:[], heads:0};
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {unregisterListener(){}};
  window.manager = {trace, calls, additions, actions, titles, grant, discovery, searches, publish(){
    groups[1].unread=1; groups[1].resources++; groups[1].latest=160; trace.push('fixture:new1');
  }};
  if(repick) window.manager.picker={picks:0,lists:[],snapshot};
  const reject = label => {violations.push(label); throw Error(label)};
  ipc.invoke = async (cmd,args={}) => {
    calls.push(cmd);
    if(cmd.startsWith('enqueue_') || ['run_queue','download_preview'].includes(cmd) ||
      (cmd==='queue_action' && args.action!=='list')) grant.queue++;
    if(repick) {
      const {picker}=window.manager, root='T1-sandbox';
      if(cmd==='pick_root' && args.restore===false) {
        if(++picker.picks===1){trace.push('pick:cancel');return null}
        if(picker.picks!==2) reject('extra-picker');
        groups.forEach(g=>g.rootEpoch++);
        trace.push(`pick:same:${groups.map(g=>g.rootEpoch)}`);
        return {path:root,free:100e9};
      }
      if(cmd==='preview_usage' || cmd==='catalog_preferences' || cmd==='catalog_feed') {
        if(args.root!==root || args.account!=='T1-fixture') reject('catalog-scope');
        if(cmd==='preview_usage') return {directory:'fixture-cache',total:0,common:0,managed:0,playback:0,index_payload:0,index_shared:0,warning:false,blocked:false,rows:[]};
        if(args.peer!==groups[2].peer) reject('catalog-peer');
        if(cmd==='catalog_preferences' && args.settings===null) return {category:'media',sort:'newest',filenameOnly:false,alwaysMedia:false};
        if(cmd==='catalog_feed') {emptyFeeds.add(`${root}:${args.peer}`);return {root,rows:[],count:0,bytes:0,anchor:null,next:null,gaps:[],newest:null};}
        reject('catalog-write');
      }
      if(cmd==='preview_links' && args.group===groups[2].peer && args.root===root && args.text==='' && args.before==null)
        return {root,rows:[],count:0,bytes:0,next:null};
    }
    if(cmd==='tracking_grant') {
      const r=args.request, target=groups[2], choice=r?.choice;
      if(repick) trace.push(`grant:peer${index(r?.peer)}:sent=${r?.rootEpoch}:expected=${target.rootEpoch}`);
      const keys=o=>Object.keys(o??{}).sort().join();
      if(!grantCase || keys(args)!=='proxy,request' || args.proxy!=='127.0.0.1:1' ||
        keys(r)!=='account,choice,generation,grantRevision,peer,revision,root,rootEpoch' || r.rootEpoch!==target.rootEpoch ||
        r.account!=='T1-fixture' || r.root!=='T1-sandbox' || r.generation!==1 || r.peer!==target.peer ||
        r.revision!==target.revision || r.grantRevision!==target.grantRevision) reject('grant-scope');
      const enabled=!target.subscribed;
      if(keys(choice)!=='enabled,mode,replacement' || choice.enabled!==enabled ||
        choice.mode!==(enabled?'video':'inherit') || choice.replacement!==enabled) reject('grant-choice');
      trace.push(`grant${++grant.count}:scope-ok:peer2:${r.revision}/${r.grantRevision}:${enabled}/${choice.mode}/${choice.replacement}`);
      if(!repick && grant.count===1){trace.push('reject');throw Error('fixture-denied')}
      target.subscribed=enabled; target.grantRevision++; committedChoices.set(target.peer,{...choice});
      trace.push(`commit:${enabled}/${target.grantRevision}`);
      return snapshot();
    }
    if(cmd==='plugin:event|listen') {
      const keys=o=>Object.keys(o??{}).sort().join();
      if(keys(args)!=='event,handler,target' || !['cadence-committed','cadence-cover'].includes(args.event) ||
        keys(args.target??{})!=='kind' || args.target.kind!=='Any' ||
        !Number.isSafeInteger(args.handler) || args.handler<=0 || callbacks.has(args.handler))
        reject('event-listen-scope');
      callbacks.add(args.handler);
      const id=++eventId; listeners.set(id,{event:args.event,handler:args.handler});
      trace.push(`event:listen:${args.event}`); return id;
    }
    if(cmd==='plugin:event|unlisten') {
      const keys=o=>Object.keys(o??{}).sort().join();
      const active=listeners.get(args.eventId);
      if(keys(args)!=='event,eventId' || !active || active.event!==args.event) reject('event-unlisten-scope');
      callbacks.delete(active.handler); listeners.delete(args.eventId);
      trace.push(`event:unlisten:${args.event}`); return null;
    }
    if(cmd==='sync_center') {
      if(Object.keys(args).sort().join()!=='account,action,generation,peer,root' || args.action!=='snapshot' ||
        args.peer!==null || args.account!=='T1-fixture' || args.root!=='T1-sandbox' || args.generation!==1) reject('sync-center-scope');
      trace.push('sync-center:read');
      return {account:'T1-fixture',generation:1,sequence:trace.length,groups:[],paused:false,downloadBps:0,playbackBps:null,backgroundBps:0};
    }
    if(cmd==='cadence_focus') {
      const keys=o=>Object.keys(o??{}).sort().join();
      if(keys(args)!=='account,generation,manual,peer,visit' || args.account!=='T1-fixture' ||
        args.generation!==1 || args.manual!==false || args.visit!==null ||
        !(args.peer===null || (repick && args.peer===groups[2].peer))) reject('cadence-focus-scope');
      cadence.focus.push(args.peer); trace.push(`cadence_focus:${args.peer??'none'}`); return undefined;
    }
    if(cmd==='cadence_head') {
      const keys=o=>Object.keys(o??{}).sort().join();
      if(!repick || keys(args)!=='force,peer,proxy,visit' || args.peer!==groups[2].peer ||
        args.proxy!=='127.0.0.1:1' || args.visit!==null || args.force!==false ||
        !actions.includes('visit:2')) reject('cadence-head-scope');
      cadence.heads++; trace.push(`cadence_head:${cadence.heads}`);
      return {root:'T1-sandbox',rows:[],count:0,bytes:0,next:null,newest:null};
    }
    if(cmd==='discovery_state') {
      const keys=o=>Object.keys(o??{}).sort().join();
      const target=groups[2], committed=committedChoices.get(target.peer);
      if(keys(args)!=='account' || args.account!=='T1-fixture') reject('discovery-state-scope');
      if(!grantCase || !target.subscribed || target.grantRevision<=0 || committed?.enabled!==true)
        reject('discovery-state-timing');
      if(discovery.reads!==0) reject('discovery-state-count');
      discovery.reads++;
      trace.push(`discovery_state:${target.peer}:${target.grantRevision}`);
      return {generation:1,globalRevision:0,
        global:{mode:'media',quality:'original',minBytes:null,maxBytes:null,minSeconds:null,maxSeconds:null,
          minHeight:null,include:[],exclude:[],directory:''},
        groups:[{peer:target.peer,grantRevision:target.grantRevision,revision:1,baseline:100,watermark:100,
          cursor:null,paused:false,indexPaused:false,
          rules:committed.mode==='inherit'?null:{mode:committed.mode,quality:'original',minBytes:null,maxBytes:null,
            minSeconds:null,maxSeconds:null,minHeight:null,include:[],exclude:[],directory:''},
          replacement:committed.replacement,candidates:0}]};
    }
    if(cmd==='discovery_hints') {
      const keys=o=>Object.keys(o??{}).sort().join();
      if(keys(args)!=='account,generation,proxy,stop,token' || args.account!=='T1-fixture' ||
        args.generation!==1 || args.proxy!=='127.0.0.1:1' || typeof args.stop!=='boolean' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(args.token) || !grantCase)
        reject('discovery-hints-scope');
      if(args.stop) {
        if(!discovery.tokens.has(args.token) || discovery.activeToken!==args.token || discovery.stopped.has(args.token))
          reject('discovery-hints-stop');
        discovery.stopped.add(args.token);
        discovery.activeToken=undefined;
      } else {
        if(discovery.stopped.has(args.token)) reject('discovery-hints-after-stop');
        if(discovery.reads!==1) reject('discovery-hints-timing');
        if(discovery.activeToken==null) discovery.activeToken=args.token;
        else if(discovery.activeToken!==args.token) reject('discovery-hints-token');
        discovery.tokens.add(args.token);
      }
      discovery.hints.push({token:args.token,stop:args.stop});
      trace.push(`discovery_hints:${args.stop?'stop':'poll'}:${discovery.hints.length}`);
      return [];
    }
    if(cmd==='catalog_search') {
      const keys=o=>Object.keys(o??{}).sort().join();
      const query=args.query, target=groups[2], root='T1-sandbox';
      if(!repick || keys(args)!=='account,query,root' || args.account!=='T1-fixture' || args.root!==root ||
        keys(query)!=='category,includeRemoved,limit,peer' || query.peer!==target.peer ||
        query.includeRemoved!==false || query.category!=='all' || query.limit!==1 ||
        !emptyFeeds.has(`${root}:${query.peer}`)) reject('catalog-search-scope');
      searches.push(structuredClone(args));
      trace.push(`catalog_search:${searches.length}:${query.peer}`);
      return {rows:[],after:null,matched:0,
        counts:{all:0,media:0,files:0,video:0,image:0,gif:0,audio:0,archive:0,document:0,other:0},
        complete:false,total:null};
    }
    if(cmd==='discovery_tick') {
      const keys=o=>Object.keys(o??{}).sort().join();
      const target=groups[2];
      if(!grantCase || keys(args)!=='account,peer,proxy' || args.account!=='T1-fixture' ||
        args.peer!==target.peer || args.proxy!=='127.0.0.1:1') reject('discovery-tick-scope');
      if(discovery.reads!==1 || !target.subscribed || target.grantRevision<=0 || discovery.ticks!==0)
        reject('discovery-tick-timing');
      discovery.ticks++;
      trace.push(`discovery_tick:${args.peer}`);
      return false;
    }
    if (cmd==='list_groups') return {groups:structuredClone(dialogs),me:{title:'fixture',username:null,avatar:null}};
    if (cmd==='idle_dispatch' && (!args.action || args.action==='status')) return [];
    if (!cmd.startsWith('tracking_')) return fallback(cmd,args);
    if(args.account!=='T1-fixture'||(cmd!=='tracking_list' && args.generation!==1)) reject('scope');
    if(cmd==='tracking_list') {
      if(grant.failRefresh) {grant.failRefresh=false; throw Error('fixture-current')}
      const data=snapshot();
      if(repick) {
        const epochs=data.groups.map(g=>g.rootEpoch).join();
        window.manager.picker.lists.push(epochs); trace.push('tracking_list:'+epochs);
      }
      if(grant.hold) {
        grant.hold=false;
        await new Promise((resolve,reject)=>{grant.release=late=>late?reject(Error('fixture-old')):resolve()});
      }
      return data;
    }
    if(cmd==='tracking_prepare') return false;
    if(cmd==='tracking_add') {
      const ids=args.peers.map(index);
      trace.push(`add:${ids}`); additions.push(ids);
      return args.peers.map(peer=>{
        const dialog=dialogs.find(d=>d.id===peer);
        if(!dialog || typeof dialog.protected!=='boolean' || groups.some(g=>g.peer===peer)) reject('invalid-add');
        groups.push(row(dialog)); return {peer,status:'added'};
      });
    }
    if(cmd!=='tracking_manage') reject('unexpected-tracking-command');
    const {kind,enabled}=args.action;
    const target=groups.find(g=>g.peer===args.peer);
    const action=kind==='readAll'?kind:`${kind}:${index(args.peer)}`;
    actions.push(action); trace.push(action);
    if(kind==='readAll') {
      if(args.peer!=null||args.revision!=null) reject('readAll-scope');
      groups.forEach(g=>g.unread=0);
    } else {
      if(!target || target.revision!==args.revision || target.removed!==(kind==='restore')) reject('relation');
      if(repick && kind==='visit' && target===groups[2]) return snapshot();
      if(kind==='read') target.unread=0;
      else if(kind==='pin' && enabled===!target.pinned) target.pinned=enabled;
      else if(kind==='remove'||kind==='restore') {target.removed=!target.removed; target.revision++;}
      else reject('invalid-action');
    }
    return snapshot();
  };
}

export async function exerciseManager(phase) {
  const {violations}=window.trackingProbe;
  const {trace,calls,titles,additions,actions,publish,discovery,searches}=window.manager;
  const q=(s,root=document)=>root.querySelector(s), all=(s,root=document)=>[...root.querySelectorAll(s)];
  const aria=name=>q(`[aria-label="${name}"]`);
  const button=(text,root)=>all('button',root).find(b=>b.innerText.trim()===text);
  const delay=ms=>new Promise(r=>setTimeout(r,ms));
  const assert=(ok,label)=>{if(!ok) throw Error(label)};
  const wait=async (fn,label)=>{
    const until=performance.now()+5000;
    while(!fn()){assert(performance.now()<until,label);await delay(35)}
  };
  const click=async (el,label)=>{
    assert(el && !el.disabled && el.checkVisibility(),label);
    el.scrollIntoView({block:'nearest'}); el.click(); await delay(40);
  };
  const set=async (el,value)=>{
    assert(el,'filter-control');
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,value);
    el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));await delay(40);
  };
  const id=el=>titles.findIndex(t=>el.innerText.includes(t));
  const entries=()=>all('.group-entry .group-open').filter(el=>!el.closest('.removed-tracking') && el.checkVisibility());
  const order=()=>entries().map(id).join('');
  const checkOrder=async expected=>{
    await wait(()=>order()===expected,`order:${expected}`); trace.push(`list:${order()}`);
  };
  const options=()=>all('.track-option');
  const option=i=>options().find(o=>id(o)===i);
  const selected=()=>options().filter(o=>q('input',o).checked).map(id).join('');
  const open=async()=>{await click(aria('添加群组'),'plus');await wait(()=>q('.track-dialog:modal')&&options().length,'dialog')};
  const close=()=>click(aria('关闭添加群组'),'close');
  const menu=async (pinned,subscribed=false)=>{
    const el=entries().find(e=>id(e)===2);
    const {x,y}=el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:x+50,clientY:y+18}));
    await wait(()=>q('[role=menu]'),'menu');
    const items=all('[role=menu] [role=menuitem]');
    const expected=[pinned?'取消置顶':'置顶',subscribed?'关闭订阅下载':'开启订阅下载','在 Telegram 中打开','取消跟踪'];
    const labels=items.map(e=>e.innerText.trim());
    assert(items.every(e=>e.checkVisibility()) && labels.join('|')===expected.join('|') &&
      all('[role=menu] :is(button,a,[role=menuitem])').length===4,'menu-four');
    trace.push(labels.join('/'));return items;
  };
  try {
    await wait(()=>calls.includes('list_groups') && aria('添加群组'),'workspace');
    await checkOrder(phase==='A1'?'0':phase==='restore'?'201':'012');
    if(phase==='A1') {
      await open();
      assert(!option(0) && options().length===116,'untracked');
      await set(aria('候选搜索'),'合成群');
      assert(options().length===1 && option(4),'name');
      await click(q('input',option(4)),'select-outside');trace.push(`before:${selected()}`);
      await set(aria('候选搜索'),'@DEMO_');
      assert(options().map(id).join('')==='12345','username');
      await set(aria('候选类型'),'channel');
      assert(options().map(id).join('')==='1235','channel');
      await set(aria('归档状态'),'yes');
      assert(options().map(id).join('')==='123' && !q('input',option(3)).disabled && button('添加',option(3)),'archive');
      assert(q('.track-dialog:modal footer button').disabled,'hidden-selection');
      for(const i of [1,2,3]) await click(q('input',option(i)),'multi');
      assert(selected()==='123','multi-set'); trace.push(`multi:${selected()}`);
      await click(q('.track-select input'),'clear');assert(!selected(),'clear-all');
      await click(q('.track-select input'),'all');assert(selected()==='123','all-set');trace.push(`all:${selected()}`);
      await click(q('.track-dialog:modal footer button'),'submit');
      await wait(()=>q('.track-dialog [role=status]').innerText.includes('新增 3') && options().length===0,'batch-result');
      await close();await checkOrder('0123');await open();
      await click(button('添加',option(4)),'quick');
      await wait(()=>q('.track-dialog [role=status]').innerText.includes('新增 1')&&!option(4),'quick-result');
      await close();await checkOrder('01234');
      assert(JSON.stringify(additions)==='[[1,2,3],[4]]','add-payload');
    } else if(phase==='A2') {
      const sort=aria('跟踪排序');
      assert(sort?.selectedOptions[0].text.includes('手动'),'manual');
      for(const [label,expected] of [['最近更新','201'],['最近访问','210'],['名称','120'],['资源数','102'],['手动','012']]) {
        const opt=[...sort.options].find(o=>o.text.includes(label));assert(opt,'sort-'+label);
        await set(sort,opt.value);await checkOrder(expected);
      }
      const badges=async expected=>{
        const values=()=>entries().map(e=>{
          const b=q('.track-read',e.parentElement);
          return b.checkVisibility() && b.disabled && b.innerText==='✓'?'-':b.innerText;
        }).join('');
        await wait(()=>values()===expected,'badges:'+expected);trace.push(`badges:${values()}`);
      };
      await badges('2-3');await click(aria('标为已读 '+titles[0]),'read');await badges('--3');
      await click(button('全部已读'),'readAll');await badges('---');
      publish();await click((await menu(false))[0],'pin-snapshot');await checkOrder('201');await badges('--1');
      assert(actions.join()==='read:0,readAll,pin:2','read-events');
    } else if(phase==='A3') {
      await click((await menu(false))[0],'pin');await checkOrder('201');await menu(true);
    } else if(phase==='A7') {
      const {picker,grant}=window.manager;
      const nav=async(label,name)=>{
        const el=q(`nav [aria-label="${label}"]`);await click(el,label);
        await wait(()=>q(`main[data-view="${name}"]`)?.checkVisibility()&&el.ariaCurrent==='page',name);
        trace.push('view:'+name);
      };
      const active=()=>q('.path-chip')?.title==='T1-sandbox' && q('.work-header h1')?.innerText===titles[2] &&
        entries().filter(e=>e.parentElement.dataset.active==='true').map(id).join()==='2';
      // Let the first group-head commit refresh tracking before measuring the picker.
      const initialLists=picker.lists.length;
      await click(entries().find(e=>id(e)===2),'select-peer2');
      await wait(()=>active()&&calls.includes('catalog_feed')&&actions.join()==='visit:2','peer2');
      await wait(()=>calls.includes('cadence_head')&&picker.lists.length>initialLists,'initial-head-refresh');
      await nav('设置','settings');await click(button('媒体目录'),'directory-tab');
      const pick=()=>button('更换媒体目录');
      await wait(()=>pick()&&!pick().disabled,'picker');
      const before=JSON.stringify(picker.snapshot()), n=picker.lists.length;
      assert(picker.lists.at(-1)==='4,4,4','initial-epochs');
      await click(pick(),'cancel-picker');await wait(()=>picker.picks===1&&!pick().disabled,'cancel-done');
      await delay(150);
      assert(picker.lists.length===n && JSON.stringify(picker.snapshot())===before && !calls.includes('tracking_grant'),'cancel-snapshot');
      trace.push('cancel:unchanged:lists+0');
      await click(pick(),'confirm-picker');await wait(()=>picker.picks===2&&!pick().disabled,'confirm-done');
      // Keep probing the outgoing grant even if the refresh never arrives.
      const deadline=performance.now()+2000;
      while(picker.lists.length===n && performance.now()<deadline) await delay(35);
      trace.push(`repick:lists+${picker.lists.length-n}`);
      if(!picker.lists.slice(n).includes('5,5,5')) violations.push('missing-repick-tracking-list');
      await nav('工作台','groups');
      await wait(active,'selection-lost');trace.push('active:peer2');
      await click((await menu(false))[1],'grant-menu');
      const modal=()=>q('.grant-dialog:modal');await wait(modal,'grant-modal');
      assert(all('dd',modal()).map(el=>el.innerText).join('|')===titles[2]+'|T1-sandbox','grant-display');
      await set(q('select',modal()),'video');await click(q('input[type=checkbox]',modal()),'replacement');
      assert(!calls.includes('tracking_grant'),'early-grant');
      await click(button('开启订阅下载',modal()),'confirm-enable');
      await wait(()=>calls.includes('tracking_grant'),'grant-request');
      trace.push(`queueWrites:${grant.queue}`);
      assert(!grant.queue && actions.join()==='visit:2' && !additions.length,'repick-side-effects');
      assert(grant.count===1 && !modal() && calls.filter(c=>c==='tracking_grant').length===1,'repick-grant-not-committed');
      assert(searches.length===4,'catalog-search-count');
    } else if(phase.startsWith('A5')) {
      const {grant}=window.manager, late=phase==='A5-late';
      const modal=()=>q('.grant-dialog:modal');
      const alert=text=>all('[role=alert]').some(el=>el.checkVisibility()&&el.innerText.includes(text));
      const refresh=()=>window.dispatchEvent(new Event('catalog-committed'));
      const openGrant=async subscribed=>{
        await click((await menu(false,subscribed))[1],'grant-menu');
        await wait(modal,'grant-modal');
        assert(all('dd',modal()).map(el=>el.innerText).join('|')===titles[2]+'|T1-sandbox','grant-display');
      };
      await openGrant(false);
      await click(button('取消',modal()),'grant-cancel');
      assert(!modal()&&!grant.count,'cancel-write');trace.push('cancel:0');
      await openGrant(false);
      await set(q('select',modal()),'video');
      await click(q('input[type=checkbox]',modal()),'replacement');
      await click(button('开启订阅下载',modal()),'confirm-enable');
      await wait(()=>alert('fixture-denied'),'grant-error');
      assert(grant.count===1 && q('select',modal()).value==='video' && q('input',modal()).checked,'retry-state');
      grant.hold=true;refresh();await wait(()=>grant.release,'hold-list');
      await click(button('开启订阅下载',modal()),'retry');
      await wait(()=>!modal()&&grant.count===2,'grant-success');
      grant.release(late);await delay(150);
      const stale=alert('fixture-old');trace.push(`late:${late?'error':'snapshot'}:oldAlert=${stale}`);
      if(!late){
        grant.failRefresh=true;refresh();await wait(()=>alert('fixture-current'),'current-refresh-error');
        trace.push('currentAlert:true');
      }
      await openGrant(true);
      await click(button('关闭订阅下载',modal()),'confirm-disable');
      await wait(()=>!modal()&&grant.count===3,'grant-disabled');
      await checkOrder('012');await menu(false);
      trace.push(`queueWrites:${grant.queue}`);
      assert(!grant.queue&&!actions.length&&!additions.length&&!alert('fixture-current'),'grant-side-effects');
      assert(!stale,'obsolete-refresh-error');
    } else {
      for(const route of ['bottom','dialog']) {
        if(route==='dialog') await menu(true);
        await click(q('[role=menu] [role=menuitem]:last-child'),'remove');
        await wait(()=>q('dialog:modal'),'confirm');
        assert(actions.at(-1)!=='remove:2','early-remove');
        if(route==='bottom') {
          await click(button('返回',q('dialog:modal')),'cancel');await checkOrder('201');
          assert(actions.join()==='pin:2','cancel-side-effect');
          await click((await menu(true))[3],'remove-again');await wait(()=>q('dialog:modal'),'confirm-again');
        }
        await click(button('确认取消跟踪',q('dialog:modal')),'confirm-remove');await checkOrder('01');
        const details=q('details.removed-tracking');
        assert(details && (route!=='bottom'||!details.open) && details.innerText.includes('已移除跟踪群组'),'collapsed');
        if(route==='bottom') {
          const before=calls.length;
          await click(q('summary',details),'expand');await delay(200);
          trace.push(`expandIPC:${calls.length-before}`);
          assert(details.open && calls.length===before && details.innerText.includes(titles[2]),'expand');
          await click(button('重新跟踪',details),'bottom-restore');
        } else {
          await open();assert(q('input',option(2)).disabled,'restore-only');
          await click(button('重新跟踪',option(2)),'dialog-restore');
          await wait(()=>!option(2),'dialog-restored');await close();
        }
        await checkOrder('201');trace.push(route);
      }
      assert(!additions.length && actions.join()==='pin:2,remove:2,restore:2,remove:2,restore:2','restore-events');
    }
  } catch(e) {violations.push(e.name==='Error'?e.message:e.name)}
  return {trace,violations};
}
