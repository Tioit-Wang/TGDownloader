// Inject into the normal index.html before main.tsx. Only replace native IPC.
export default function installSearchWorkspace(installWorkspace) {
  installWorkspace();
  const native = window.__TAURI_INTERNALS__, base = native.invoke;
  const mode = location.search.slice(1), account = '210', root = 'workspace-sandbox', proxy = '127.0.0.1:1';
  const [A,B,C] = ['-211','-212','-213'], generation = 7;
  const probe = window.searchProbe = {
    mode, A, B, C, trace: [], violations: window.trackingProbe.violations,
    phase:'boot', heads:0, prepares:0, searches:[], reads:{}, writes:[], visits:[], ipc:{},
  };
  // W2–W5 verify a fresh check on each return outside the coalescing
  // window. W6 uses the original immediate A/B/A timing and a new relation.
  const wall=Date.now;
  let elapsed=0;
  Date.now=()=>wall()+elapsed;
  probe.advance=()=>{elapsed+=31000;trace.push('next-check:+31s')};
  const {trace, violations} = probe;
  const gate = Promise.withResolvers();
  probe.release = gate.resolve;
  const titles = {[A]:'Fixture_A', [B]:'Fixture_B', [C]:'Fixture_C'};
  const defaults = peer => ({category:peer?'media':'all', sort:'newest', filenameOnly:false, alwaysMedia:false});
  const prefs = new Map();
  function video(peer,id,extra={}) {
    const media_id = `document:${-Number(peer)*1000+id}`;
    return {peer, message_id:id, line:1, name:`clip-${id}.mp4`, kind:'video', date:1700000000+id,
      media_id, size:8192+id, width:1920, height:1080, duration:30, ...extra,
      catalog:{item:0, version:media_id, remote:'normal', local:'none', sources:[], versions:1, category:'video'}};
  }
  // A document with video/mp4 is decorated as video by links/versions.rs.
  const mp4 = video(A,84,{name:mode==='W1'?undefined:'sample.mp4',caption:mode==='W1'?'blue morning lake':''});
  mp4.variants = [mp4,video(A,85,{size:4096,width:1280,height:720})].map(({media_id,size,width,height})=>
    ({media_id,size,width,height,mime:'video/mp4'}));
  const zip = video(A,83,{kind:'file',name:'bundle.zip',downloadBlocked:'仅浏览：暂不支持下载此格式'});
  delete zip.width; delete zip.height; delete zip.duration;
  zip.catalog.category = mode==='W5'?'other':'archive';
  const long = mode==='W3'||mode==='W4';
  const index = {
    [A]:long ? Array.from({length:72},(_,i)=>video(A,400-i)) : [mp4,zip],
    [B]:[video(B,84,{name:'blue-only.mp4'}),video(B,42,{name:'blue-lake.mp4',caption:'lake and blue'})],
    [C]:[video(C,25,{name:'lake-blue.mp4'})],
  };
  // Realistic window: newer and older history, another reference to the
  // same video, and a saved filter which excludes the target.
  const context=Array.from({length:360},(_,i)=>video(B,360-i));
  const target={...index[B][1]};
  context[180]=target;
  context[318]=video(B,180);
  context[179]={...context[179],media_id:target.media_id,catalog:{...target.catalog}};
  for(let i=0;i<context.length;i++)context[i].date=1700000360-i;
  const cursor=i=>i?{id:i,rank:context[i-1].date,epoch:1,generation}:null;
  const groups = [A,B,C].map(peer=>({peer,dialog:{id:peer,title:titles[peer],username:null,kind:'supergroup',
    archived:false,favorite:false,protected:false}, removed:peer===C,pinned:false,revision:3,permission:'allowed',
    pending:false,subscribed:false,unread:0,resources:index[peer].length,trackedAt:1,visited:0,latest:1}));
  const snapshot = () => structuredClone({generation,groups});
  const equal = (a,b) => JSON.stringify(a)===JSON.stringify(b);
  const keys = (obj,fields) => equal(Object.keys(obj).sort(),fields.split(' ').sort());
  const validPrefs = s => keys(s,'category sort filenameOnly alwaysMedia') && s.alwaysMedia===false &&
    ['all','media','video','files','archive'].includes(s.category) && ['newest','oldest'].includes(s.sort) && typeof s.filenameOnly==='boolean';
  const fail = label => { violations.push(label); throw Error('blocked fixture IPC'); };
  let selected, cacheScope;
  native.invoke = async (cmd,raw={}) => {
    if(cmd==='network_totals') return [0,0];
    // Match the wire serialization (undefined fields do not reach Rust).
    const args = JSON.parse(JSON.stringify(raw));
    const {phase} = probe, search = phase==='search';
    const count = probe.ipc[phase] ??= {};
    count[cmd] = (count[cmd]??0)+1;
    const {peer, action, settings, query:q} = args;
    const scoped = args.account===account && args.root===root;
    const relation = groups.find(g=>g.peer===peer);
    const opening = cmd==='tracking_manage' && action?.kind==='visit' && peer===probe.opening;
    const invalid = () => fail(`${phase}:${cmd}:invalid(${Object.keys(args)})`);
    if(cmd==='plugin:event|listen')return 1;
    if(cmd==='plugin:event|unlisten')return;
    if(cmd==='sync_center'){
      if(!scoped||args.generation!==generation||action!=='snapshot'||peer!==null)return invalid();
      return {account,generation,sequence:1,paused:false,groups:[],downloadBps:0,playbackBps:0,backgroundBps:0};
    }
    if(cmd==='cadence_focus'){
      if(args.account!==account||args.generation!==generation||args.visit!==null||(peer!==null&&!relation))return invalid();
      return;
    }
    if(cmd==='report_playback'&&probe.intent)return;
    if(cmd==='preview_video'&&search&&probe.intent&&peer===B&&args.message===42&&args.media===target.media_id&&args.proxy===proxy){
      probe.played=(probe.played??0)+1;throw Error('合成网络离线');
    }
    if (search && !['catalog_preferences','catalog_search','preview_cache','media_covers'].includes(cmd) &&
      !(cmd==='idle_dispatch' && args.signal==='stop') && !opening) fail(`search:forbidden:${cmd}`);
    switch (cmd) {
      case 'desktop_version': case 'login_state':
        if (phase!=='boot'||!equal(args,{})) return invalid();
        return cmd==='desktop_version'?'1.1-fixture':{user:account,proxy,pending:false};
      case 'pick_root':
        if (phase!=='boot'||!equal(args,{restore:true})) return invalid();
        return {path:root,free:100e9};
      case 'list_groups':
        if (phase!=='boot'||!equal(args,{proxy})) return invalid();
        return {groups:structuredClone(groups.map(g=>g.dialog)),me:{title:'Fixture',username:null,avatar:null}};
      case 'tracking_list':
        if (!equal(args,{account})) return invalid();
        return snapshot();
      case 'tracking_manage': {
        const kind = action?.kind;
        if (!keys(args,'account generation peer revision action proxy') || args.account!==account || args.proxy!==proxy ||
          args.generation!==generation || !relation || args.revision!==relation.revision || !equal(action,{kind}) ||
          relation.removed!==(kind==='restore')) return invalid();
        trace.push(`${kind}:${peer}:r${args.revision}`);
        if (opening && [A,B].includes(peer)) {
          selected=peer; probe.opening=null; probe.visits.push(peer); relation.visited++;
          if (search) probe.phase='located';
        } else if (['W4','W6'].includes(mode) && peer===A && kind===probe.mutation && ['remove','restore'].includes(kind)) {
          probe.mutation=null; relation.removed=kind==='remove'; relation.pending=!relation.removed; relation.revision++;
          if (relation.removed) selected=undefined;
        } else return invalid();
        return snapshot();
      }
      case 'tracking_prepare':
        if (!keys(args,'account generation proxy') || args.account!==account || args.proxy!==proxy ||
          args.generation!==generation || !['W4','W6'].includes(mode) || !groups[0].pending) return invalid();
        groups[0].pending=false; probe.prepares++; return true;
      case 'idle_dispatch':
        if (!keys(args,'account generation proxy signal') || args.account!==account || args.proxy!==proxy ||
          args.generation!==generation || !['activity','stop'].includes(args.signal)) return invalid();
        return {idle:false,queued:0,running:0,cooling:false};
      case 'catalog_preferences': {
        if (!scoped || !keys(args,'account root peer settings') || (peer!==selected && !(search && peer===null))) return invalid();
        if (settings!==null) {
          if (!validPrefs(settings) || !equal(settings,probe.saving) || peer!==probe.savePeer) return invalid();
          probe.saving=null; prefs.set(peer,settings); probe.writes.push([peer,settings]);
        } else probe.reads[peer]=(probe.reads[peer]??0)+1;
        if(phase==='located'&&peer===B)return {...defaults(peer),category:'files',status:'downloaded',sort:'oldest'};
        return structuredClone(prefs.get(peer)??defaults(peer));
      }
      case 'catalog_anchor': {
        const r=args.request;
        if(phase!=='located'||peer!==B||args.account!==account||r.root!==root)return invalid();
        if(r.op==='save')return {saved:true};
        if(!['locate','restore'].includes(r.op)||r.query.category!=='all'||r.query.sort!=='newest'||r.query.status!=='all')return invalid();
        const at=r.op==='locate'?context.findIndex(row=>row.message_id===r.key.message&&row.catalog.item===r.key.item):0;
        if(at<0)return invalid();
        const row=context[at];
        return {fence:{epoch:1,generation},target:{message:row.message_id,item:row.catalog.item,published:row.date},after:cursor(Math.max(0,at-60)),exact:true,offset:0,newCount:0,seen:360};
      }
      case 'catalog_feed': {
        if(q&&phase==='located'&&peer===B&&scoped){
          if(q.category!=='all'||q.status!=='all'||q.sort!=='newest')return invalid();
          const i=q.after?.id??0,rows=context.slice(i,i+120);
          if(!equal(q.after??null,cursor(i)))return invalid();
          trace.push(`page:${i}`);
          return structuredClone({rows,root,count:rows.length,bytes:0,after:i+120<context.length?cursor(i+120):null,newest:360,next:null,gaps:[],anchor:null});
        }
        if (!scoped || !keys(args,'account root peer') || !relation || relation.removed || peer!==selected) return invalid();
        const rows = index[peer].map((row,i)=>({...row,line:i+1}));
        return structuredClone({rows,root,count:rows.length,bytes:rows.reduce((sum,r)=>sum+r.size,0),newest:rows[0].message_id,
          next:mode==='W3'&&peer===A?329:null,gaps:[],anchor:null});
      }
      case 'cadence_head': {
        if(!keys(args,'peer proxy visit force')||!selected||selected!==peer||args.visit!==null||args.force!==false||args.proxy!==proxy||probe.heads>=probe.visits.length)return invalid();
        probe.heads++;
        return {root,count:0,rows:[],bytes:0,next:mode==='W3'?329:null};
      }
      case 'preview_links': {
        if (args.before!=null) return fail(`history:${phase}:${args.before}`);
        if (!keys(args,'root group proxy text formats minBytes maxBytes layout') || !selected || selected!==args.group ||
          args.root!==root || args.proxy!==proxy || args.text!=='' || args.layout!=='{group}/{file}' || args.minBytes!==0 ||
          args.maxBytes!==8589934592 || !equal(args.formats,['jpg','png','webp','mp4','webm','mkv']) || probe.heads>=probe.visits.length) return invalid();
        probe.heads++;
        return {root,count:0,rows:[],bytes:0,next:mode==='W3'?329:null};
      }
      case 'preview_cache': {
        const k=args.key;
        if (!scoped || !keys(args,'account root key') || !k || !keys(k,'peer resource category variant') ||
          k.category!=='cover'||k.variant!=='jpeg'||(!search&&k.peer!==selected)) return invalid();
        let fields;
        try { fields=JSON.parse(k.resource); } catch { return invalid(); }
        if(Array.isArray(fields)&&fields.length===2&&fields[1]==='document-small-v1'){
          try { fields=JSON.parse(fields[0]); } catch { return invalid(); }
        }
        if (!Array.isArray(fields)||!/^[a-f0-9]{16}$/.test(fields[0])) return invalid();
        cacheScope??=fields[0];
        const row=(phase==='located'?context:index[k.peer])?.find(r=>r.message_id===fields[2]);
        if (!row || !equal(fields,[cacheScope,k.peer,row.message_id,0,row.catalog.version,row.media_id,row.size,null,row.kind])) return invalid();
        return null;
      }
      case 'media_covers':
        if (!keys(args,'proxy peer choices small token stream') || args.small!==true || !/^[a-f0-9-]{36}$/.test(args.token) ||
          !/^__CHANNEL__:\d+$/.test(args.stream) || args.proxy!==proxy || (!search&&peer!==selected) || !relation || relation.removed ||
          !Array.isArray(args.choices) || !args.choices.length || args.choices.length>32 || !args.choices.every(choice=>
            (phase==='located'?context:index[peer]).some(({kind,message_id,media_id,size})=>kind==='video' && equal(choice,{message_id,media_id,size})))) return invalid();
        return args.choices.map(()=>search?{frame:true}:null);
      case 'catalog_search': {
        if (!scoped || !search || !keys(args,'account root query') || !q || !probe.expected) return invalid();
        const {peer:scope,text,includeRemoved,...filter}=q;
        if (!validPrefs(filter) || text!=='blue lake' || (scope!==undefined && scope!==A) ||
          typeof includeRemoved!=='boolean' || !equal({...q},probe.expected)) return invalid();
        probe.expected=null;
        const rows=groups.filter(g=>(!scope||scope===g.peer) && (!g.removed||includeRemoved)).flatMap(g=>
          index[g.peer].filter(row=>text.split(' ').every(word=>(filter.filenameOnly?row.name??'':
            [row.name,row.caption,row.title].join(' ')).includes(word))).map(row=>({...row,name:row.name??'未命名资源',
            sourceTitle:g.dialog.title,removed:g.removed,previewAllowed:!g.removed,downloadBlocked:'请定位到原群核验后下载'}))).sort((a,b)=>filter.sort==='oldest'?a.date-b.date:b.date-a.date);
        const n=rows.length, number=probe.searches.push(q);
        trace.push(`query${number}:${scope??'*'}:${filter.sort}:${filter.filenameOnly?'name':'text'}:removed=${includeRemoved}`);
        if (number===1) await gate.promise;
        trace.push(`response${number}:${rows.map(r=>r.peer+'#'+r.message_id)}`);
        return structuredClone({rows:rows.map((r,i)=>({...r,line:i+1})),counts:{all:n,video:n,media:n},matched:n,after:null,complete:false,total:null});
      }
      // Only initial status reads may use tracking-fixture's empty workspace.
      case 'queue_action': if (!equal(args,{action:'list',ids:[]})) return invalid(); break;
      case 'bot_control': if (!equal(args,{action:'status',proxy})) return invalid(); break;
      case 'media_page': {
        const filter={before:0,query:'',peer:'',from:0,to:0,format:'',min:0,max:0,favorites:true,
          minMs:0,maxMs:0,workspaceScope:JSON.stringify([account,root])};
        if (!equal(args,{filter}) || count[cmd]!==1) return invalid();
        break;
      }
      case 'web_control': if (!equal(args,{action:'status',port:0})) return invalid(); break;
      case 'download_quota': if (!equal(args,{settings:null})) return invalid(); break;
      case 'volume_settings': case 'media_groups': if (!equal(args,{})) return invalid(); break;
      default: return invalid();
    }
    if (phase!=='boot') return invalid();
    return base(cmd,args);
  };
}

