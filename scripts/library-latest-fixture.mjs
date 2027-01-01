// Serialized into the isolated Chromium page before main.tsx. No React or desktop.ts mocks.
export default function installLibrary(installWorkspace) {
  installWorkspace();
  const native = window.__TAURI_INTERNALS__, base = native.invoke;
  const account = '310', root = 'library-fixture-a', next = 'library-fixture-b', proxy = '127.0.0.1:1';
  const [A,B,C] = ['-311','-312','-313'], titles = {[A]:'Source_A',[B]:'Source_B',[C]:'Other_C'};
  const mode = location.search.slice(1), message = 47, generation = 6;
  const groups = [A,B,C].map(peer => ({peer,dialog:{id:peer,title:titles[peer],username:null,kind:'supergroup',
    archived:false,favorite:false,protected:false},permission:'allowed',pending:false,removed:false,pinned:false,
    revision:2,unread:0,resources:peer===C?0:1,trackedAt:1,visited:0,latest:1,subscribed:false}));
  const snapshot = () => structuredClone({generation,groups});
  // Same logical message number in two groups. Receipt source is neither the old primary nor the new primary.
  const receipts = [A,B].map((peer,i) => ({id:704-i,peer,message,media_id:`document:${110+i}`,name:`old-${i}.mp4`,
    format:'mp4',bytes:4096,finished:1700000000-i,favorite:i===0,durationMs:30000}));
  function latest(receipt) {
    const {peer,id,media_id:source} = receipt;
    const current = peer===A?'document:210':'document:211', version = peer===A?'document:100':'document:101';
    const row = {peer,line:1,message_id:message,media_id:current,date:1699999999,name:`latest-${titles[peer]}.mp4`,
      kind:'video',size:8192,duration:30,width:1920,height:1080};
    const old = {...row,name:receipt.name,media_id:version,variants:[
      {media_id:version,width:1920,height:1080,size:8192,mime:'video/mp4'},
      {media_id:source,width:1280,height:720,size:receipt.bytes,mime:'video/mp4'}]};
    return {...row,sourceTitle:titles[peer],removed:false,catalog:{item:0,version:current,versions:2,category:'video',
      remote:'replaced',local:'none',sources:[],previous:[{...old,downloadBlocked:'历史版本仅可本地播放',
        catalog:{item:0,version,versions:2,remote:'replaced',local:'available',sources:[source],historical:true}}],
      history:[{version:current,created:1700000001,row,qualities:[{source:current,quality:'original',local:'none',localId:null}]},
        {version,created:1699999999,row:old,qualities:[{source:version,quality:'original',local:'none',localId:null},
          {source,quality:'720p',local:'available',localId:id}]}]}};
  }
  const gate = Promise.withResolvers(), rejection = '未找到对应的群组索引，或来源已变更', emptyFeeds = new Set();
  const p = window.libraryProbe = {mode,A,B,C,titles,root,next,receipts,rejection,release:gate.resolve,
    trace:[],violations:window.trackingProbe.violations,ipc:{},visits:[],requests:0,folders:0,scope:root,searches:[]};
  const listeners=new Map(), callbacks=new Set(); let eventId=0;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(){}};
  const {trace,violations} = p;
  const equal = (a,b) => a===b || (!!a && !!b && typeof a==='object' && typeof b==='object' &&
    Array.isArray(a)===Array.isArray(b) && Object.keys(a).length===Object.keys(b).length &&
    Object.keys(b).every(k => Object.hasOwn(a,k) && equal(a[k],b[k])));
  const coverKey = id => id.toString(16).padStart(64,'0');
  const fail = label => { violations.push(label); throw Error('unexpected synthetic IPC'); };
  native.convertFileSrc = () => fail('unexpected-video-protocol');
  native.invoke = async (cmd,raw={}) => {
    const args = JSON.parse(JSON.stringify(raw)), {peer,filter,key} = args;
    p.ipc[cmd]=(p.ipc[cmd]??0)+1;
    const require = ok => {if(!ok) fail(`${cmd}:invalid(${Object.keys(args)})`);};
    const match = expected => require(equal(args,expected));
    const scope = {account,root:p.scope};
    const rows = p.scope===root?receipts:[];
    switch(cmd) {
      case 'network_totals': match({}); return [0,0];
      case 'desktop_version': match({}); return '1.1-fixture';
      case 'login_state': match({}); return {user:account,proxy,pending:false};
      case 'pick_root':
        if(p.ipc[cmd]===1) match({restore:true});
        else {
          match({restore:false}); require(mode==='late-root' && p.held && p.scope===root);
          p.scope=next; p.selected=undefined; trace.push('pick:'+next);
        }
        return {path:p.scope,free:100e9};
      case 'list_groups':
        match({proxy}); return {groups:structuredClone(groups.map(g=>g.dialog)),me:{title:'Fixture',username:null,avatar:null}};
      case 'tracking_list': match({account}); return snapshot();
      case 'tracking_manage':
        match({account,generation,peer:p.expectedVisit,revision:2,action:{kind:'visit'},proxy});
        require(!!p.expectedVisit); p.selected=peer; p.expectedVisit=null;
        trace.push(`visit:${p.scope}:${peer}`); p.visits.push(peer); return snapshot();
      case 'idle_dispatch':
        match({account,generation,proxy,signal:args.signal}); require(['activity','stop'].includes(args.signal));
        return {idle:false,queued:0,running:0,cooling:false};
      case 'preview_usage': match(scope); return {directory:'fixture-cache',total:0,common:0,managed:0,playback:0,index_payload:0,index_shared:0,warning:false,blocked:false,rows:[]};
      case 'media_groups': match({}); return rows.map(r=>({peer:r.peer,count:1}));
      case 'media_page': {
        const common = {before:0,query:'',peer:'',from:0,to:0,format:'',min:0,max:0,favorites:false,minMs:0,maxMs:0,
          workspaceScope:JSON.stringify([account,p.scope])};
        if(filter.favorites) {
          match({filter:{...common,favorites:true}}); return {rows:structuredClone(rows.filter(r=>r.favorite)),more:false};
        }
        if(filter.coverId) {
          match({filter:{...common,coverId:filter.coverId}});
          const row=rows.find(r=>r.id===filter.coverId); require(!!row);
          return {rows:[{...row,coverKey:coverKey(row.id)}],more:false};
        }
        match({filter:{...common,category:'all',sort:'default'}});
        trace.push(`library:${p.scope}:${rows.map(r=>r.id)}`); p.libraryScope=p.scope;
        return {rows:structuredClone(rows),more:false};
      }
      case 'preview_cache': {
        match({...scope,key}); require(key.category==='cover' && key.variant==='jpeg');
        if(key.peer==='local') require(rows.some(r=>key.resource==='local-video-v1:'+coverKey(r.id)));
        else require(key.peer===p.selected && [A,B].includes(key.peer));
        return document.createElement('canvas').toDataURL('image/jpeg');
      }
      case 'catalog_anchor': {
        require(mode==='history' && peer===A && args.account===account && args.request.root===root);
        if(args.request.op==='save')return {saved:true};
        require(['restore','locate'].includes(args.request.op));
        if(args.request.op==='locate')require(equal(args.request.key,{message,item:0}));
        return {target:{message,item:0,published:1699999999},after:null,seen:message,newCount:0,exact:true,offset:0,fence:{epoch:1,generation}};
      }
      case 'catalog_preferences': case 'catalog_feed': {
        require(!!peer && peer===p.selected);
        if(cmd==='catalog_preferences') {
          match({...scope,peer,settings:null}); return {category:'media',sort:'newest',filenameOnly:false,alwaysMedia:false};
        }
        if(args.query)require(mode==='history'&&peer===A&&args.query.category==='all'&&args.query.status==='all');
        else match({...scope,peer});
        const receipt=rows.find(r=>r.peer===peer);
        const feed=receipt?[latest(receipt)]:[];
        if(!feed.length)emptyFeeds.add(`${p.scope}:${peer}`);
        trace.push(`feed:${p.scope}:${peer}:${feed.length}`);
        return {root:p.scope,count:feed.length,bytes:feed.length*8192,rows:feed,anchor:null,next:null,gaps:[],newest:receipt?message:null};
      }
      case 'plugin:event|listen': {
        require(Object.keys(args).sort().join()==='event,handler,target');
        require(['cadence-committed','cadence-cover','automatic-progress'].includes(args.event) &&
          Object.keys(args.target??{}).sort().join()==='kind' && args.target.kind==='Any' &&
          Number.isSafeInteger(args.handler) && args.handler>0 && !callbacks.has(args.handler));
        callbacks.add(args.handler);
        const id=++eventId; listeners.set(id,{event:args.event,handler:args.handler});
        trace.push(`event:listen:${args.event}`); return id;
      }
      case 'plugin:event|unlisten': {
        const active=listeners.get(args.eventId);
        require(Object.keys(args).sort().join()==='event,eventId' && !!active && active.event===args.event);
        callbacks.delete(active.handler); listeners.delete(args.eventId);
        trace.push(`event:unlisten:${args.event}`); return null;
      }
      case 'sync_center': {
        require(Object.keys(args).sort().join()==='account,action,generation,peer,root');
        require(args.account===account && args.root===p.scope && args.generation===generation && args.action==='snapshot' && args.peer===null);
        trace.push('sync-center:read');
        return {account,generation,sequence:trace.length,groups:[],paused:false,downloadBps:0,playbackBps:null,backgroundBps:0};
      }
      case 'cadence_focus': {
        require(Object.keys(args).sort().join()==='account,generation,manual,peer,visit');
        require(args.account===account && args.generation===generation && args.manual===false &&
          args.visit===null && (args.peer===null || (args.peer===p.selected && [A,B,C].includes(args.peer))));
        trace.push(`cadence_focus:${args.peer??'none'}`); return;
      }
      case 'cadence_head':
        require(Object.keys(args).sort().join()==='force,peer,proxy,visit');
        require(!!p.selected && args.peer===p.selected && args.proxy===proxy && args.visit===null && args.force===false);
        trace.push(`cadence_head:${p.scope}:${p.selected}`);
        return {root:p.scope,rows:[],count:0,bytes:0,next:null,newest:null};
      case 'catalog_search': {
        match({account,root:p.scope,query:{peer:C,includeRemoved:false,category:'all',limit:1}});
        require(!!p.selected && p.selected===C && emptyFeeds.has(`${p.scope}:${C}`));
        trace.push(`search:${p.scope}:${C}`); p.searches.push(args);
        return {rows:[],after:null,matched:0,
          counts:{all:0,media:0,files:0,video:0,image:0,gif:0,audio:0,archive:0,document:0,other:0},
          complete:false,total:null};
      }
      case 'preview_links': // Normal group-head acknowledgement only. Never permit media streaming or historical fetches.
        require(!!p.selected && args.group===p.selected && args.root===p.scope && args.proxy===proxy && args.text==='' && args.before==null);
        return {root:p.scope,rows:[],count:0,bytes:0,next:null};
      case 'catalog_latest': {
        const receipt=receipts[p.requests++];
        require(!!receipt && p.scope===root && p.requestId===receipt.id); p.requestId=null;
        match({account,root,peer:receipt.peer,id:receipt.id,message,source:receipt.media_id});
        trace.push({catalog_latest:args});
        const result=latest(receipt);
        if(mode==='reject' || (mode==='late-order' && receipt===receipts[1])) {trace.push('reject');throw rejection;}
        if(mode==='wrong-peer') result.peer=B;
        if(mode==='wrong-message') result.message_id++;
        if(mode==='wrong-item') result.catalog.item=1;
        if(mode.startsWith('late-')) {p.held=true;trace.push('hold');await gate.promise;p.held=false;trace.push('release');}
        trace.push(`return:${result.peer}#${result.message_id}/${result.catalog.item}:${result.media_id}`);
        return result;
      }
      case 'catalog_folder':
        require(mode==='history' && p.locating && p.selected===A && p.scope===root && ++p.folders===1);
        match({account,root,peer:A,file:{key:{message,item:0},version:'document:100',source:receipts[0].media_id}});
        trace.push({catalog_folder:args}); return;
      case 'queue_action': match({action:'list',ids:[]}); break;
      case 'bot_control': match({action:'status',proxy}); break;
      case 'web_control': match({action:'status',port:0}); break;
      case 'download_quota': match({settings:null}); break;
      case 'volume_settings': match({}); break;
      default: return fail('forbidden:'+cmd);
    }
    return base(cmd,args);
  };
}

