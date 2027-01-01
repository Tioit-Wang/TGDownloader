// Serialized before main.tsx. Only native IPC and elapsed wall/monotonic time are synthetic.
export default function installRemoved(installWorkspace) {
  installWorkspace();
  const native = window.__TAURI_INTERNALS__, base = native.invoke;
  const account='710', root='visit-sandbox', proxy='127.0.0.1:1', generation=7, revision=3, rootEpoch=4;
  const tracked='-711', removed='-712', name='same-file.mp4';
  const groups=[tracked,removed].map((peer,i)=>({peer,revision,rootEpoch,grantRevision:8,removed:!!i,
    permission:'allowed',subscribed:false,pinned:false,pending:false,trackedAt:1,visited:0,unread:0,resources:1,latest:1,
    dialog:{id:peer,title:i?'Fixture_R':'Fixture_T',kind:'supergroup',protected:false,favorite:false,archived:false,username:null}}));
  const snapshot=()=>structuredClone({generation,groups});
  const video=(peer,id)=>{
    const media_id=`document:${id}`;
    return {peer,message_id:id,media_id,kind:'video',name:id<=20?name:`new-${id}.mp4`,line:1,size:4096,
      duration:30,width:1280,height:720,date:1700000000+id,
      catalog:{category:'video',item:0,version:media_id,versions:1,remote:'normal',local:'none',sources:[]}};
  };
  const receipts=groups.map(({peer},i)=>({peer,id:701+i,message:10+i*10,media_id:`document:${10+i*10}`,
    name,format:'mp4',bytes:4096,durationMs:30000,finished:1700000000+i,favorite:false}));
  const index={[tracked]:[video(tracked,10)],[removed]:[video(removed,20)]};
  const page=peer=>{
    const rows=index[peer].map((r,i)=>({...r,line:i+1}));
    return structuredClone({root,rows,count:rows.length,bytes:rows.length*4096,newest:rows[0].message_id,next:null,anchor:null,gaps:[]});
  };
  const auth=Promise.withResolvers(), covers=Promise.withResolvers();
  const coverTokens=new Set();
  const image=document.createElement('canvas').toDataURL('image/jpeg');
  const now=performance.now.bind(performance), wall=Date.now;
  let offset=0, visit, authorized=false;
  performance.now=()=>now()+offset;
  Date.now=()=>wall()+offset;
  const p=window.probe={phase:'boot',trace:[],errors:window.trackingProbe.violations,opens:0,closes:0,heads:0,
    held:0,released:0,ticks:0,remote:0,tracking:0,subscription:0,queue:0,queries:[],library:[],
    advance(){offset+=65000;},authorize:auth.resolve,release:covers.resolve};
  const log=s=>p.trace.push(`${p.phase}:${s}`);
  const fail=s=>{p.errors.push(`${p.phase}:${s}`);throw Error('blocked synthetic IPC');};
  native.invoke=async(cmd,raw={})=>{
    if(cmd==='network_totals')return [0,0];
    const a=JSON.parse(JSON.stringify(raw)), {request:r,query:q,filter:f}=a;
    const peer=a.group??a.peer, R=peer===removed;
    const check=(ok,label=cmd)=>{if(!ok)fail(label);};
    switch(cmd){
      case 'plugin:event|listen':return 1;
      case 'plugin:event|unlisten':return;
      case 'sync_center':
        check(a.account===account&&a.root===root&&a.generation===generation&&a.action==='snapshot'&&peer===null);
        return {account,generation,sequence:1,paused:false,groups:[],downloadBps:0,playbackBps:0,backgroundBps:0};
      case 'cadence_focus':
        check(a.account===account&&a.generation===generation&&(!peer||peer===tracked||(R&&a.visit===visit&&authorized)));
        return;
      case 'login_state': return {user:account,proxy,pending:false};
      case 'pick_root': check(a.restore);return {path:root,free:100e9};
      case 'list_groups': check(p.phase==='boot');return {groups:structuredClone(groups.map(g=>g.dialog)),me:{title:'Fixture'}};
      case 'tracking_list': check(a.account===account);return snapshot();
      case 'idle_dispatch':
        check(a.account===account&&a.generation===generation&&['activity','stop','tick'].includes(a.signal));
        if(a.signal==='tick')p.ticks++;
        return {idle:a.signal==='tick',queued:0,running:0,cooling:false};
      case 'tracking_manage':
        if(peer===tracked&&a.action?.kind==='visit'&&p.phase==='leave')return snapshot();
        if(a.action?.kind==='visit')return fail('unexpected-manage-visit');
        p.tracking++;return fail('tracking-write');
      case 'tracking_visit':
        check(r?.account===account&&r.root===root&&r.peer===removed&&r.generation===generation&&r.revision===revision&&
          r.rootEpoch===rootEpoch&&a.proxy===proxy&&typeof r.open==='boolean','visit-scope');
        if(r.open){
          check(p.phase==='open'&&!p.opens&&/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(r.visit),'visit-uuid');
          visit=r.visit;p.opens++;log('open:g7:r3:e4:uuid');await auth.promise;authorized=true;log('authorized');
        }else{
          check(p.phase==='leave'&&visit&&r.visit===visit&&!p.closes,'close-same-visit');
          authorized=false;p.closes++;log('close:same-uuid');
        }
        return;
      case 'catalog_preferences': return a.settings??{category:peer?'media':'all',sort:'newest',filenameOnly:false,alwaysMedia:false};
      case 'catalog_feed':
        check(a.account===account&&a.root===root&&index[peer]&&!a.after);
        log(`feed:${R?'R':'T'}:${index[peer][0].message_id}`);return page(peer);
      case 'preview_cache':
        check(a.value==null,'cache-write');return a.key.peer==='local'?image:null;
      case 'cancel_covers':
        check(coverTokens.delete(a.token),'unknown-cover-token');log('cover:cancelled');return;
      case 'cadence_head': case 'preview_links': case 'media_covers': {
        const head=cmd!=='media_covers';
        if(R){
          p.remote++;log(`${head?'head':'cover'}:${a.visit===visit?'same':'other'}:${a.before??'start'}`);
          check(['open','refresh'].includes(p.phase)&&authorized&&a.visit===visit&&!a.idle&&a.proxy===proxy,'unauthorized-'+cmd);
          if(head){
            check(cmd==='cadence_head'&&a.force===(p.phase==='refresh')&&p.heads===(p.phase==='open'?0:1),'extra-head');
            index[peer].unshift(video(peer,20+(++p.heads)));
          }else{
            check(a.choices.length&&a.choices.every(c=>index[peer].some(row=>row.media_id===c.media_id)),'cover-identity');
            check(a.stream&&a.token&&a.token!==visit&&!coverTokens.has(a.token),'cover-token');coverTokens.add(a.token);
            p.held++;await covers.promise;p.released++;log('late-cover-resolved');
            return a.choices.map(()=>image.split(',')[1]);
          }
        }else{
          check(peer===tracked&&!a.visit&&['idle','leave','late'].includes(p.phase),'wrong-target-'+cmd);
          log(`T:${cmd}:${a.idle?'idle':'active'}`);
        }
        return head?page(peer):a.choices.map(()=>null);
      }
      case 'catalog_search': {
        check(p.phase==='search'&&a.account===account&&a.root===root&&!q.peer&&q.text===name&&q.after==null&&
          q.includeRemoved===(p.queries.length===1),'search-scope');
        const rows=groups.filter(g=>!g.removed||q.includeRemoved).map((g,i)=>{
          const row=index[g.peer][0];
          return {...row,line:i+1,localId:receipts[i].id,sourceTitle:g.dialog.title,removed:g.removed,
            catalog:{...row.catalog,local:'available',sources:[row.media_id]}};
        });
        const n=rows.length;p.queries.push(n);log(`include=${q.includeRemoved}:first-page:${n}`);
        return {rows,counts:{all:n,video:n,media:n},matched:n,after:null,complete:true,total:n};
      }
      case 'media_groups': return receipts.map(({peer})=>({peer,count:1}));
      case 'media_page': {
        if(f.favorites)return {rows:[],more:false};
        check(f.workspaceScope===JSON.stringify([account,root])&&!f.peer&&[name,''].includes(f.query));
        if(f.coverId)return {rows:receipts.filter(r=>r.id===f.coverId).map(r=>({...r,coverKey:String(r.id).padStart(64,'0')})),more:false};
        const rows=receipts.filter(r=>r.name.includes(f.query));
        if(f.query){p.library.push(rows.length);log(`same-file:${rows.length}`);}
        return {rows:structuredClone(rows),more:false};
      }
      case 'tracking_grant':case 'subscriptions':case 'subscription_action':p.subscription++;return fail(cmd);
      case 'queue_action':if(a.action!=='list'){p.queue++;return fail(cmd);}break;
      case 'desktop_version':case 'volume_settings':case 'bot_control':case 'web_control':case 'download_quota':break;
      default:
        if(/queue|download/.test(cmd))p.queue++;
        if(/tracking/.test(cmd))p.tracking++;
        if(/subscription/.test(cmd))p.subscription++;
        return fail(cmd);
    }
    return base(cmd,a);
  };
}