export async function exerciseSearchWorkspace() {
  const p=window.searchProbe, {A,B,mode,trace,violations}=p;
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const check=(condition,label)=>{if(!condition) throw Error(label);};
  const wait=async (condition,label)=>{
    const start=performance.now();
    while(!condition()) {
      if(performance.now()-start>4000) throw Error('timeout:'+label);
      await delay(30);
    }
  };
  const find=(sel,root=document)=>root.querySelector(sel);
  const all=(sel,root=document)=>[...root.querySelectorAll(sel)];
  const control=label=>find(`.links [aria-label="${label}"],.group-column [aria-label="${label}"]`);
  const click=(node,label)=>{
    check(node?.checkVisibility()&&!node.disabled,`inaccessible:${label}`);
    node.click();
  };
  const choose=(label,value)=>{
    const el=control(label);
    check(el?.checkVisibility()&&!el.disabled && [...el.options].some(o=>o.value===value&&!o.disabled),`option:${label}:${value}`);
    el.value=value; el.dispatchEvent(new Event('change',{bubbles:true}));
  };
  const group=peer=>find(`.group-open[title="Fixture_${peer===A?'A':'B'}"]`);
  const slots=()=>all('.links .candidate-slot');
  const id=slot=>find('.cg-id',slot).textContent;
  const ids=()=>slots().map(id).join(',');
  const grid=()=>find('.links .candidate-grid');
  const pane=()=>find('main.desk-pane');
  const active=peer=>group(peer)?.closest('.tracked-entry').dataset.active==='true' &&
    find('.work-header h1')?.textContent===group(peer).title;
  const synced=()=>!!find('.links .feed-sync time')&&!find('.links .feed-sync button').disabled;
  const setting=(category,sort='newest',filenameOnly=false)=>({category,sort,filenameOnly,alwaysMedia:false});
  async function open(peer) {
    const reads=p.reads[peer]??0;
    if(mode!=='W6'&&p.visits.includes(peer))p.advance();
    p.phase='browse'; p.opening=peer; click(group(peer),'open:'+peer);
    await wait(()=>!p.opening && active(peer) && p.reads[peer]>reads && synced() &&
      control('群内资源分类') && slots().every(el=>JSON.parse(el.dataset.key)[0]===peer),`opened:${peer}`);
    const expectedHeads=mode==='W6'&&p.visits.length>=3?p.visits.length-1:p.visits.length;
    await wait(()=>p.heads>=expectedHeads,'current head verification');
    if(mode==='W6'&&p.visits.length===3)check(p.heads===2,'short-check-not-shared');
    else if(mode==='W6'&&p.visits.length===4)check(p.heads===3,'restored-reused-stale-check');
    else check(p.heads===p.visits.length,'missing-head');
  }
  async function category(value,expected,change=true) {
    if(change) {
      p.saving=setting(value); p.savePeer=A; choose('群内资源分类',value);
      await wait(()=>!p.saving && control('群内资源分类')?.value===value,'category-save:'+value);
    }
    await delay(80);
    const result=ids(), count=find('.links .cg-count')?.textContent;
    trace.push({category:control('群内资源分类').value,result,count});
    const n=expected.split(',').length;
    if(control('群内资源分类').value!==value || result!==expected || !count?.startsWith(`显示 ${n} / ${n} 项`))
      violations.push(`category:${value}:expected=${expected}:got=${result}`);
  }
  async function search() {
    const nav=all('.desk-rail .nav-item');
    check(nav.slice(0,3).map(el=>el.ariaLabel).join()==='工作台,搜索,下载中心'&&!find('.group-column input[type=search]')&&!!control('筛选群组'),'separate search entry');
    p.phase='search';
    nav[0].focus();nav[0].dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));
    await wait(()=>nav[1].ariaCurrent==='page'&&find('.search-page .ms-empty'),'keyboard search');
    const input=find('.search-page input[type=search]');
    check(document.activeElement===nav[1]&&pane().dataset.view==='search'&&!find('.group-column').checkVisibility()&&!find('.group-feed')&&!find('#queue-title').checkVisibility(),'standalone search');
    const expected=(peer,sort='newest',only=false,removed=false)=>{
      p.expected={...setting(peer?'media':'all',sort,only),peer,text:'blue lake',includeRemoved:removed};
    };
    const result=async (order,label)=>{
      await wait(()=>!p.expected && !p.saving && find('.resource-search [role=status]')?.textContent.includes('本地命中'),label);
      const status=find('.resource-search [role=status]').textContent;
      const actual=slots().map(el=>`${find('.cg-origin',el)?.textContent}/${id(el)}`);
      trace.push({label,actual,status});
      check(status.includes(`本地命中 ${order.length} 项`) && status.includes('总量统计中') && status.includes('尚未收全') && !status.includes('%'),label+':coverage');
      check(actual.join('|')===order.map(([letter,num])=>`Fixture_${letter} · 定位原群/#${num}`).join('|'),label+':order');
      check(!find('.resource-search .candidate-check,.resource-search .cg-sel-go')&&all('.resource-search .candidate-play').length===order.filter(([peer])=>peer!=='C').length,label+':preview-without-download');
    };
    const toggle=label=>click(all('.rs-tools label').find(el=>el.textContent===label)?.querySelector('input'),label);
    const a=['A',84], b=['B',42], c=['C',25];
    expected();
    check(input?.checkVisibility()&&!input.disabled,'search-input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'blue lake');
    input.dispatchEvent(new Event('input',{bubbles:true}));
    await wait(()=>find('.ms-mode button'),'message search default');
    check(find('.ms-mode button').ariaPressed==='true','message search selected');
    click(all('.ms-mode button').find(b=>b.textContent==='按资源'),'legacy resource view');
    await wait(()=>p.searches.length===1,'first pending');
    check(control('搜索范围').value==='all' && control('资源排序').value==='newest' && !slots().length,'default-scope');
    p.savePeer=null; p.saving=setting('all','oldest'); expected(undefined,'oldest');
    choose('资源排序','oldest'); await result([b,a],'oldest-first');
    p.release(); await wait(()=>trace.some(t=>typeof t==='string' && t.startsWith('response1:')),'release');
    await delay(300); await result([b,a],'after-late');
    check(control('资源排序').value==='oldest','stale sort');
    expected(A); choose('搜索范围','current'); await result([a],'current');
    check(control('资源排序').value==='newest','group sort leaked');
    expected(undefined,'oldest'); choose('搜索范围','all'); await result([b,a],'back-global');
    check(control('资源排序').value==='oldest','global sort lost');
    expected(undefined,'oldest',false,true); toggle('包含已移除跟踪群组'); await result([c,b,a],'with-removed');
    expected(undefined,'oldest'); toggle('包含已移除跟踪群组'); await result([b,a],'without-removed');
    expected(undefined,'newest'); p.saving=setting('all'); choose('资源排序','newest'); await result([a,b],'newest');
    expected(undefined,'newest',true); p.saving=setting('all','newest',true); toggle('仅文件名'); await result([b],'filename-only');
    // Locate the second card, not a single result: a broken [0] fallback must fail.
    expected(undefined,'newest'); p.saving=setting('all'); toggle('仅文件名'); await result([a,b],'before-origin');
    const slot=slots()[1];
    find('.cg-face',slot).dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));
    await delay(1000);check(!p.ipc.search.preview_video&&!find('.fp-btn-close'),'hover-passive');
    p.intent=true;click(find('.candidate-open',slot),'undownloaded');
    await wait(()=>p.played===1&&find('.fp-btn-close'),'online-open');
    check(!p.ipc.search.enqueue_group&&input.isConnected&&nav[1].ariaCurrent==='page','no-download-or-navigation');
    click(find('.fp-btn-close'),'close-player');await wait(()=>!find('.fp-btn-close'),'player-closed');
    check(p.searches.length===9 && p.ipc.search.idle_dispatch===1 && p.ipc.search.preview_cache>0 && p.ipc.search.media_covers>0,'search-ipc');
    const origin=find('.cg-origin',slot), rect=origin.getBoundingClientRect();
    check(origin.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)),'origin-obstructed');
    p.opening=B; click(origin,'card-origin');
    const located=()=>find('.group-feed .candidate-slot[data-located=true]');
    await wait(()=>p.phase==='located' && active(B) && located()?.checkVisibility() && synced(),'located');
    const match=all('.candidate-slot[data-located=true]');
    trace.push({located:match.map(el=>el.dataset.message),count:slots().length});
    check(!input.isConnected && nav[0].ariaCurrent==='page' && !find('.resource-search') && !control('已定位资源') &&
      match.length===1 && id(match[0])==='#42' && JSON.parse(match[0].dataset.key).slice(0,3).join(',')===`${B},42,document:212042` &&
      find('.cg-title',match[0]).textContent==='lake and blue' && p.visits.join(',')===`${A},${B}`,'exact-origin');
    const center=el=>{const box=el.getBoundingClientRect();return box.top+box.height/2};
    check(Math.abs(center(match[0])-center(pane()))<3&&match[0].contains(document.activeElement)&&getComputedStyle(find('.candidate',match[0])).outlineWidth==='3px','center-focus-highlight');
    check(slots()[60]===match[0]&&slots().length>=120&&!p.writes.some(([peer])=>peer===B),'real context, unchanged saved preferences');
    await wait(()=>!located(),'highlight-cleared');
    pane().scrollTop=220;await delay(50);
    await wait(()=>trace.includes('page:60')&&slots()[120]===match[0],'newer-history');
    check(pane().scrollTop>500,'prepend retains viewport');
    pane().scrollTop=pane().scrollHeight;await wait(()=>trace.includes('page:240')&&slots().at(-1).dataset.message==='1','older-history');
    check(new Set(slots().map(s=>s.dataset.message)).size===slots().length&&slots().includes(match[0])&&!located(),'unique continuous history, no repeated highlight');
    click(find('.feed-top'),'latest');await wait(()=>slots()[0]?.dataset.message==='360'&&pane().scrollTop===0,'return to head');
  }
  function position() {
    const top=pane().getBoundingClientRect().top;
    const el=slots().find(slot=>slot.getBoundingClientRect().bottom>top+4);
    check(el && el.getBoundingClientRect().top<top+pane().clientHeight,'anchor-visible');
    return {id:id(el),key:el.dataset.key,offset:el.getBoundingClientRect().top-top,scroll:pane().scrollTop,
      layout:grid().dataset.layout,cols:grid().style.getPropertyValue('--cg-cols')};
  }
  async function restore(entry) {
    group(A).dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:120,clientY:250}));
    await wait(()=>find('.track-menu'),'menu');
    click(all('.track-menu button').find(el=>el.textContent==='取消跟踪'),'remove');
    await wait(()=>find('dialog[open] h2')?.textContent.includes('Fixture_A'),'confirm');
    p.mutation='remove'; click(all('dialog[open] button').find(el=>el.textContent==='确认取消跟踪'),'confirm');
    await wait(()=>!p.mutation && !group(A) && !grid() && all('.group-open').length===1,'removed');
    const prepared=p.prepares;
    if(entry==='rail') click(find('.removed-tracking summary'),'expand');
    else click(control('添加群组'),'add');
    const row=()=>all(entry==='rail'?'.removed-tracking > div':'.track-option').find(el=>el.textContent.includes('Fixture_A'));
    await wait(()=>row()?.checkVisibility(),'restore-row');
    p.mutation='restore';click(all('button',row()).find(el=>el.textContent==='重新跟踪'),'restore');
    await wait(()=>!p.mutation && p.prepares===prepared+1 && group(A) && !group(A).disabled,'restore-commit');
    if(entry==='dialog') click(control('关闭添加群组'),'close');
    check(all('.group-open').map(el=>el.title).join(',')==='Fixture_A,Fixture_B','manual order');
  }
  async function positions() {
    choose('网格列数','7'); await wait(()=>grid().style.getPropertyValue('--cg-cols')==='7','seven-cols');
    click(control('紧凑列表'),'list'); await wait(()=>grid().dataset.layout==='list','list');
    await delay(300);
    pane().scrollTop=slots()[28].getBoundingClientRect().top-pane().getBoundingClientRect().top+13;
    await delay(450);
    const anchor=position();trace.push({anchor});
    check(anchor.id==='#372' && anchor.scroll>500 && Math.abs(anchor.offset+13)<2 && anchor.cols==='7','scroll-setup');
    for(const step of ['revisit','rail','dialog']) {
      if(step==='revisit') {
        await open(B);
        check(grid().dataset.layout==='grid' && control('网格列数').value==='5' && pane().scrollTop===0,'B inherited A');
      } else await restore(step);
      await open(A); await delay(350);
      const actual=position();trace.push({step,actual});
      if(actual.key!==anchor.key || Math.abs(actual.offset-anchor.offset)>1 || actual.layout!=='list' ||
        actual.cols!=='7' || control('紧凑列表').ariaPressed!=='true') violations.push(`position:${step}`);
    }
    click(control('网格视图'),'grid'); await wait(()=>control('网格列数')?.value==='7','restored columns');
    check(slots().filter(el=>el.offsetTop===slots()[0].offsetTop).length===7,'actual seven columns');
  }
  try {
    await wait(()=>p.ipc.boot?.queue_action && p.ipc.boot.list_groups && all('.group-open').length===2 &&
      group(A).innerText.includes('已跟踪') && group(B).innerText.includes('已跟踪'),'workspace');
    await open(A);
    if(mode==='W1') await search();
    else if(mode==='W2'||mode==='W5') {
      await category('media','#84',false);
      check(find('.links .cg-tag.source')?.textContent==='2 种画质' && find('.links .candidate').dataset.kind==='video','dual rendition');
      await category('video','#84'); await category('files','#83');
      check(find('.links .cg-title')?.textContent==='bundle.zip','zip');
      await category('archive','#83'); await category('all','#84,#83');
      await open(B); await category('media','#84,#42',false);
      await open(A); await category('all','#84,#83',false);
    } else if(mode==='W3') {
      check(slots().length===72 && id(slots()[0])==='#400' && find('.links').innerText.includes('向下滚动加载更多'),'cursor');
      p.phase='sort'; choose('媒体排序','oldest');
      await wait(()=>id(slots()[0])==='#329' && find('.links').innerText.includes('不会扫描全部历史'),'sorted');
      pane().scrollTop=pane().scrollHeight;
      await wait(()=>pane().scrollTop>0 && slots().at(-1).getBoundingClientRect().bottom<=pane().getBoundingClientRect().bottom+1,'sorted-tail');
      await delay(1200);
      check(ids()===Array.from({length:72},(_,i)=>`#${329+i}`).join(',') && !p.ipc.sort?.preview_links,'history on sort');
      trace.push(`oldest:#329..#400,next=329,tailScroll=${pane().scrollTop}`);
      await open(B); check(control('媒体排序').value==='default' && ids()==='#84,#42','B sort');
      await open(A); check(control('媒体排序').value==='oldest' && id(slots()[0])==='#329','A sort');
    } else if(mode==='W4') await positions();
    else if(mode==='W6') {
      await open(B);await open(A);
      trace.push(`same-window:${p.heads}`);
      await restore('rail');await open(A);
      trace.push(`new-relation:${p.heads}`);
    }
    else throw Error('unknown mode');
    await delay(300);
    check(!all('[role=alert]').some(el=>el.checkVisibility()),'visible alert');
  } catch(e) { violations.push(e.name==='Error'?e.message:`${e.name}:${e.stack?.split('\n')[1]?.match(/:\d+:\d+/)?.[0]}`); }
  return {trace,violations,ipc:p.ipc,reads:p.reads,writes:p.writes,heads:p.heads,prepares:p.prepares};
}
