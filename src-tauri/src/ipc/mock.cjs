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
  if(mode==='expired')return emit(f.id,'error','unauthorized');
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
    const a=f.request.args;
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
      if(mode==='batchQuota')return emit(f.id,'result',reply(a.message_id));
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
      if(f.id===1)return;
      if(f.id!==2)process.exit(21);
      emit(2,'progress',{bytes:7});
      emit(1,'progress',{bytes:3});
      if(mode==='pairCancel')return;
      emit(2,'result',22);
      return emit(1,'result',11);
    }
    if(f.request.op==='cancel' && f.request.args.target===1){
      emit(1,'error','cancelled');
      emit(2,'result',22);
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
