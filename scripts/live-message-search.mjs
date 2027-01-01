// Real WebView2 -> Tauri -> SQLite. No private DOM text, identities, raw responses or images in logs.
export default async function run({read,until,waitFor,click,button,q,passed,check,synthetic,setStage,send}){
  const input=q('.search-page input[type=search]');
  const search=q('.desk-rail [aria-label="搜索"]'),home=q('.desk-rail [aria-label="工作台"]');
  const set=async (value,select)=>{
    const field=select?q(`.ms-search [aria-label="${select}"]`):input;
    check(await read(`(()=>{const el=${field};if(!el||el.disabled)return false;
      const prop=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value');prop.set.call(el,${JSON.stringify(value)});
      el.dispatchEvent(new Event(${select?"'change'":"'input'"},{bubbles:true}));return el.value===${JSON.stringify(value)}})()`));
    await waitFor(`!${q('.ms-total')}`);
  };
  const stats=`(()=>{const count=document.querySelector('.ms-total');if(!count)return null;
    const posts=[...document.querySelectorAll('.ms-post')];const times=posts.map(p=>Number(p.dataset.published));
    const attachments=p=>[...p.querySelectorAll('.ms-attachment')];const all=posts.flatMap(attachments);
    return {matched:Number(count.dataset.count),shown:posts.length,newest:times.every((t,i)=>!i||times[i-1]>=t),oldest:times.every((t,i)=>!i||times[i-1]<=t),
      captions:document.querySelectorAll('.ms-caption mark').length,files:document.querySelectorAll('.ms-name mark,.ms-reference mark').length,
      refs:document.querySelectorAll('[data-hit=reference]').length,edges:all.filter(a=>a.dataset.hit&&getComputedStyle(a.querySelector('.ms-face')).outlineWidth==='3px').length,
      attached:all.length,ready:all.filter(a=>a.querySelector('img')?.naturalWidth>0).length,
      albums:posts.filter(p=>attachments(p).length>1).length,more:!!document.querySelector('.ms-results .search-tail'),
      overflow:document.querySelector('main.desk-pane').scrollWidth>document.querySelector('main.desk-pane').clientWidth+1,
      covered:posts.every(p=>p.querySelector('mark')||p.querySelector('[data-hit]'))}})()`;
  const inspect=()=>until(()=>read(stats),45000);
  const assert=async(name,predicate)=>{setStage(name);const s=await inspect();check(predicate(s));passed(name);return s};
  const queue=q('.desk-rail [aria-label="下载中心"]');
  setStage('standalone search in main navigation');
  check(await read(`${home}.nextElementSibling===${search}&&${search}.nextElementSibling===${queue}&&!${input}&&!${q('.group-column input[type=search]')}&&${q('.group-column [aria-label="筛选群组"]')}.checkVisibility()`));
  await click(search);await until(()=>read(`${input}?.checkVisibility()&&!${input}.disabled`),30000);
  check(await read(`${search}.ariaCurrent==='page'&&${q('main')}.dataset.view==='search'&&${q('#search-title')}.textContent==='搜索'&&${q('.ms-empty')}.checkVisibility()&&!${q('.group-column')}.checkVisibility()&&!${q('#queue-title')}.checkVisibility()&&!${q('.ms-results')}`));
  passed('standalone search between workbench and downloads, no sidebar');
  await set('   ');check(await read(`!${q('.ms-results')}&&!!${q('.ms-empty')}`));
  await click(q('.ms-input [aria-label="清空搜索"]'));await waitFor(`${input}.value===''&&document.activeElement===${input}`);passed('blank input and clear focus');
  const start=Date.now();await set('中文');
  const initial=await assert('message count, chronological order and visible evidence',s=>s.matched>0&&s.shown===Math.min(s.matched,24)&&s.newest&&s.covered&&!s.overflow);
  console.log('FIRST_PAGE',JSON.stringify({...initial,ms:Date.now()-start}));
  if(!synthetic&&process.argv.includes('--verify-search-covers')){
    setStage('scroll search covers');
    const viewport=`(()=>{const pane=document.querySelector('main.desk-pane'),box=pane.getBoundingClientRect();
      const faces=[...document.querySelectorAll('.ms-face')],mounted=faces.filter(f=>f.querySelector('img')).length;
      const visible=faces.filter(f=>{const r=f.getBoundingClientRect();return r.bottom>box.top+12&&r.top<box.bottom-12});
      return {visible:visible.length,ready:visible.filter(f=>f.querySelector('img:not([data-embedded])')?.naturalWidth>0).length,mounted,total:faces.length,scrolled:pane.scrollTop>0}})()`;
    const full=async()=>{const v=await read(viewport);return v.visible&&v.ready===v.visible?v:null};
    const before=await read(viewport);check(before.mounted>0&&before.mounted<before.total&&!before.scrolled);
    const point=await read(`(()=>{const r=document.querySelector('main.desk-pane').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await send('Input.dispatchMouseEvent',{type:'mouseWheel',...point,deltaX:0,deltaY:510});
    await waitFor(`(${viewport}).scrolled`);
    try{
      const down=await until(full,60000);check(down.mounted<down.total);
      await read(`document.querySelector('main.desk-pane').scrollTop=0;true`);
      await waitFor(`!(${viewport}).scrolled`);
      const back=await until(full,30000);console.log('SEARCH_COVERS',JSON.stringify({before,down,back}));
      passed('scroll and reverse: visible search covers decoded, distant rows unmounted');
    }catch(error){console.log('COVER_STATE',JSON.stringify(await read(viewport)));throw error}
  }
  if(synthetic){
    await assert('3 distinct posts with 5 images + 1 video; only video and two references outlined',s=>s.matched===3&&s.attached===8&&s.captions===1&&s.files===3&&s.refs===2&&s.edges===3&&!s.oldest);
    check(await read(`(()=>{const a=[...document.querySelectorAll('.ms-post:first-of-type .ms-attachment')];return a.length===6&&a.slice(0,5).every(i=>!i.dataset.hit&&i.querySelector('.ms-type').textContent==='图片')&&a[5].dataset.hit==='name'&&a[5].querySelector('.ms-type').textContent.includes('视频')})()`));
    // A screenshot is allowed only on the newly generated synthetic account, never in live mode.
    if(process.env.PI_SCRATCH_DIR){
      const {writeFile}=await import('node:fs/promises');const {join}=await import('node:path');
      const shot=await send('Page.captureScreenshot',{format:'png'});
      await writeFile(join(process.env.PI_SCRATCH_DIR,'message-search-synthetic.png'),Buffer.from(shot.data,'base64'));
    }
    const layout=await read(`(()=>{const rows=[...document.querySelectorAll('.ms-post:first-of-type .ms-line')];
      return rows.length===2&&rows.every(r=>r.children.length===3&&r.getBoundingClientRect().height>=90)&&
        [...document.querySelectorAll('.ms-post')].every(p=>p.querySelector('header time').getBoundingClientRect().left>p.querySelector('header strong').getBoundingClientRect().left)})()`);
    check(layout);passed('Telegram-style header and full two-row album');
    await set('caption','匹配位置');await assert('caption selects one whole album, no file outlines',s=>s.matched===1&&s.attached===6&&s.edges===0&&s.captions===1);
    await set('filename','匹配位置');await assert('filename expands all references without caption marks',s=>s.matched===3&&s.captions===0&&s.edges===3);
    await set('image','附件类型');await assert('video name does not match image-only filter',s=>!s.matched&&!s.shown);
    await set('video','附件类型');await assert('video filter keeps sibling images',s=>s.matched===3&&s.attached===8);
    await click(button('重置筛选','.ms-tools'));
    await until(()=>read(`${q('.ms-caption mark')}!==null`));
    await assert('reset fields',s=>s.captions===1&&s.edges===3);
    await set('日落 旅行');await assert('multi-term AND across two names in one post',s=>s.matched===1&&s.attached===6&&s.edges===2);
    await set('skY%_');await assert('fullwidth case and literal punctuation',s=>s.matched===3&&s.edges===3&&s.files===3&&s.refs===2);
    await set('文');await assert('single Chinese character',s=>s.matched===3&&s.captions===1);
    await set('旅行');await assert('media hit, no caption attached',s=>s.matched===3&&s.captions===0);
    setStage('block matching video across all groups and restore');
    await click(q('.ms-attachment[data-hit=name] [aria-haspopup=menu]'));
    await click(`Array.from(document.querySelectorAll('.cg-menu-item')).find(b=>b.textContent.includes('屏蔽此媒体 ID'))`);
    await waitFor(`${q('.ms-total')}?.dataset.count==='0'`);
    await click(`Array.from(document.querySelectorAll('.ms-tools button')).find(b=>b.textContent.includes('已屏蔽'))`);
    await click(button('解除屏蔽','.ms-tools dialog'));await waitFor(`${q('.ms-total')}?.dataset.count==='3'`);passed('block matching video across all groups and restore');
    setStage('download visible and enabled');await click(q('.ms-download-hit'));
    setStage('download returned an explicit guard error');await waitFor(`${q('.ms-notice')}?.textContent.includes('下载失败')`);
    const reason=await read(`(()=>{const s=${q('.ms-notice')}.textContent;return /平台等待/.test(s)?'cooling':/权限核验/.test(s)?'access':/账号|授权/.test(s)?'account':/连接/.test(s)?'connection':'other'})()`);
    console.log('GUARD',reason);setStage('native account cooldown or denied access guard');
    check(['cooling','access'].includes(reason)&&await read(`${q('.ms-total')}.dataset.count==='3'`));passed('native guarded download, search intact');
    await set('分页');await assert('24 posts per page',s=>s.matched===27&&s.shown===24&&s.more);
  }
  if((await inspect()).more){
    setStage('automatic search prefetch before reaching bottom');
    const position=await read(`(()=>{const pane=document.querySelector('main.desk-pane');
      if([...document.querySelectorAll('.ms-results button')].some(b=>b.textContent.includes('加载更多')))return false;
      window.pageProbe={clicks:0,reloads:0};document.addEventListener('click',()=>window.pageProbe.clicks++,{capture:true,once:true});
      window.addEventListener('catalog-committed',()=>window.pageProbe.reloads++);
      pane.scrollTop=pane.scrollHeight-pane.clientHeight*4;
      window.searchAnchor=[...pane.querySelectorAll('.ms-post')].find(p=>p.getBoundingClientRect().bottom>pane.getBoundingClientRect().top+20);
      return {offset:pane.scrollTop,anchor:window.searchAnchor.getBoundingClientRect().top,ahead:Math.floor((pane.scrollHeight-pane.scrollTop)/pane.clientHeight)-1}})()`);
    check(position.offset>0&&position.ahead>=2);
    const diag=await until(()=>read(`(()=>{const size=document.querySelectorAll('.ms-post').length;const failure=!!document.querySelector('.ms-results [role=alert]');return size>24||failure?{...window.pageProbe,size,failure,offset:document.querySelector('main.desk-pane').scrollTop,anchor:window.searchAnchor.getBoundingClientRect().top,retained:window.searchAnchor.isConnected}:null})()`),20000);
    console.log('NEXT',JSON.stringify({...diag,delta:diag.offset-position.offset,shift:diag.anchor-position.anchor}));
    check(diag.clicks===0&&diag.size>24&&!diag.failure&&diag.retained&&Math.abs(diag.offset-position.offset)<=1&&Math.abs(diag.anchor-position.anchor)<=1);
    await assert('automatic next page in time order, no clicks or scroll jump',s=>s.newest&&s.shown===Math.min(s.matched,48)&&s.covered);
    if(synthetic)check(await read(`new Set([...document.querySelectorAll('.ms-name')].map(n=>n.textContent)).size===27&&!document.querySelector('.ms-results .search-tail')`));
  }
  await set('oldest','消息时间顺序');await assert('oldest-first',s=>s.oldest&&s.matched>0&&s.covered);
  await set('newest','消息时间顺序');await assert('newest-first',s=>s.newest&&s.matched>0);
  await set('TGD-ZERO-RESULT-72b08433-☁');await assert('empty search',s=>s.shown===0&&s.matched===0);
  await set('中文');await assert('restore results',s=>s.newest&&s.matched===initial.matched);
  setStage('open download center and return without losing keyword');await click(queue);
  await waitFor(`${q('#queue-title')}?.checkVisibility()&&${q('#queue-title')}.textContent==='下载中心'`);
  await click(button('消息链接','.qc-tabs'));await waitFor(`${q('.links textarea')}?.checkVisibility()`);
  check(await read(`!${input}&&!${q('.ms-post')}&&${queue}.ariaCurrent==='page'`));
  await click(search);await waitFor(`${input}?.value==='中文'`);
  await assert('download center, link form, back to search',s=>s.matched===initial.matched&&s.newest);
  const realPlayback=!synthetic&&process.argv.includes('--verify-search-playback');
  if(synthetic||realPlayback){
    const main=q('main.desk-pane'),player=q('.fp-root'),close=q('.fp-btn-close');
    const video=synthetic?q('.ms-attachment[data-hit=name] .ms-open'):
      `Array.from(document.querySelectorAll('.ms-open[aria-label^="播放视频"]')).find(el=>el.closest('.ms-post').querySelector('.ms-download'))`;
    setStage('explicit video click in search');
    await waitFor(video);
    check(await read(`(()=>{const el=${video};el.scrollIntoView({block:'center'});window.choice=el.closest('.ms-attachment');window.exactSlot=window.choice.dataset.slot;return !!window.exactSlot})()`));
    const y=await read(`${main}.scrollTop`);
    setStage('click exact video face');await click(video);
    setStage('search player or explicit permission message');
    const opened=await until(()=>read(`(${player}?.dataset.kind==='video'?'video':${q('.ms-notice')}?.textContent.includes('不可播放')?'guard':null)`));
    check(await read(`${search}.ariaCurrent==='page'`));
    if(opened==='guard'){
      check(synthetic);passed('synthetic account with platform wait cannot start a remote stream');
    }else{
    if(realPlayback){
      setStage('real search video clock and pause');
      const clock=`Number(${q('.fp-seek')}?.value)`;
      const state=await until(()=>read(`(${clock}>0.25?'playing':${q('.fp-error')}?'error':null)`),45000);
      check(state==='playing');await click(q('.fp-btn-primary[aria-label="暂停"]'));
      await waitFor(`${player}.dataset.paused==='true'`);
      const paused=await read(clock);await new Promise(r=>setTimeout(r,450));
      check(Math.abs(await read(clock)-paused)<.3&&await read(`!!document.querySelector('.fp-mpv[data-active=true],.fp-video[data-visible=true]')&&!${q('.fp-error')}`));
      passed('real desktop video clock advanced and paused in search');
    }else{
      setStage('native access error during synthetic platform wait');
      await waitFor(q('.fp-error'));passed('explicit search play reaches native access guard, stays in search');
    }
    setStage('close search viewer and retain results');await click(close);await waitFor(`!${player}`);
    check(await read(`window.choice.isConnected&&${input}.value==='中文'&&Math.abs(${main}.scrollTop-${y})<2&&${search}.ariaCurrent==='page'`));
    passed('player closes without remount or scroll drift');
    }
    if(realPlayback){
      setStage('open photo viewer from search');const photo=q('.ms-open[aria-label^="查看图片"]');
      if(await read(`!!${photo}`)){
        await click(photo);await until(()=>read(`!!(${q('.fp-image')}?.naturalWidth>0&&${player}?.dataset.kind==='image')`),45000);
        await click(close);await waitFor(`!${player}`);passed('real desktop photo decoded in viewer');
      }
    }
    setStage('locate exact video member in the group timeline');
    if(synthetic)await click(button('定位原群','.ms-post'));
    else{
      await click(`window.choice.querySelector('[aria-haspopup=menu]')`);
      await click(`Array.from(document.querySelectorAll('.cg-menu-item')).find(b=>b.textContent.includes('定位到原群'))`);
    }
    const located=q('.group-feed .candidate-slot[data-located=true]');
    await waitFor(located);
    const result=await read(`(()=>{const el=${located},r=el.getBoundingClientRect(),box=${main}.getBoundingClientRect();
      const [peer,message,item]=JSON.parse(window.exactSlot),rows=[...document.querySelectorAll('.group-feed .candidate-slot')];
      return {exact:JSON.parse(el.dataset.key)[0]===peer&&el.dataset.message===String(message)&&el.dataset.item===String(item),
        unique:rows.filter(s=>s.dataset.message===String(message)&&s.dataset.item===String(item)).length===1,
        visible:r.bottom>box.top&&r.top<box.bottom,centered:Math.abs(r.top+r.height/2-box.top-box.height/2)<4,
        context:rows.indexOf(el)===60&&rows.length>=120,highlight:getComputedStyle(el.querySelector('.candidate')).outlineWidth==='3px',
        noCopy:!document.querySelector('[aria-label="已定位资源"]')&&document.querySelectorAll('[data-located]').length===1}})()`);
    console.log('LOCATE',JSON.stringify(result));
    check(result.exact&&result.unique&&result.visible&&result.highlight&&result.noCopy&&(!synthetic||result.centered&&result.context));
    check(await read(`!${input}&&${home}.ariaCurrent==='page'&&${q('.group-column')}.checkVisibility()`));passed('exact video member in original feed, no duplicate card');
    await waitFor(`!${located}`);passed('group highlight clears automatically');
    await click(search);await waitFor(`${input}?.value==='中文'&&!!${q('.ms-post')}`);
    await read('delete window.choice;delete window.exactSlot;true');
  }
  if(synthetic){
    await click(q('.ms-input [aria-label="清空搜索"]'));await waitFor(`!${q('.ms-post')}&&!!${q('.ms-empty')}`);
    check(await read(`${search}.ariaCurrent==='page'&&!${q('.group-column')}.checkVisibility()`));passed('return from workbench, clear results without leaving search');
  }
}
