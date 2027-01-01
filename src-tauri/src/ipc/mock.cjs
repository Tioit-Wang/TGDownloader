// Offline fixture compiled into Rust tests only.
const mode = process.argv[1];
let epoch;
const inflight=[];
let watchdog;
function gather(frame,count){
  if(!inflight.length)watchdog=setTimeout(()=>process.exit(30),5000);
  inflight.push(frame);
  if(inflight.length<count)return false;
  clearTimeout(watchdog);
  return true;
}
function emit(id,event,data) {
  console.log(JSON.stringify({v:2,epoch,id,event,data}));
}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const f=JSON.parse(line);
  if(!epoch){
    epoch=mode==='epoch'?'wrong':f.epoch;
    emit(0,'ready',{version:mode==='version'?'0.6.0':'0.7.0',max_bytes:1048576,
      capabilities:mode==='caps'?[]:mode==='unpaced'?f.require.filter(c=>c!=='byte_pacing_v1'):mode.startsWith('missing:')?f.require.filter(c=>c!==mode.slice(8)):f.require,identity:{id:mode==='identity'?'43':'42'},
      binding:mode==='binding'?'b'.repeat(64):'a'.repeat(64)});
    return;
  }
  if(mode.startsWith('target-dialog-')){
    const {op,args}=f.request;
    if(op==='status')return emit(f.id,'result',{cooldown_ms:65000,requests:inflight.length});
    if(op!=='read')process.exit(50);
    inflight.push(args.method);
    const row={id:'-7',kind:'group',protected:false};
    if(args.method==='dialogs'&&mode==='target-dialog-fallback')return emit(f.id,'result',{items:[row],next:null,total:1});
    if(args.method!=='cover_dialog'||args.peer!=='-7')process.exit(51);
    if(mode==='target-dialog-fallback')return emit(f.id,'result',null);
    if(mode==='target-dialog-wait')return emit(f.id,'error','transport_flood');
    if(mode==='target-dialog-wrong')row.id='-8';
    if(mode==='target-dialog-restricted')row.protected=true;
    return emit(f.id,'result',row);
  }
  if(mode==='cover-pipeline'){
    const {op,args:a}=f.request;
    if(op==='status')return emit(f.id,'result',{plans:global.plans,files:inflight.length});
    if(op!=='read'||a.peer!=='-7')process.exit(41);
    if(a.method==='cover_batch'&&a.ids.length===32&&!global.plans){
      global.plans=1;global.batch=f.id;
      return emit(f.id,'result',{batch:f.id,count:a.ids.length});
    }
    if(a.method!=='media_cover'||a.batch!==global.batch||!a.small)process.exit(42);
    inflight.push(f);
    const deliver=m=>emit(m.id,'result',{slot:m.request.args.message_id});
    if(a.message_id!==1)deliver(f);
    if(inflight.length===32)deliver(inflight.find(m=>m.request.args.message_id===1));
    return;
  }
  if(mode==='playback'){
    const {op,args}=f.request;
    if(op==='status')return emit(f.id,'result',{pid:process.pid,caps:global.caps??[]});
    if(op==='download'){
      if(global.caps?.length!==1)process.exit(34);
      if(gather(f,2))watchdog=setTimeout(()=>process.exit(35),5000);
      return;
    }
    if(op==='cancel'&&inflight[1]?.id===args.target){global.cancel=f.id;return;}
    if(op!=='playback_cap')process.exit(36);
    const caps=global.caps??=[];
    caps.push(args.bytes_per_second);
    if(caps.length>1)emit(inflight[0].id,'progress',{bytes:caps.length});
    if(caps.length===4){
      clearTimeout(watchdog);
      emit(inflight[1].id,'error','cancelled');
      emit(inflight[0].id,'result',11);
      emit(global.cancel,'result',true);
    }
    return emit(f.id,'result',args.bytes_per_second);
  }
  if(mode==='discovery-hints'){
    if(f.request.op!=='discovery_hints'||Object.keys(f.request).length!==1)process.exit(37);
    const peers=global.drained?[]:['-7','-8','-7'];global.drained=true;
    return emit(f.id,'result',peers);
  }
  if(f.request.op==='playback_cap')return emit(f.id,'result',mode==='badCap'?-1:f.request.args.bytes_per_second);
  if(mode==='expired')return emit(f.id,'error','unauthorized');
  if(mode==='disk_space_low'||mode==='disk_space_unknown')return emit(f.id,'error',mode);
  if(mode.startsWith('counts-')){
    if(f.request.op==='status')return emit(f.id,'result',{cooldown_ms:65000,requests:inflight.length});
    const a=f.request.args;
    if(f.request.op!=='read'||a.method!=='catalog_counts'||a.peer!=='-7'||Object.keys(a).length!==2)process.exit(33);
    inflight.push(f.id);
    if(mode==='counts-wait')return emit(f.id,'error','flood_wait');
    if(mode==='counts-offline')return emit(f.id,'error','network');
    if(mode==='counts-denied')return emit(f.id,'error','channel_private');
    return emit(f.id,'result',{peer:mode==='counts-wrong'?'-8':'-7',estimate:mode==='counts-null'?null:200});
  }
  if(mode==='coverWave'){
    if(f.request.op==='status')return emit(f.id,'result',{pid:process.pid});
    if(f.request.op!=='read'||f.request.args.method!=='media_cover')process.exit(32);
    if(!gather(f,4))return;
    for(const item of inflight.reverse())emit(item.id,'result',{n:item.request.args.message_id,peak:inflight.length,pid:process.pid});
    return;
  }
  if(mode==='four'||mode==='fourCancel'){
    if(f.request.op==='status')return emit(f.id,'result',true);
    if(f.request.op==='download'){
      if(!gather(f,4))return;
      if(mode==='fourCancel'){
        watchdog=setTimeout(()=>process.exit(31),5000);
        return;
      }
    }else if(f.request.op==='cancel'&&mode==='fourCancel'&&inflight.length===4&&f.request.args.target===inflight[2].id){
      clearTimeout(watchdog);
    }else process.exit(32);
    for(let i=3;i>=0;i--){
      const {id,request}=inflight[i];
      emit(id,'progress',{bytes:i+1});
      if(id===f.request.args.target)emit(id,'error','cancelled');
      else emit(id,'result',request.args.size);
    }
    if(f.request.op==='cancel')emit(f.id,'result',true);
    return;
  }
  if(mode.startsWith('batch')){
    if(mode.startsWith('batchProof:')&&f.request.op==='download'){
      const {delivery_token,proof_only,item}=f.request.args;
      if(!item||!delivery_token)return emit(f.id,'error','missing_proof');
      const kind=mode.split(':')[1];
      const token=kind.endsWith('Wrong')?'0'.repeat(64):delivery_token;
      if(proof_only){
        if(kind==='none')return emit(f.id,'result',null);
        return emit(f.id,'result',{published_v1:token,bytes:3,reused_bytes:0,sha256:require('node:crypto').createHash('sha256').update('111').digest('hex')});
      }
      if(!kind.startsWith('low'))return emit(f.id,'error','unexpected_dispatch');
      return emit(f.id,'result',{interrupted_v1:token,reason:'disk_space_low',upper:1});
    }
    if(f.request.op==='download' && f.request.args.proof_only)return emit(f.id,'result',null);
    if(f.request.op==='download' && f.request.args.item)f.request.args=f.request.args.item;
    const a=f.request.args;
    if(mode==='batchReview:flood_wait'&&f.request.op==='status')return emit(f.id,'result',{cooldown_ms:60000});
    if(mode.startsWith('batchReview:')&&a.method==='catalog_review'){
      const state=mode.split(':')[1],id=a.ids[0];
      if(['network','channel_private','flood_wait','content_protected'].includes(state))return emit(f.id,'error',state);
      const row={id,state};
      if(['present','chatProtected','itemProtected','legacyProtected','expiring','missingFlag'].includes(state)){
        row.state='present';
        row.message={id,date:100,protected:state==='itemProtected',expiring:state==='expiring',chat:{id:a.peer,protected:state==='chatProtected'},media:{kind:'photo',mime:'image/jpeg',size:3,id:`photo:${id}`}};
        if(state==='missingFlag')delete row.message.chat.protected;
        if(state==='legacyProtected'){row.message.protected=true;delete row.message.expiring;}
      }
      if(state==='wrong'){row.id++;row.state='deleted'}
      return emit(f.id,'result',{peer:a.peer,rows:[row]});
    }
    if(mode==='batchAlbum' && ['messages','album'].includes(a.method)){
      const album=[1,2].map(id=>({id,group_id:'99',date:100,protected:false,chat:{id:'-10',title:'Demo',protected:false},
        media:id===1?{kind:'photo',mime:'image/jpeg',size:3,id:'photo:1'}:{kind:'video',mime:'video/mp4',size:3,id:'document:2'}}));
      return emit(f.id,'result',a.method==='album'?album:album.filter(m=>a.ids.includes(m.id)));
    }
    if(mode==='batchMixed'&&f.request.op==='status')return emit(f.id,'result',{cooldown_ms:7210123});
    if(a.method==='resolve_chat')return emit(f.id,'result',{id:'-10',protected:false});
    if(a.method==='messages'){
      const id=a.ids[0];
      return emit(f.id,'result',[{id,date:100,protected:false,chat:{id:'-10',protected:false},media:{kind:'photo',mime:'image/jpeg',size:3,id:`photo:${id}`}}]);
    }
    if(f.request.op==='download'){
      const reply=n=>({bytes:3,reused_bytes:0,skipped:false,sha256:require('node:crypto').createHash('sha256').update(String(n).repeat(3)).digest('hex')});
      if(['batchFour','batchMixed','batchRetry','batchDisconnect'].includes(mode)){
        if(!gather(f,4))return;
        for(const {id,request} of inflight.reverse()){
          const n=request.args.message_id;
          emit(id,'progress',{bytes:1});
          const error=mode==='batchMixed'?[null,'network','media_changed','flood_wait'][n-1]:
            mode==='batchRetry'?[null,'network','rpc_timeout',null][n-1]:null;
          if(error)emit(id,'error',error);
          else emit(id,'result',reply(n));
          if(mode==='batchDisconnect')return process.stdout.end(()=>process.exit(17));
        }
        return;
      }
      if(['batchQuota','batchReview:present','batchReview:chatProtected','batchReview:itemProtected'].includes(mode))return emit(f.id,'result',reply(a.message_id));
      if(a.message_id===1){global.first=f.id;return;}
      if(!global.first)process.exit(25);
      if(mode.startsWith('batchGate:')){
        const gate=require('node:net').connect(Number(mode.split(':')[1]),'127.0.0.1');
        gate.setTimeout(15000,()=>process.exit(27));
        gate.once('data',data=>{
          if(data.toString()!=='1')process.exit(28);
          gate.end();
          emit(f.id,'result',reply(2));
          emit(global.first,'result',reply(1));
        });
        return;
      }
      emit(f.id,'result',reply(2));
      return mode==='batchLost'?emit(global.first,'error','network'):emit(global.first,'result',reply(1));
    }
    process.exit(26);
  }
  if(mode.startsWith('pair')){
    if(f.request.op==='status')return emit(f.id,'result',true);
    if(f.request.op==='download'){
      if(!gather(f,2))return;
      if(inflight.length!==2)process.exit(21);
      emit(inflight[1].id,'progress',{bytes:7});
      emit(inflight[0].id,'progress',{bytes:3});
      if(mode==='pairCancel')return;
      emit(inflight[1].id,'result',22);
      return emit(inflight[0].id,'result',11);
    }
    if(f.request.op==='cancel' && f.request.args.target===inflight[0].id){
      emit(inflight[0].id,'error','cancelled');
      emit(inflight[1].id,'result',22);
      return emit(f.id,'result',true);
    }
    process.exit(22);
  }
  if(mode.startsWith('groups')){
    if(f.request.op!=='read'||f.request.args.method!=='dialogs')process.exit(19);
    const first=f.request.args.cursor===null;
    return emit(f.id,'result',{
      items:first?[{id:'-1'}]:[{id:'-1'},{id:'-2',protected:true}],
      next:first||mode==='groups-loop'?'1:1':null,total:mode==='groups-short'?3:2
    });
  }
  if(mode==='cleanup'){
    const {op,args}=f.request;
    if(op!=='cleanup'||Object.keys(args).sort().join()!=='item,sha256'||Object.keys(args.item).sort().join()!=='media_id,message_id,path,peer,size')process.exit(20);
    return args.sha256==='a'.repeat(64)?emit(f.id,'result',true):emit(f.id,'error','sha256_mismatch');
  }
  if(mode==='flood'){
    if(f.request.op==='status')return emit(f.id,'result',{cooldown_ms:7210123});
    return emit(f.id,'error','flood_wait');
  }
  if(mode==='silent'){
    if(f.request.op==='download')return;
    if(f.request.op==='cancel'){
      emit(f.id,'result',true);
      return emit(f.request.args.target,'error','cancelled');
    }
  }
  if(mode==='hang')return;
  if(mode==='crash')process.exit(17);
  if(mode==='cancel'){
    if(f.request.op==='download' && !('method' in f.request.args))return emit(f.id,'progress',10);
    if(f.request.op==='cancel'){
      emit(f.id,'result',true);
      emit(f.request.args.target,'error','cancelled');
      emit(f.request.args.target,'result',true);
    }
    return;
  }
  if(f.request.op!=='status')process.exit(18);
  emit(mode==='id'?999:f.id,'result',true);
});
