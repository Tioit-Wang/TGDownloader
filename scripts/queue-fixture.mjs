export default async function queueFixture(){
 const React=window.React=(await import('/node_modules/.vite/deps/react.js')).default;
 const {createRoot}=(await import('/node_modules/.vite/deps/react-dom_client.js')).default;
 const {desktop}=await import('/src/desktop.ts');
 const {default:Panel}=await import('/src/LinkPreview.tsx');
 const {ACTION_DONE,ACTION_STATES,ACTIONS,QUICK_ACTIONS,SKIPPED_HINT,STATE_LABEL,displayStateOf}=await import('/src/queue.ts');
 const {transferKey:transferKeyName}=await import('/src/transfer.ts');
 const account='fixture-user',rootDir='fixture-dir',generation=7;
 const labelOf=state=>STATE_LABEL[state]??state;
 const actionLabel=key=>ACTIONS.find(action=>action.key===key)?.label??key;
 const quota=async()=>({daily:100,monthly:100,start:0,end:0,today:0,month:0,confirmed:0,day:'test',open:true});
 const clone=rows=>rows.map(row=>({...row}));
 const make=(id,state,extra={})=>({id,peer:'-7',message:id,bytes:100,path:`${state}-${id}.bin`,attempt:1,state,reason:null,available:0,...extra});
 const baseRows=()=>[
  {id:1,peer:'-7',message:1,bytes:100,path:'test.jpg',attempt:1,state:'waiting',reason:null,available:0},
  {id:2,peer:'-7',message:2,bytes:100,path:'test.jpg',attempt:1,state:'failed',reason:'无权限',available:0},
  {id:3,peer:'-7',message:3,bytes:100,path:'test.jpg',attempt:1,state:'paused',reason:null,available:0},
  {id:4,peer:'-7',message:4,bytes:100,path:'test.jpg',attempt:1,state:'waiting',reason:null,available:0},
 ];
 let rows=[],mode='auto',waiters=[],calls=[],removes=[],queueImpl=null,removeImpl=null,listCalls=0,listPayloads=[],openMessages=[],mediaActions=[],runCalls=0,transfers=[];
 // Simulated Tauri event boundary: real @tauri-apps/api listen + automatic-progress events.
 const callbacks=new Map(),eventListeners=new Map();
 let callbackSeq=0,eventSeq=0,unlistenCount=0;
 const ipc=window.__TAURI_INTERNALS__=window.__TAURI_INTERNALS__||{};
 ipc.transformCallback=(fn,once=false)=>{
  const id=++callbackSeq;
  callbacks.set(id,once?value=>{callbacks.delete(id);return fn(value)}:fn);
  return id;
 };
 ipc.unregisterCallback=id=>callbacks.delete(id);
 window.__TAURI_EVENT_PLUGIN_INTERNALS__={unregisterListener(){}};
 ipc.invoke=async(cmd,args={})=>{
  if(cmd==='plugin:event|listen'){
   if(args.event!=='automatic-progress')throw Error('unexpected event '+args.event);
   if(!Number.isSafeInteger(args.handler)||!callbacks.has(args.handler))throw Error('invalid event handler');
   const id=++eventSeq;
   eventListeners.set(id,{id,event:args.event,handler:args.handler});
   return id;
  }
  if(cmd==='plugin:event|unlisten'){
   const active=eventListeners.get(args.eventId);
   if(active&&active.event===args.event){eventListeners.delete(args.eventId);callbacks.delete(active.handler);unlistenCount++}
   return null;
  }
  if(cmd==='transfer_policy'){
   transfers.push({files:args.files,connections:args.connections,bps:args.bps});
   return null;
  }
  throw Error('unexpected IPC '+cmd);
 };
 const automaticEntry=()=>[...eventListeners.values()].filter(item=>item.event==='automatic-progress').at(-1);
 const emitAutomatic=payload=>{
  const entry=automaticEntry();
  const callback=entry&&callbacks.get(entry.handler);
  if(!callback)throw Error('automatic-progress listener missing');
  callback({event:'automatic-progress',id:entry.id,payload:{account,root:rootDir,generation,...payload}});
  return true;
 };
 Object.assign(desktop,{
  available:()=>true,
  subscriptions:async()=>[],
  quota,
  openMessage:async id=>{openMessages.push(id)},
  mediaAction:async(id,action)=>{mediaActions.push([id,action]);return ''},
  previewCache:async()=>null,
  mediaPage:async()=>({rows:[],more:false}),
  queue:async(action,ids)=>{
   if(action==='list'){
    listCalls++;
    listPayloads.push([action,[...(ids??[])]]);
    if(mode==='auto')return {rows:clone(rows),changed:0};
    return new Promise(ok=>waiters.push(ok));
   }
   calls.push([action,[...(ids??[])]]);
   if(queueImpl)return queueImpl(action,ids);
   if(action==='retry')throw Error('无权限，无法重试');
   const next={pause:'paused',resume:'waiting',retry:'waiting',cancel:'cancelled'}[action];
   rows=rows.map(row=>ids.includes(row.id)?{...row,state:next??row.state}:row);
   return {rows:clone(rows),changed:ids.length};
  },
  run:async(...args)=>{runCalls++;return 0;},
  remove:async(id,file,proxy)=>{
   removes.push([id,file,proxy]);
   if(removeImpl)return removeImpl(id,file,proxy);
   rows=rows.filter(row=>row.id!==id);
   return true;
  },
 });
 function resolveList(next){
  if(next)rows=clone(next);
  const pending=waiters;waiters=[];
  for(const ok of pending)ok({rows:clone(rows),changed:0});
 }
 const $=s=>document.querySelector(s);
 const $$=s=>[...document.querySelectorAll(s)];
 const check=(ok,msg)=>{if(!ok)throw Error(msg)};
 const pause=ms=>new Promise(ok=>setTimeout(ok,ms));
 const until=async(fn,label,timeout=5000)=>{
  const end=performance.now()+timeout;
  for(;;){
   const value=fn();
   if(value)return value;
   if(performance.now()>end)throw Error('missing '+(label||'condition')+' '+document.body.innerText.slice(-300));
   await pause(15);
  }
 };
 const wait=(fn,label)=>new Promise((ok,fail)=>{
  const observer=new MutationObserver(run);
  observer.observe(document.body,{childList:true,subtree:true,attributes:true,characterData:true});
  const timer=setTimeout(()=>{observer.disconnect();fail(Error('missing '+(label||'condition')+' '+document.body.innerText.slice(-300)))},4000);
  function run(){
   let value;
   try{value=fn()}catch(error){clearTimeout(timer);observer.disconnect();fail(error);return}
   if(value){clearTimeout(timer);observer.disconnect();ok(value)}
  }
  run();
 });
 const key=(node,k,mods={})=>node.dispatchEvent(new KeyboardEvent('keydown',{key:k,bubbles:true,cancelable:true,...mods}));
 const setInput=(input,value)=>{
  const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
  setter.call(input,value);
  input.dispatchEvent(new Event('input',{bubbles:true}));
 };
 const resultCount=()=>{const m=$('.qc-result')?.textContent.match(/\d+/);return m?Number(m[0]):-1};
 const selectedCount=()=>{const m=$('.queue-selected')?.textContent.match(/\d+/);return m?Number(m[0]):-1};
 const tabCounts=()=>$$('.queue-cards .qc-tab-count').map(node=>node.textContent).join(',');
 const tabButtons=()=>$$('.queue-cards .qc-tab');
 const selectedTabButton=()=>$('.queue-cards .qc-tab[aria-selected="true"]');
 const tabLabels=()=>tabButtons().map(button=>button.querySelector('.qc-tab-label')?.textContent).join(',');
 const topTabs=()=>$$('.qc-tab').filter(button=>!button.closest('.queue-cards'));
 const topTabLabels=()=>topTabs().map(button=>button.textContent.trim()).join(',');
 const cardIds=()=>$$('.qc-card').map(node=>node.dataset.id).join(',');
 const batchButton=label=>$$('.qc-batch-btn').find(button=>button.textContent.startsWith(label));
 const noLegacyCopy=label=>{
  const text=document.body.innerText;
  check(!text.includes('队列')&&!text.includes('入队'),(label||'page')+' still shows queue wording');
  check(!$('.queue-primary')&&!$('.queue-btn-ghost')&&!$('.queue-controls')&&!$('.queue-running'),(label||'page')+' still shows run/refresh controls');
  check(!text.includes('执行队列')&&!text.includes('刷新中')&&!text.includes('手动任务点击')&&!text.includes('暂未读取队列'),(label||'page')+' still shows legacy control copy');
 };
 let root=null,container=null;
 async function mount(nextRows,{auto=true}={}){
  if(root){root.unmount();root=null}
  if(container){container.remove();container=null}
  document.body.replaceChildren();
  document.body.style.overflow='';
  rows=clone(nextRows);mode=auto?'auto':'defer';waiters=[];calls=[];removes=[];queueImpl=null;removeImpl=null;listCalls=0;listPayloads=[];openMessages=[];mediaActions=[];runCalls=0;transfers=[];
  container=document.body.appendChild(document.createElement('div'));
  root=createRoot(container);
  renderView('queue');
  await pause(0);
 }
 function renderView(view){
  root.render(React.createElement(Panel,{
   user:account,directory:rootDir,generation,peers:[],enabled:true,proxy:'',busy:false,setBusy:()=>{},
   view,category:'传输与额度',settings:()=>renderView('settings'),navigate:()=>{},onTracked:()=>{},
  }));
 }
 async function finish(){
  if(root){root.unmount();root=null}
  if(container){container.remove();container=null}
 }
 const controls=()=>{
  const box=$('fieldset.queue-run:has(option[value="unlimited"])');
  check(box,'transfer settings fieldset');
  return [...box.querySelectorAll('select,input')];
 };
 const values=()=>controls().map(node=>node.value).join(',');
 const select=(node,value)=>{
  node.value=value;
  node.dispatchEvent(new Event('change',{bubbles:true}));
 };
 async function openTransfer(){
  const header=$('#queue-title').closest('.work-header');
  header.querySelector('button').click();
  await wait(()=>!controls()[0].closest('[hidden]'),'transfer settings visible');
  return controls();
 }

 // 0. Transfer settings: defaults, native transfer_policy boundary, persistence and unsafe cache fallback.
 localStorage.removeItem(transferKeyName);
 delete ipc.metadata;
 await mount(baseRows());
 await wait(()=>$('.qc-card'),'transfer rows');
 check(values()==='2,4,custom,10','default settings');
 check($('fieldset.queue-run legend')?.textContent.includes('传输设置'),'transfer settings legend');
 await pause(20);
 check(transfers.length===0,'browser/fixture mode must not send transfer_policy');
 // Only a real Tauri metadata marker sends transfer_policy; the fixture never sets it by default.
 ipc.metadata={currentWindow:{label:'main'},currentWebview:{label:'main'}};
 await mount(baseRows());
 await wait(()=>$('.qc-card'),'native transfer rows');
 await until(()=>transfers.length===1,'native default transfer_policy');
 check(JSON.stringify(transfers[0])==='{"files":2,"connections":4,"bps":10000000}','default transfer_policy '+JSON.stringify(transfers[0]));
 const [fileCount,connectionCount,limitMode,limitInput]=await openTransfer();
 check(fileCount.options.length===4&&connectionCount.options.length===8,'concurrency ranges');
 select(fileCount,'4');
 await until(()=>transfers.at(-1)?.files===4&&transfers.at(-1)?.connections===4&&transfers.at(-1)?.bps===10000000,'files transfer_policy');
 select(connectionCount,'8');
 await until(()=>transfers.at(-1)?.files===4&&transfers.at(-1)?.connections===8&&transfers.at(-1)?.bps===10000000,'connections transfer_policy');
 for(const valid of ['0.1','100','1.234567']){
  setInput(limitInput,valid);
  await wait(()=>JSON.parse(localStorage.getItem(transferKeyName))?.rate===valid,'persist valid rate '+valid);
  await until(()=>transfers.at(-1)?.bps===Math.round(Number(valid)*1_000_000),'valid rate transfer_policy '+valid);
 }
 const beforeInvalid=transfers.length;
 for(const invalid of ['','0','-1','0.099999','100.000001','1.2345678','1e1']){
  setInput(limitInput,invalid);
  await wait(()=>limitInput.getAttribute('aria-invalid')==='true','block invalid '+invalid);
  await pause(20);
  check(JSON.parse(localStorage.getItem(transferKeyName)).rate==='1.234567','invalid rate persisted');
  check(transfers.length===beforeInvalid,'invalid rate must not send transfer_policy '+invalid);
 }
 select(limitMode,'unlimited');
 await wait(()=>limitInput.disabled&&limitInput.value==='1.234567','remember valid limit');
 await until(()=>transfers.at(-1)?.files===4&&transfers.at(-1)?.connections===8&&transfers.at(-1)?.bps===0,'unlimited transfer_policy');
 await mount(baseRows());
 await wait(()=>$('.qc-card'),'restore transfer');
 check(values()==='4,8,unlimited,1.234567','persist unlimited');
 check(transfers.at(-1)?.bps===0,'persisted unlimited transfer_policy');
 select((await openTransfer())[2],'custom');
 await until(()=>transfers.at(-1)?.files===4&&transfers.at(-1)?.connections===8&&transfers.at(-1)?.bps===1234567,'custom transfer_policy');
 for(const corrupt of ['{',...[{files:5},{connections:0},{unlimited:'false'},{rate:''},{rate:'0'},{rate:'1.1234567'}].map(change=>JSON.stringify({files:4,connections:8,rate:'1',unlimited:true,...change}))]){
  localStorage.setItem(transferKeyName,corrupt);
  await mount(baseRows());
  await wait(()=>$('.qc-card'),'invalid storage');
  check(values()==='2,4,custom,10','unsafe transfer cache '+corrupt);
  await until(()=>transfers.length===1&&transfers[0].files===2&&transfers[0].connections===4&&transfers[0].bps===10000000,'default policy after corrupt cache');
 }
 localStorage.removeItem(transferKeyName);
 delete ipc.metadata;

 // 1. Download center: no run/refresh buttons, auto list refresh, cards, keyboard and menu actions.
 await mount(baseRows(),{auto:false});
 await wait(()=>$('#queue-title')?.textContent==='下载中心','download center title');
 check(!$('#queue-title').closest('[hidden]'),'download center view must be visible');
 check(topTabLabels()==='下载任务,消息链接,待确认','download center tabs '+topTabLabels());
 check(topTabs().find(button=>button.textContent.trim()==='下载任务')?.getAttribute('aria-selected')==='true','default downloads tab');
 noLegacyCopy('loading download center');
 await wait(()=>$('.queue-empty')?.textContent.includes('正在读取下载任务'),'loading empty');
 resolveList([]);
 await wait(()=>$('.qc-empty-title')?.textContent==='暂无下载任务','empty download center');
 noLegacyCopy('empty download center');
 check(JSON.stringify(listPayloads)==='[["list",[]]]','initial queue_action list payload '+JSON.stringify(listPayloads));
 mode='defer';
 const beforeRefresh=listCalls;
 document.dispatchEvent(new Event('visibilitychange'));
 await until(()=>listCalls===beforeRefresh+1,'visibility automatic queue list refresh');
 resolveList(baseRows());
 await wait(()=>$('.queue-reason')?.textContent.includes('无权限'),'permission reason');
 check($$('.qc-card').length===4&&tabCounts()==='4,3,0,1','initial cards or tab counts');
 noLegacyCopy('download center cards');
 check(listPayloads.every(([action,ids])=>action==='list'&&ids.length===0),'queue_action only list for auto refresh');
 const inputs=$$('.queue-row input[type="checkbox"]');
 check(inputs.length===4,'checkbox count');
 inputs[0].focus();
 key(inputs[0],'ArrowDown');
 check(document.activeElement===inputs[1],'down');
 key(inputs[1],'a',{ctrlKey:true});
 await wait(()=>selectedCount()===4,'ctrl+a selected');
 key(inputs[1],'Escape');
 await wait(()=>selectedCount()===0,'escape cleared');
 key(inputs[1],'F10',{shiftKey:true});
 await wait(()=>$('.task-popup[open]'),'menu opened');
 check(document.activeElement?.textContent.includes('重试'),'focus retry');
 key(document.activeElement,'ArrowDown');
 check(document.activeElement?.textContent.includes('取消'),'skip disabled');
 key(document.activeElement,'Home');
 check(document.activeElement?.textContent.includes('重试'),'home');
 document.activeElement.click();
 await wait(()=>$('.queue-error')?.textContent.includes('无权限'),'permission error');
 await wait(()=>document.activeElement===inputs[1],'focus restored to trigger');
 key(inputs[1],'a',{ctrlKey:true});
 await wait(()=>selectedCount()===4,'ctrl+a before batch');
 inputs[0].dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:innerWidth-1,clientY:innerHeight-1}));
 await wait(()=>$('.task-popup[open]'),'context menu opened');
 const rect=$('.task-popup').getBoundingClientRect();
 check(rect.left>=0&&rect.top>=0&&rect.right<=innerWidth&&rect.bottom<=innerHeight,'popup clipped '+JSON.stringify(rect));
 check(document.activeElement?.textContent==='暂停2','batch pause focus '+document.activeElement?.textContent);
 document.activeElement.click();
 await wait(()=>$$('.queue-row-paused').length===3,'paused rows after batch');
 check(JSON.stringify(calls)==='[["retry",[2]],["pause",[1,4]]]','wrong batch targets '+JSON.stringify(calls));

 // 2. Category tabs: counts, filtering, keyboard navigation, hidden states not counted.
 const richRows=[
  make(11,'waiting',{path:'videos/alpha.mp4'}),
  make(12,'failed',{path:'photos/beta.jpg',reason:'无权限'}),
  make(13,'paused',{path:'videos/gamma.mp4'}),
  make(14,'completed',{path:'videos/delta.mp4'}),
  make(15,'skipped',{path:'docs/epsilon.pdf',reason:'已存在'}),
  make(16,'cancelled',{path:'hidden/cancelled.bin'}),
  make(17,'removed',{path:'hidden/removed.bin'}),
 ];
 await mount(richRows);
 await wait(()=>$$('.qc-card').length===5,'rich cards');
 check(tabCounts()==='5,2,1,2','rich tab counts '+tabCounts());
 check(tabLabels()==='全部,进行中,已完成,异常','tab labels');
 check(selectedTabButton()?.querySelector('.qc-tab-label')?.textContent==='全部','default tab');
 check(!$('.qc-card[data-id="16"]')&&!$('.qc-card[data-id="17"]'),'hidden states rendered');
 let tabs=tabButtons();
 tabs[1].click();
 await wait(()=>resultCount()===2&&cardIds()==='11,13','active tab');
 const activeTab=selectedTabButton();
 activeTab.focus();
 key(activeTab,'ArrowRight');
 await wait(()=>selectedTabButton()?.querySelector('.qc-tab-label')?.textContent==='已完成'&&resultCount()===1&&cardIds()==='14','arrow tab');
 check(document.activeElement===selectedTabButton(),'tab focus moved');
 key(document.activeElement,'End');
 await wait(()=>selectedTabButton()?.querySelector('.qc-tab-label')?.textContent==='异常'&&resultCount()===2&&cardIds()==='12,15','end tab');
 key(document.activeElement,'Home');
 await wait(()=>selectedTabButton()?.querySelector('.qc-tab-label')?.textContent==='全部'&&resultCount()===5,'home tab');

 // 3. Search: path, multi-token, case folding, Escape, clear button and empty state reset.
 await mount([
  make(21,'waiting',{path:'media/alpha.mp4'}),
  make(22,'failed',{path:'photos/beta.jpg',message:222,reason:'无权限'}),
  make(23,'paused',{path:'media/gamma.mp4'}),
  make(24,'waiting',{path:'docs/alpha-notes.pdf'}),
 ]);
 await wait(()=>$$('.qc-card').length===4,'search cards');
 let search=$('.qc-search input[type="search"]');
 check(search,'search input');
 setInput(search,'alpha');
 await wait(()=>resultCount()===2&&cardIds()==='21,24','search alpha');
 setInput(search,'alpha 24');
 await wait(()=>resultCount()===1&&cardIds()==='24','search tokens');
 setInput(search,'GAMMA');
 await wait(()=>resultCount()===1&&cardIds()==='23','search case');
 key(search,'Escape');
 await wait(()=>search.value===''&&resultCount()===4,'search escape');
 setInput(search,'不存在');
 await wait(()=>$('.qc-empty-filter')?.textContent.includes('没有匹配的任务'),'search no match');
 const reset=$('.qc-empty-filter button');
 check(reset?.textContent.includes('查看全部任务'),'reset filters button');
 reset.click();
 await wait(()=>search.value===''&&resultCount()===4&&!$('.qc-empty-filter'),'reset filters');
 setInput(search,'beta');
 await wait(()=>resultCount()===1&&cardIds()==='22'&&$('.qc-search-clear'),'search beta');
 $('.qc-search-clear').click();
 await wait(()=>search.value===''&&resultCount()===4,'search clear button');

 // A menu stays scoped to matching rows and never transfers to a surviving selection.
 const anchor=$('.qc-card[data-id="21"] input[type="checkbox"]');
 key(anchor,'a',{ctrlKey:true});
 await wait(()=>selectedCount()===4,'menu select all');
 key(anchor,'F10',{shiftKey:true});
 await wait(()=>$('.task-popup[open] .qc-menu-title')?.textContent==='已选 4 项','multi-target menu');
 setInput(search,'notes');
 await wait(()=>cardIds()==='24'&&!$('.task-popup[open]'),'close filtered anchor despite another match');
 check(calls.length===0,'lost anchor must not dispatch');
 setInput(search,'alpha');
 await wait(()=>cardIds()==='21,24','restore anchor');
 const restored=$('.qc-card[data-id="21"] input[type="checkbox"]');
 key(restored,'a',{ctrlKey:true});
 await wait(()=>selectedCount()===2,'menu reselect');
 key(restored,'F10',{shiftKey:true});
 await wait(()=>$('.task-popup[open] .qc-menu-title')?.textContent==='已选 2 项','two-target menu');
 setInput(search,'media');
 await wait(()=>cardIds()==='21,23'&&$('.task-popup[open] .qc-menu-title')?.textContent==='已选 1 项','menu intersection after filtering');
 $$('.task-popup[open] .qc-menu-item').find(button=>button.textContent.startsWith(actionLabel('pause'))).click();
 await wait(()=>calls.length===1&&!$('.task-popup[open]'),'filtered menu pause');
 check(JSON.stringify(calls)==='[["pause",[21]]]','menu dispatched hidden or new rows '+JSON.stringify(calls));

 // 4. Filtered select-all and selection scope isolation.
 const pauseLabel=actionLabel('pause'),resumeLabel=actionLabel('resume'),cancelLabel=actionLabel('cancel'),retryLabel=actionLabel('retry'),raiseLabel=actionLabel('raise');
 await mount([
  make(31,'waiting',{path:'media/alpha.mp4'}),
  make(32,'failed',{path:'photos/beta.jpg',reason:'无权限'}),
  make(33,'paused',{path:'media/gamma.mp4'}),
  make(34,'waiting',{path:'docs/alpha-notes.pdf'}),
  make(35,'completed',{path:'media/delta.mp4'}),
 ]);
 await wait(()=>$$('.qc-card').length===5,'select cards');
 tabs=tabButtons();
 tabs[1].click();
 await wait(()=>resultCount()===3&&cardIds()==='31,33,34','select active tab');
 $('.qc-check-all input').click();
 await wait(()=>selectedCount()===3,'filtered select all');
 check($('.qc-check-all input').checked&&!$('.qc-check-all input').indeterminate,'filtered all checked');
 check($$('.qc-card.is-selected').map(node=>node.dataset.id).join(',')==='31,33,34','selected active cards');
 check(batchButton(pauseLabel)?.textContent===`${pauseLabel} · 2`,'pause batch count');
 check(batchButton(resumeLabel)?.textContent===`${resumeLabel} · 1`,'resume batch count '+batchButton(resumeLabel)?.textContent);
 check(batchButton(cancelLabel)?.textContent===`${cancelLabel} · 3`,'cancel batch count');
 tabButtons()[3].click();
 await wait(()=>resultCount()===1,'issue tab after select');
 await wait(()=>selectedCount()===0,'hidden selection dropped');
 check($$('.qc-card.is-selected').length===0&&!$('.qc-check-all input').checked&&!$('.qc-check-all input').indeterminate,'selection not leaked to issue');
 tabButtons()[0].click();
 await wait(()=>resultCount()===5,'all tab after drop');
 check(selectedCount()===0,'selection stays empty after returning');
 search=$('.qc-search input[type="search"]');
 setInput(search,'alpha');
 await wait(()=>resultCount()===2&&cardIds()==='31,34','filtered search select');
 $('.qc-check-all input').click();
 await wait(()=>selectedCount()===2&&$('.qc-check-all input').checked,'search select all');
 $('.qc-card[data-id="31"] input[type="checkbox"]').click();
 await wait(()=>selectedCount()===1&&$('.qc-check-all input').indeterminate&&!$('.qc-check-all input').checked,'partial selection');
 $('.qc-check-all input').click();
 await wait(()=>selectedCount()===2&&!$('.qc-check-all input').indeterminate&&$('.qc-check-all input').checked,'select all after partial');
 batchButton(pauseLabel).click();
 await wait(()=>calls.length===1&&selectedCount()===0,'filtered batch pause');
 check(JSON.stringify(calls)==='[["pause",[31,34]]]','filtered batch targets '+JSON.stringify(calls));

 // 5. Cancelled action remains hidden and automatic periodic list refresh hides removed rows.
 await mount([
  make(41,'waiting',{path:'cancel/one.bin'}),
  make(42,'waiting',{path:'keep/two.bin'}),
  make(43,'completed',{path:'done/three.bin'}),
 ]);
 await wait(()=>$$('.qc-card').length===3,'cancel cards');
 $('.qc-card[data-id="41"] input[type="checkbox"]').click();
 await wait(()=>selectedCount()===1,'select cancelled target');
 const cancelButton=$('.qc-card[data-id="41"] .qc-quick-cancel');
 check(cancelButton&&!cancelButton.disabled,'quick cancel button');
 cancelButton.click();
 await wait(()=>calls.length===1&&$$('.qc-card').length===2&&!$('.qc-card[data-id="41"]'),'cancel hides card');
 check(JSON.stringify(calls)==='[["cancel",[41]]]','cancel targets '+JSON.stringify(calls));
 await wait(()=>$('.queue-notice')?.textContent.includes(`${ACTION_DONE.cancel} 1 项`),'cancel notice');
 await wait(()=>selectedCount()===0&&tabCounts()==='2,1,1,0','cancel counts '+tabCounts());
 rows.push(make(44,'removed',{path:'hidden/removed.bin'}));
 mode='defer';
 const beforeAuto=listCalls;
 await until(()=>listCalls>beforeAuto,'periodic automatic queue list refresh',4000);
 resolveList();
 await wait(()=>!$('.queue-primary')&&!$('.queue-btn-ghost'),'no manual refresh control');
 await wait(()=>$$('.qc-card').length===2&&!$('.qc-card[data-id="41"]')&&!$('.qc-card[data-id="44"]'),'hidden after automatic refresh');
 check(tabCounts()==='2,1,1,0','hidden refresh counts '+tabCounts());
 check(listPayloads.every(([action,ids])=>action==='list'&&ids.length===0),'periodic queue_action list payload');

 // 6. Open file/folder actions and delete dialog default focus, Escape/focus restore, both delete paths.
 const samplePoster=document.createElement('canvas');
 samplePoster.width=24;samplePoster.height=16;
 const poster=samplePoster.toDataURL('image/jpeg').split(',')[1];
 await mount([
  make(51,'completed',{path:'done/one.mp4',bytes:2048,groupTitle:'演示群组',poster}),
  make(52,'completed',{path:'done/two.mp4',bytes:4096}),
 ]);
 await wait(()=>$$('.qc-card').length===2&&tabCounts()==='2,0,2,0','delete cards');
 for(const [layout,label] of [['grid','下载网格视图'],['list','下载列表视图']]){
  $(`.qc-layout-btn[aria-label="${label}"]`).click();
  await wait(()=>$(`.qc-list[data-layout="${layout}"]`),label);
  const card=$('.qc-card[data-id="51"]');
  const image=card.querySelector('.qc-poster');
  await wait(()=>image?.naturalWidth===24&&image.offsetWidth>0&&image.offsetHeight>0,`${layout} decoded thumbnail`);
  check(card.querySelector('.qc-peer').innerText.includes('演示群组')&&card.querySelector('.qc-name').innerText.includes('one.mp4'),`${layout} source and filename`);
 }
 const openButton=id=>$(`.qc-card[data-id="${id}"] .qc-open`);
 const folderButton=id=>$(`.qc-card[data-id="${id}"] .qc-folder`);
 const open51=openButton(51),folder51=folderButton(51);
 check(open51&&!open51.disabled&&open51.textContent.includes('打开文件'),'open file button 51');
 check(folder51&&!folder51.disabled&&folder51.textContent.includes('打开文件夹'),'open folder button 51');
 open51.click();
 await wait(()=>mediaActions.length===1,'open file action');
 check(JSON.stringify(mediaActions)==='[[51,"open"]]','open file args '+JSON.stringify(mediaActions));
 await wait(()=>openButton(51)&&!openButton(51).disabled,'open file re-enabled');
 folder51.click();
 await wait(()=>mediaActions.length===2,'open folder action');
 check(JSON.stringify(mediaActions)==='[[51,"open"],[51,"folder"]]','open folder args '+JSON.stringify(mediaActions));
 await wait(()=>folderButton(51)&&!folderButton(51).disabled,'open folder re-enabled');
 const removeButton=id=>$(`.qc-card[data-id="${id}"] .qc-remove`);
 const btn51=removeButton(51);
 check(btn51&&!btn51.disabled,'delete button 51');
 btn51.focus();
 btn51.click();
 await wait(()=>$('.qc-dialog[open]'),'delete dialog opened');
 check(document.activeElement?.hasAttribute('data-qc-default')&&document.activeElement.textContent.includes('仅删除记录'),'delete default focus '+document.activeElement?.textContent);
 check($$('.qc-dialog[open] .qc-choice').length===2,'delete choices count');
 check(document.body.style.overflow==='hidden','dialog scroll lock');
 key(document.activeElement,'Escape');
 await wait(()=>!$('.qc-dialog'),'delete dialog escaped');
 check(document.activeElement===btn51,'delete focus restored');
 check(removes.length===0&&document.body.style.overflow!=='hidden','escape must not remove or lock');
 btn51.click();
 await wait(()=>$('.qc-dialog[open]'),'delete dialog reopened');
 check(document.activeElement?.hasAttribute('data-qc-default'),'default focus reopened');
 $('.qc-dialog [data-qc-default]').click();
 await wait(()=>removes.length===1&&$$('.qc-card').length===1&&!$('.qc-card[data-id="51"]'),'remove record path');
 check(JSON.stringify(removes)==='[[51,false,""]]','record remove args '+JSON.stringify(removes));
 await wait(()=>$('.queue-notice')?.textContent.includes('记录已删除，磁盘文件未改动'),'record notice');
 check(document.body.style.overflow!=='hidden','scroll unlocked after record delete');
 const input52=$('.qc-card[data-id="52"] input[type="checkbox"]');
 input52.focus();
 key(input52,'F10',{shiftKey:true});
 await wait(()=>$('.task-popup[open]'),'completed menu opened');
 check(document.activeElement?.textContent.includes('打开文件'),'completed menu default focus '+document.activeElement?.textContent);
 key(document.activeElement,'ArrowDown');
 check(document.activeElement?.textContent.includes('打开文件夹'),'menu folder item '+document.activeElement?.textContent);
 key(document.activeElement,'ArrowDown');
 check(document.activeElement?.textContent.includes('删除已完成任务'),'menu delete item '+document.activeElement?.textContent);
 document.activeElement.click();
 await wait(()=>$('.qc-dialog[open]'),'delete dialog from menu');
 check(document.activeElement?.hasAttribute('data-qc-default'),'default focus from menu');
 const danger=$('.qc-dialog .qc-choice-danger');
 check(danger&&danger.textContent.includes('同时删除本地文件'),'file delete choice');
 danger.click();
 await wait(()=>removes.length===2&&$$('.qc-card').length===0&&$('.qc-empty'),'remove file path');
 check(JSON.stringify(removes)==='[[51,false,""],[52,true,""]]','delete path args '+JSON.stringify(removes));
 await wait(()=>$('.queue-notice')?.textContent.includes('本地文件和下载记录已删除。'),'file notice');
 check(document.body.style.overflow!=='hidden','scroll unlocked after file delete');

 // 7. QD1: cooldown stays cooldown with live event seconds; mismatched events ignored.
 check(displayStateOf({state:'cooldown'},true,false)==='cooldown','cooldown blocks live progress');
 check(displayStateOf({state:'waiting'},true,false)==='downloading','waiting live progress shows downloading');
 check(ACTION_STATES.retry.has('skipped')&&ACTION_STATES.cancel.has('skipped'),'skipped has backend retry and cancel');
 check(QUICK_ACTIONS.skipped?.join(',')==='retry,cancel','skipped quick actions');
 check(SKIPPED_HINT.includes('可修复原因后重试')&&SKIPPED_HINT.includes('取消此任务'),'skipped guidance copy');
 await mount([
  make(61,'cooldown',{path:'videos/wait.mp4',peer:'-1000000000123',message:161,reason:'连接中断，5 秒后重试（1/3）',available:Math.floor(Date.now()/1000)+120}),
  make(62,'completed',{path:'done/finished.mp4',peer:'-1000000000123',message:162}),
  make(63,'waiting',{path:'videos/next.mp4',peer:'-1000000000123',message:163}),
 ]);
 await wait(()=>$$('.qc-card').length===3,'cooldown cards');
 await until(()=>automaticEntry(),'automatic-progress listener');
 check($('.qc-card[data-id="61"]')?.dataset.state==='cooldown','initial cooldown');
 check($('.qc-card[data-id="61"] .qc-state')?.textContent.trim()===labelOf('cooldown'),'cooldown label '+$('.qc-card[data-id="61"] .qc-state')?.textContent);
 emitAutomatic({account:'other',at:61,bytes:null,total:100,seconds:7});
 emitAutomatic({root:'other',at:61,bytes:null,total:100,seconds:7});
 emitAutomatic({generation:generation+1,at:61,bytes:null,total:100,seconds:7});
 await pause(30);
 check(!$('.qc-card[data-id="61"] .qc-progress-text'),'mismatched automatic events ignored');
 emitAutomatic({at:61,bytes:null,total:100,seconds:7});
 await wait(()=>$('.qc-card[data-id="61"] .qc-progress-text')?.textContent.includes('重试等待 7 秒'),'cooldown wait text');
 const cooldownCard=$('.qc-card[data-id="61"]');
 check(cooldownCard.dataset.state==='cooldown'&&cooldownCard.querySelector('.qc-state')?.textContent.trim()===labelOf('cooldown'),'cooldown stays cooldown');
 check(!cooldownCard.classList.contains('queue-row-downloading'),'cooldown not downloading');
 const cooldownAvailable=cooldownCard.querySelector('.qc-available')?.textContent??'';
 check(cooldownAvailable.includes('重试等待至')&&cooldownAvailable.includes('还剩'),'cooldown deadline text '+cooldownAvailable);
 check(cooldownCard.querySelector('.qc-progress progress.is-indeterminate'),'cooldown wait indeterminate');
 check(cooldownCard.querySelector('.qc-progress progress')?.getAttribute('aria-label')?.includes('等待进度'),'cooldown wait label');
 check(!cooldownCard.querySelector('.qc-progress-speed')?.textContent,'cooldown no speed');
 check(!cooldownCard.querySelector('.qc-quick-pause')?.disabled&&!cooldownCard.querySelector('.qc-quick-cancel')?.disabled&&!cooldownCard.querySelector('.qc-quick-raise')?.disabled,'cooldown quick actions stay unlocked');
 check(!$('.qc-card[data-id="62"] .qc-remove')?.disabled,'background download does not lock delete');
 emitAutomatic({at:61,bytes:100,total:100,done:true});
 await wait(()=>!$('.qc-card[data-id="61"] .qc-progress-text'),'progress cleared after done event');
 check($('.qc-card[data-id="61"]')?.dataset.state==='cooldown','cooldown remains after completion event');
 check(!$('.qc-card[data-id="61"] .qc-receipt'),'done without sha256 adds no receipt');

 // 8. QD1: skipped anomaly guidance, open message, batch/menu rules and failed retry success.
 await mount([
  make(71,'skipped',{path:'docs/exists.pdf',peer:'-1000000000123',message:171,reason:'目标文件已存在，不会覆盖'}),
  make(72,'skipped',{path:'protected/secret.pdf',peer:'-7',message:172,reason:'无权限'}),
  make(73,'failed',{path:'media/broken.mp4',peer:'-1000000000123',message:173,reason:'网络错误'}),
  make(74,'waiting',{path:'media/next.mp4',peer:'-1000000000123',message:174}),
 ]);
 await wait(()=>$$('.qc-card').length===4,'skipped cards');
 check(tabCounts()==='4,1,0,3','skipped tab counts '+tabCounts());
 const skip71=$('.qc-card[data-id="71"]');
 check(skip71.dataset.state==='skipped'&&skip71.querySelector('.qc-state')?.textContent.trim()===labelOf('skipped'),'skipped state');
 check(skip71.querySelector('.qc-reason')?.textContent.includes('目标文件已存在'),'skipped reason');
 check(skip71.querySelector('.qc-skipped-hint')?.textContent===SKIPPED_HINT,'skipped hint '+skip71.querySelector('.qc-skipped-hint')?.textContent);
 check(skip71.querySelector('.qc-quick-retry')&&!skip71.querySelector('.qc-quick-retry').disabled,'skipped retry action');
 check(skip71.querySelector('.qc-quick-cancel')&&!skip71.querySelector('.qc-quick-cancel').disabled,'skipped cancel action');
 const skipLink=skip71.querySelector('.qc-link-btn');
 check(skipLink?.textContent.includes('打开原消息'),'skipped open message entry');
 skipLink.click();
 await wait(()=>openMessages.join(',')==='71','skipped open message action');
 check(calls.length===0,'skipped open message no mutate');
 check(!$('.qc-card[data-id="72"] .qc-link-btn')&&$('.qc-card[data-id="72"] .qc-skipped-hint'),'skipped without channel still guided');
 $('.qc-card[data-id="71"] input[type="checkbox"]').click();
 await wait(()=>selectedCount()===1,'skipped selected');
 check([pauseLabel,resumeLabel,raiseLabel].every(label=>batchButton(label)?.disabled),'skipped unsupported batch actions disabled');
 check(!batchButton(retryLabel)?.disabled&&!batchButton(cancelLabel)?.disabled,'skipped batch retry and cancel enabled');
 const input71=$('.qc-card[data-id="71"] input[type="checkbox"]');
 input71.focus();
 key(input71,'F10',{shiftKey:true});
 await wait(()=>$('.task-popup[open]'),'skipped menu');
 check($$('.task-popup[open] .qc-menu-item:not(:disabled)').some(button=>button.textContent.includes(retryLabel)),'skipped menu supports retry');
 key(document.activeElement,'Escape');
 await wait(()=>!$('.task-popup[open]'),'skipped menu closed');
 // Failed retry success path updates the card and emits the retry notice.
 queueImpl=async(action,ids)=>{
  if(action!=='retry')throw Error('unexpected retry action '+action);
  rows=rows.map(row=>ids.includes(row.id)?{...row,state:'waiting',reason:null}:row);
  return {rows:clone(rows),changed:ids.length};
 };
 const retry73=$('.qc-card[data-id="73"] .qc-quick-retry');
 check(retry73&&!retry73.disabled,'failed quick retry enabled');
 retry73.click();
 await wait(()=>calls.length===1&&$('.qc-card[data-id="73"]')?.dataset.state==='waiting','failed retry success');
 check(JSON.stringify(calls)==='[["retry",[73]]]','failed retry targets '+JSON.stringify(calls));
 await wait(()=>$('.queue-notice')?.textContent.includes(`${ACTION_DONE.retry} 1 项`),'failed retry notice');

 // 9. Background automatic download: no manual run, progress/done events update cards, UI stays unlocked.
 await mount([
  make(81,'downloading',{path:'run/live.bin',peer:'-1000000000123',message:181}),
  make(82,'paused',{path:'run/paused.bin',peer:'-1000000000123',message:182}),
  make(83,'failed',{path:'run/failed.bin',peer:'-1000000000123',message:183,reason:'失败'}),
  make(84,'completed',{path:'run/done.bin',peer:'-1000000000123',message:184}),
  make(85,'cooldown',{path:'run/cool.bin',peer:'-1000000000123',message:185,available:Math.floor(Date.now()/1000)+300}),
  make(86,'waiting',{path:'run/next.bin',peer:'-1000000000123',message:186}),
 ]);
 await wait(()=>$$('.qc-card').length===6,'background cards');
 await until(()=>automaticEntry(),'background progress listener');
 noLegacyCopy('background downloads');
 check(runCalls===0,'manual desktop.run must not be called');
 const lockCard=id=>$(`.qc-card[data-id="${id}"]`);
 check(lockCard(84).querySelector('.qc-remove')&&!lockCard(84).querySelector('.qc-remove').disabled,'completed delete unlocked in background');
 check(lockCard(84).querySelector('.qc-open')&&!lockCard(84).querySelector('.qc-open').disabled,'completed open file unlocked');
 check(lockCard(84).querySelector('.qc-folder')&&!lockCard(84).querySelector('.qc-folder').disabled,'completed open folder unlocked');
 check(!lockCard(81).querySelector('.qc-quick-pause')?.disabled&&!lockCard(81).querySelector('.qc-quick-cancel')?.disabled,'downloading quick actions enabled');
 check(!lockCard(82).querySelector('.qc-quick-resume')?.disabled&&!lockCard(82).querySelector('.qc-quick-raise')?.disabled&&!lockCard(82).querySelector('.qc-quick-cancel')?.disabled,'paused quick actions enabled');
 check(!lockCard(83).querySelector('.qc-quick-retry')?.disabled&&!lockCard(83).querySelector('.qc-quick-cancel')?.disabled,'failed quick actions enabled');
 check(!lockCard(85).querySelector('.qc-quick-pause')?.disabled&&!lockCard(85).querySelector('.qc-quick-raise')?.disabled&&!lockCard(85).querySelector('.qc-quick-cancel')?.disabled,'cooldown quick actions enabled');
 $('.qc-check-all input').click();
 await wait(()=>selectedCount()===6,'background select all');
 check(ACTIONS.every(action=>!batchButton(actionLabel(action.key))?.disabled),'background batch actions stay available');
 $('.qc-check-all input').click();
 await wait(()=>selectedCount()===0,'background clear selection');
 emitAutomatic({at:81,bytes:512,total:1024,bps:2048,eta:2});
 await wait(()=>lockCard(81).querySelector('.qc-progress-text')?.textContent.includes('50%'),'background progress percent');
 await wait(()=>lockCard(81).querySelector('.qc-progress-speed')?.textContent.includes('KB/s'),'background progress speed');
 check(lockCard(81).dataset.state==='downloading','background downloading state');
 rows=rows.map(row=>row.id===81?{...row,state:'completed',bytes:1024}:row);
 const sha='a'.repeat(64);
 emitAutomatic({at:81,bytes:1024,total:1024,bps:2048,done:true,sha256:sha,file:'run/live.bin',ms:321,reused:256});
 await wait(()=>lockCard(81)?.dataset.state==='completed','completed after done event');
 await wait(()=>!lockCard(81).querySelector('.qc-progress'),'progress cleared on completion');
 check(lockCard(81).querySelector('.qc-receipt')?.textContent.includes(sha.slice(0,12)),'receipt shows sha prefix');
 const receiptPanel=$('.queue-receipts');
 check(receiptPanel&&receiptPanel.textContent.includes('已校验')&&receiptPanel.textContent.includes(sha),'receipt details include full sha');
 check(lockCard(81).querySelector('.qc-open')&&!lockCard(81).querySelector('.qc-open').disabled,'completed event unlocks open file');
 rows=rows.map(row=>row.id===86?{...row,state:'downloading'}:row);
 emitAutomatic({at:86,bytes:50,total:100,bps:1024});
 await wait(()=>lockCard(86).querySelector('.qc-progress-text')?.textContent.includes('50%'),'second background progress');
 rows=rows.map(row=>row.id===86?{...row,state:'completed',bytes:100}:row);
 emitAutomatic({at:86,bytes:100,total:100,done:true});
 await wait(()=>lockCard(86)?.dataset.state==='completed','completed after done without sha');
 await wait(()=>!lockCard(86).querySelector('.qc-progress'),'progress cleared after done without sha');
 check(!lockCard(86).querySelector('.qc-receipt'),'done without sha does not create receipt');
 check(!receiptPanel.textContent.includes('#86'),'receipt panel excludes done without sha');
 check(runCalls===0,'background download never calls desktop.run');
 check(listPayloads.every(([action,ids])=>action==='list'&&ids.length===0),'background list only uses queue_action list');

 // 10. Delete returning false or throwing must not report success and must retain rows.
 await mount([
  make(91,'completed',{path:'done/false.bin',peer:'-1000000000123',message:191}),
  make(92,'completed',{path:'done/error.bin',peer:'-1000000000123',message:192}),
 ]);
 await wait(()=>$$('.qc-card').length===2,'remove failure cards');
 mode='defer';
 removeImpl=async()=>false;
 const listBeforeFalse=listCalls;
 $('.qc-card[data-id="91"] .qc-remove').click();
 await wait(()=>$('.qc-dialog[open]'),'false delete dialog');
 $('.qc-dialog [data-qc-default]').click();
 await until(()=>removes.length===1&&!$('.qc-dialog[open]'),'false remove called');
 await until(()=>listCalls>listBeforeFalse,'false refresh reload');
 resolveList();
 await pause(20);
 check(JSON.stringify(removes)==='[[91,false,""]]','false remove args '+JSON.stringify(removes));
 check(!!$('.qc-card[data-id="91"]'),'false keeps row');
 check(!$('.queue-notice'),'false no success notice '+$('.queue-notice')?.textContent);
 check(!$('.queue-error'),'false no error');
 check(document.body.style.overflow!=='hidden','false dialog released');
 removeImpl=async()=>{throw Error('文件仍被共享引用')};
 const listBeforeError=listCalls;
 $('.qc-card[data-id="91"] .qc-remove').click();
 await wait(()=>$('.qc-dialog[open]'),'error delete dialog');
 $('.qc-dialog [data-qc-default]').click();
 await wait(()=>removes.length===2&&$('.queue-error')?.textContent.includes('文件仍被共享引用'),'error reported');
 await until(()=>listCalls>listBeforeError,'error refresh reload');
 resolveList();
 await pause(20);
 check(!!$('.qc-card[data-id="91"]')&&!!$('.qc-card[data-id="92"]'),'error keeps rows');
 check(!$('.queue-notice'),'error no success notice '+$('.queue-notice')?.textContent);
 check(!$('.qc-dialog[open]')&&document.body.style.overflow!=='hidden','error dialog released');
 await finish();
 await until(()=>eventListeners.size===0,'automatic-progress listener cleanup');
 check(unlistenCount>0,'automatic-progress listener unsubscribed');
 check(runCalls===0,'no desktop.run calls in fixture');
 return 'download center title/tabs without queue or enqueue copy, no run/refresh controls, automatic queue_action list + visibility/periodic refresh, transfer settings/transfer_policy/persistence/corrupt cache, cards, keyboard/menu, tabs, search, filtered selection, cancel hidden, open file/folder, delete dialog both paths, cooldown automatic progress, skipped/guidance/open message, failed retry success/error, background progress/done sha256 receipts, background actions unlocked, delete false/error retained';
}
