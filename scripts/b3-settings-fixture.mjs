// Installed before the real index entry. Only the native bridge is synthetic.
export default function install(base) {
  base();
  const ipc=window.__TAURI_INTERNALS__, fallback=ipc.invoke;
  const {violations}=window.trackingProbe;
  const {trace,counts,writes}=window.hostProbe={trace:[],counts:{},writes:[],violations};
  document.addEventListener('securitypolicyviolation',e=>violations.push(`CSP:${e.effectiveDirective}:${e.blockedURI.split(':')[0]}`));
  const account='210', proxy='127.0.0.1:1', generation=7, A='-211', B='-212';
  const groups=[A,B,'-213'].map((peer,i)=>({peer,removed:i===2,subscribed:i===0,grantRevision:i===0?3:0,
    permission:'allowed',revision:1,trackedAt:1,pinned:false,pending:false,unread:0,resources:0,
    dialog:{id:peer,title:`Fixture_${'ABC'[i]}`,kind:'supergroup',archived:false,favorite:false,protected:false}}));
  const key='synthetic-native';
  const store=JSON.parse(sessionStorage.getItem(key))??{
    global:'mark',override:null,idle:{mode:'auto',kib:512},
    discovery:{generation,globalRevision:1,global:{mode:'media',quality:'original',minBytes:null,maxBytes:null,
      minSeconds:null,maxSeconds:null,minHeight:null,include:[],exclude:[],directory:''},
      groups:[{peer:A,grantRevision:3,revision:4,baseline:100,watermark:100,cursor:null,paused:true,indexPaused:false,
        rules:null,replacement:false,candidates:0}]}};
  const save=event=>{writes.push(event);trace.push(event);sessionStorage.setItem(key,JSON.stringify(store))};
  ipc.invoke=async(cmd,args={})=>{
    if(cmd==='network_totals')return [0,0];
    counts[cmd]=(counts[cmd]??0)+1;
    const {peer,policy,write,request:r}=args, d=store.discovery, g=d.groups[0];
    switch(cmd){
      case 'desktop_version': case 'pick_root': case 'volume_settings': case 'queue_action': case 'download_quota':
      case 'bot_control': case 'web_control': case 'media_groups': case 'media_page': return fallback(cmd,args);
      case 'login_state': return {user:account,proxy,pending:false};
      case 'list_groups': if(args.proxy===proxy&&counts[cmd]===1)return {groups:structuredClone(groups.map(g=>g.dialog)),me:{title:'Fixture'}};break;
      case 'tracking_list': if(args.account===account)return structuredClone({generation,groups});break;
      case 'idle_dispatch': if(args.account===account&&args.generation===generation&&['stop','activity'].includes(args.signal))
        return {idle:false,queued:0,running:0,cooling:false};break;
      case 'preview_usage': if(args.account===account&&args.root==='T1-sandbox')
        return {directory:'fixture-cache',total:0,common:0,warning:false,blocked:false,rows:[]};break;
      case 'idle_limit': return structuredClone(store.idle);
      case 'set_idle_limit': if(args.limit?.mode==='off'&&args.limit.kib===512){
        store.idle=structuredClone(args.limit);save('idle:off');return structuredClone(store.idle);
      }break;
      case 'sharing_policy': {
        if(args.account!==account||![null,A,B].includes(peer))break;
        if(write===true&&peer===null&&policy==='review'){store.global=policy;save('share:global:review')}
        else if(write===true&&peer===B&&policy==='mark'){store.override=policy;save('share:B:mark')}
        else if(write!==false||policy!==null)break;
        const override=peer===B?store.override:null;
        return {global:store.global,override,effective:override??store.global,source:override?'group':'global'};
      }
      case 'discovery_state': if(args.account===account)return structuredClone(d);break;
      case 'discovery_control':
        if(args.proxy!==proxy||r?.account!==account||r.generation!==generation)break;
        if(r.action==='global'&&r.revision===1&&r.peer==null&&r.rules?.mode==='video'){
          d.global=structuredClone(r.rules);d.globalRevision++;save('subscription:global:video');
        }else if(r.action==='pauseIndex'&&r.peer===A&&r.grantRevision===3&&r.revision===4){
          g.indexPaused=true;g.revision++;save('index:A:pause');
        }else break;
        return structuredClone(d);
    }
    violations.push(`blocked:${cmd}`);throw Error('unexpected bridge request');
  };
}