export async function exerciseLibrary() {
  const p=window.libraryProbe, {mode,A,B,C,titles,root,next,receipts,trace,violations}=p;
  const q=(s,el=document)=>el.querySelector(s), all=(s,el=document)=>[...el.querySelectorAll(s)];
  const visible=el=>el?.checkVisibility() && el.getClientRects().length>0;
  const button=(text,el=document)=>all('button',el).find(b=>visible(b)&&b.innerText.trim()===text);
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const check=(ok,label)=>{if(!ok)throw Error(label);};
  const wait=async(fn,label)=>{
    const until=performance.now()+5000;
    while(!fn()) {check(performance.now()<until,'timeout:'+label); await delay(25);}
  };
  const click=async(el,label)=>{
    check(visible(el)&&!el.disabled,'click:'+label); el.scrollIntoView({block:'nearest'}); el.click(); await delay(35);
  };
  const view=name=>visible(q(`main[data-view="${name}"]`));
  const nav=async(label,name)=>{
    const el=q(`nav [aria-label="${label}"]`); await click(el,label);
    await wait(()=>view(name)&&el.ariaCurrent==='page',name); trace.push('view:'+name);
  };
  const home=()=>nav('工作台','groups');
  const group=peer=>all('.group-entry .group-open').find(b=>b.innerText.includes(titles[peer]));
  const selected=(peer,path)=>view('groups') && q('.path-chip')?.title===path && q('.work-header h1')?.innerText===titles[peer];
  const choose=async peer=>{
    p.expectedVisit=peer; await click(group(peer),titles[peer]);
    await wait(()=>selected(peer,root)&&p.selected===peer&&trace.includes(`feed:${root}:${peer}:${peer===C?0:1}`),'open-group');
  };
  const card=id=>q(`.media-card[data-id="${id}"]`);
  const openLibrary=async()=>{
    await nav('媒体库','library');
    await wait(()=>p.libraryScope===root&&receipts.every(r=>visible(card(r.id))),'library-cards');
    check(q('.media-star',card(704)).ariaPressed==='true' && q('.media-star',card(703)).ariaPressed==='false','favorite-binding');
  };
  const request=async index=>{
    const r=receipts[index], el=card(r.id); check(visible(el)&&el.innerText.includes(r.name),'old-receipt');
    // A scroll/blur after contextmenu dismisses the real menu. Wait for layout and cover loading to settle first.
    await document.fonts.ready;
    await wait(()=>receipts.every(({id})=>!q('.media-thumb.is-loading',card(id))),'cover-layout');
    // Both synthetic receipts fit the first row. Never scroll the page underneath a fixed context menu.
    await wait(()=>!el.closest('.media-library').getAnimations({subtree:true}).some(a=>
      a.playState==='running' && Number.isFinite(a.effect.getComputedTiming().endTime)),'stable-layout');
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    const {x,y}=el.getBoundingClientRect(), hit=document.elementFromPoint(x+40,y+32);
    check(el.contains(hit),'context-hit-test');
    const note=e=>trace.push(`menu-event:${e.type}:${e.target.tagName??'window'}:${e.target.className??''}`);
    for(const type of ['scroll','resize','blur']) window.addEventListener(type,note,true);
    hit.dispatchEvent(new MouseEvent('contextmenu',{button:2,bubbles:true,cancelable:true,clientX:x+40,clientY:y+32}));
    const menu=()=>q(`[role=menu][aria-label="${r.name} 的操作菜单"]`);
    try {await wait(()=>visible(menu()),'context-menu');}
    finally {for(const type of ['scroll','resize','blur']) window.removeEventListener(type,note,true);}
    const items=all('[role=menuitem]',menu()).filter(e=>e.innerText.trim()==='在群组中查看最新版本');
    check(items.length===1,'latest-menu-item'); trace.push(`contextmenu:${r.id}:latest`);
    p.requestId=r.id; if(mode==='history') p.expectedVisit=A;
    await click(items[0],'latest'); await wait(()=>p.requests===index+1 && !p.requestId,'catalog_latest');
  };
  const located=()=>q('.group-feed .candidate-slot[data-located=true]');
  const error=()=>q('.desk-error[role=alert]');
  const checkError=async expected=>{
    await wait(()=>visible(error())&&error().innerText.includes(expected),'visible-error');
    check(view('library')&&visible(card(704))&&p.selected===C&&p.scope===root&&!located(),'error-navigation');
    trace.push('library-error:'+expected);
  };
  const release=async()=>{
    check(p.held,'held-before-release'); p.release(); await wait(()=>!p.held,'release'); await delay(350);
  };
  try {
    await wait(()=>p.ipc.list_groups && visible(group(C)) && q('.path-chip')?.title===root,'workspace');
    await choose(C); await openLibrary(); await request(0);
    if(mode==='history') {
      await wait(()=>selected(A,root)&&visible(located())&&visible(q('.version-badge',located())),'located');
      const section=located();
      check(section.dataset.message==='47' && section.dataset.item==='0' && all('.group-feed .candidate').length===1 &&
        q('.cg-title',section).innerText==='latest-Source_A.mp4' && !q('.cg-tag.local',section) &&
        q('.version-badge',section).innerText==='已替换 · 版本 2','new-card');
      trace.push('located:A#47:v2:1-card:not-downloaded');
      await click(q('.version-badge',section),'version-badge');
      const dialog=q('.version-dialog:modal'), editions=all('.version-list button',dialog);
      check(visible(dialog)&&editions.length===2 && editions[0].ariaPressed==='true' &&
        editions[0].innerText.includes('版本 2 · 最新') && editions[0].innerText.includes('无可用本地文件') &&
        editions[1].innerText.includes('已下载')&&!button('定位文件',dialog),'history-latest');
      await click(editions[1],'old-edition');
      const pick=q('select',dialog);
      check(pick.options.length===2 && pick.value===receipts[0].media_id && dialog.innerText.includes(receipts[0].name),'default-old-source');
      const select=async value=>{pick.value=value;pick.dispatchEvent(new Event('change',{bubbles:true}));await delay(40);};
      await select('document:100');
      check(!q('footer button',dialog)&&q('[role=status]',dialog)?.innerText.includes('旧版远端已替换'),'unavailable-old');
      trace.push('v1:original:unavailable:no-play-or-locate');
      await select(receipts[0].media_id);
      check(pick.selectedOptions[0].text.includes('720p') && !!button('本地播放',dialog) && !button('播放',dialog),'old-local-only');
      p.locating=true; await click(button('定位文件',dialog),'locate-file');
      await wait(()=>p.folders===1&&!dialog.open,'catalog_folder'); await delay(350);
      check(selected(A,root)&&!error()&&visible(located())&&!q('video'),'after-locate');
      await openLibrary(); trace.push('old-receipt:still-favorite');
    } else if(mode==='late-group') {
      await home(); await choose(B); await release();
      check(selected(B,root)&&!error()&&!located(),'late-group'); trace.push('kept:B:original-root');
    } else if(mode==='late-root') {
      await nav('设置','settings'); await click(button('媒体目录'),'directory-tab');
      await wait(()=>button('更换媒体目录')&&!button('更换媒体目录').disabled,'directory-picker');
      await click(button('更换媒体目录'),'change-root');
      await wait(()=>p.scope===next && q('.path-chip').title===next,'new-root');
      await nav('媒体库','library'); await wait(()=>p.libraryScope===next&&!card(704),'empty-library');
      await release(); check(view('library')&&!error()&&!card(704)&&!located(),'late-root');
      await home(); check(q('.path-chip').title===next&&q('.work-header h1').innerText==='工作台'&&!located(),'new-root-home');
      trace.push('kept:next-root:no-group');
    } else {
      if(mode==='late-order') {check(p.held,'first-pending');await request(1);}
      const expected=mode.startsWith('wrong-')?'媒体来源已改变':p.rejection;
      await checkError(expected);
      if(mode==='late-order') {await release();await checkError(expected);}
      await home(); check(selected(C,root)&&!located(),'unchanged-group'); trace.push('kept:C:original-root');
    }
    const visits=mode==='history'?[C,A]:mode==='late-group'?[C,B]:[C];
    check(p.visits.join()===visits.join()&&p.requests===(mode==='late-order'?2:1)&&p.folders===Number(mode==='history'),'IPC-counts');
    check(p.ipc.catalog_search===2&&p.searches.length===2,'catalog-search-count');
    check(!p.ipc.preview_video&&!p.ipc.catalog_local&&!p.ipc.media_action,'no-playback');
    trace.push('no-playback:0');
  } catch(e) { violations.push(e.name==='Error'?e.message:e.name); }
  return {trace,violations,ipc:p.ipc};
}
