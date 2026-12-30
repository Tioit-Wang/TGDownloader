// Offline fixture. Do not complete any transfer until the same process has
// seen four downloads, a video read and a separate metadata request.
let epoch, last = 0, video, metadata, finished = false;
const jobs = [];
function emit(id,event,data) { console.log(JSON.stringify({v:2,epoch,id,event,data})); }
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const f=JSON.parse(line);
 if(!epoch){
  epoch=f.epoch;
  return emit(0,'ready',{version:'0.7.0',max_bytes:f.max_bytes,capabilities:f.require,identity:{id:f.expected_user_id},binding:f.expected_binding});
 }
 if(f.epoch!==epoch||f.id<=last)process.exit(11);
 last=f.id;
 const {op,args}=f.request;
 if(op==='playback_cap')return emit(f.id,'result',args.bytes_per_second);
 if(op==='status')return emit(f.id,'result',{pid:process.pid});
 if(op==='cancel'&&finished&&args.target===jobs[1]){
  emit(jobs[1],'error','cancelled');
  emit(f.id,'result',{accepted:true});
  return;
 }
 if(finished)process.exit(12);
 if(op==='download')jobs.push(f.id);
 else if(args.method==='video_part')video=f.id;
 else if(args.method==='dialogs')metadata=f.id;
 else process.exit(13);
 if(jobs.length===4&&video&&metadata){
  finished=true;
  for(let n=0;n<96;n++)emit(jobs[0],'progress',{bytes:n});
  emit(jobs[3],'result',4);
  emit(metadata,'result',{items:[],total:0,next:null});
  emit(video,'result',{data:'AQID'});
  emit(jobs[2],'result',3);
  emit(jobs[0],'result',1);
 }
});