export async function exercise(revisit){
  const probe=window.hostProbe,{trace,writes,violations}=probe;
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const find=(s,text)=>[...document.querySelectorAll(s)].find(e=>e.checkVisibility()&&(!text||e.innerText.trim()===text));
  const wait=async(fn,label)=>{
    for(let i=0;i<125;i++){const v=fn();if(v)return v;await sleep(40)}
    throw Error(label);
  };
  async function act(selector,text,value){
    const label=text||selector;
    const e=await wait(()=>{const el=find(selector,text);return el&&!el.matches(':disabled')&&el},label);
    e.scrollIntoView({block:'center',behavior:'instant'});
    await sleep(40);
    const rect=e.getBoundingClientRect(),clientX=rect.x+rect.width/2,clientY=rect.y+rect.height/2;
    if(!e.contains(document.elementFromPoint(clientX,clientY)))throw Error(`occluded:${label}`);
    trace.push(`${label}${value?':'+value:''}`);
    if(value==='right')e.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX,clientY}));
    else if(value){
      if(![...e.options].some(o=>o.value===value&&!o.disabled))throw Error(`option:${label}`);
      e.value=value;e.dispatchEvent(new Event('change',{bubbles:true}));
    }else e.click();
    await sleep(50);
  }
  const tab=text=>act('.settings-top button',text);
  const share='.sharing-settings',global=`${share} > label select`,group='.sharing-group label:first-child select',local='.sharing-group label:nth-child(2) select';
  const checkShare=async(peer,base,override)=>{
    const expected=(override||base)==='mark'?'继续下载并标记':'进入待确认列表';
    await wait(()=>find(group)?.value===peer&&find(global)?.value===base&&find(local)?.value===override&&
      find('.sharing-effective')?.innerText.includes(expected+' · '+(override?'本群设置':'继承全局')),`policy:${peer}`);
    if([...find(group).options].map(o=>o.value).join()!=='-211,-212')throw Error('group scope');
    trace.push(`${peer}:${expected}:${override?'override':'inherit'}`);
  };
  try{
    await wait(()=>find('.group-open[title="Fixture_B"]')&&probe.counts.list_groups,'workspace');
    if(!revisit){
      await act('.group-open[title="Fixture_B"]',null,'right');
      await act('[role=menuitem]','开启订阅下载');
      await wait(()=>find('.grant-dialog bdi','Fixture_B'),'grant target');
      await act('.grant-mode select',null,'image');
      await act('.grant-dialog summary','本群详细规则');
      await wait(()=>find('.grant-dialog select[name=mode]')?.value==='image','group rule');
      await act('.grant-dialog button','取消');
    }
    await act('nav button[aria-label="设置"]');await tab('下载规则');
    await wait(()=>find('.ds-group bdi','Fixture_A')&&find('.ds-group button','恢复订阅'),'paused A');
    await act('.discovery summary','全局下载规则');
    const mode='.discovery select[name=mode]';
    await wait(()=>find(mode)?.value===(revisit?'video':'media'),'global mode');
    if(!revisit){
      await act(mode,null,'video');await act('.discovery button','保存全局规则');
      await wait(()=>find('.discovery [role=status]','全局规则已保存。'),'global saved');
      await act('.ds-group button','暂停索引');
    }
    await wait(()=>find('.ds-group button','恢复索引')&&find('.ds-group button','恢复订阅'),'A index paused');
    trace.push('A:subscription paused,index paused;global video');
    await act('.discovery summary','全局下载规则');
    if(!revisit){await checkShare('-211','mark','');await act(global,null,'review')}
    await checkShare('-211','review','');await act(group,null,'-212');
    if(!revisit){await checkShare('-212','review','');await act(local,null,'mark')}
    await checkShare('-212','review','mark');
    await tab('媒体目录');
    const selected=label=>find('.photo-settings button[aria-pressed=true]',label);
    if(!revisit){await wait(()=>selected('高清'),'default hd');await act('.photo-settings button','均衡')}
    await wait(()=>selected('均衡')&&JSON.parse(localStorage.getItem('photo-preview-v1'))?.mode==='balanced','balanced');
    trace.push('photo:balanced');await tab('传输与额度');
    if(!revisit){
      await wait(()=>find('.idle-limit select')?.value==='auto','default idle');
      await act('.idle-limit select',null,'off');await act('.idle-limit button','保存闲时设置');
      await wait(()=>find('.idle-limit [role=status]','已保存'),'idle saved');
    }
    await wait(()=>find('.idle-limit select')?.value==='off','idle off');trace.push('idle:off confirmed');
    await sleep(300);
    const expected=revisit?[]:['subscription:global:video','index:A:pause','share:global:review','share:B:mark','idle:off'];
    if(writes.join()!==expected.join())violations.push('unexpected writes');
    if(find('[role=alert]'))violations.push('visible alert');
  }catch(e){violations.push(e.name==='Error'?e.message:e.name)}
  return probe;
}
