// Replay stalled cache samples through the production native frame adapter.
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import vm from 'node:vm';
function replay(remote=true,options={}) {
  let now=0, next, status, pos=0, ahead=0, flags=1;
  const commands=[];
  const window={__TAURI_INTERNALS__:{invoke:async (cmd,args)=>{
    if(cmd==='mpv_control') commands.push([args.action,args.value]);
    if(cmd!=='mpv_frame') return;
    const buf=new ArrayBuffer(48),v=new DataView(buf);
    v.setFloat64(8,pos,true);v.setFloat64(16,300,true);v.setFloat64(24,pos+ahead,true);v.setUint32(32,flags,true);
    return buf;
  }}};
  const context=vm.createContext({window,performance:{now:()=>now},crypto,devicePixelRatio:1,setTimeout:()=>0,clearTimeout(){},requestAnimationFrame:fn=>{next=fn},cancelAnimationFrame(){}});
  for (const path of ['public/adaptive-buffer.js','public/mpv-surface.js']) if(existsSync(path))vm.runInContext(readFileSync(path,'utf8'),context);
  const canvas={dataset:{active:'true'},clientWidth:320,clientHeight:180,getContext:()=>({}),removeAttribute(){}};
  const surface=window.tgdMpv.open(canvas,{id:1,speed:1,remote,...options},s=>status=s,()=>assert.fail('unexpected fallback'));
  async function tick(seconds,cache,waiting=false){
    now+=seconds*1000; if(!waiting) pos+=seconds; ahead=cache;flags=waiting?21:1;
    if(next){const fn=next;next=null;fn()}
    await new Promise(resolve=>setImmediate(resolve));
  }
  return {tick,commands,surface,get status(){return status},window};
}
async function stalls(p){
  await p.tick(0,3);await p.tick(2,0.1);
  for(let i=0;i<2;i++){
    await p.tick(.2,0,true);await p.tick(3,0,true);
    if(!i){await p.tick(.2,2);await p.tick(2,.1)}
  }
}
const p=replay();await stalls(p);
assert(p.commands.some(([a,v])=>a==='buffer'&&v>=1),'two severe stalls must increase prefetch and recovery threshold');
console.log('PASS repeated starvation raises buffer level',p.commands);
assert.equal(p.status.adaptive.enhanced,true);
p.surface.control('skipBuffer',1);await p.tick(.2,1,true);
assert.equal(p.status.adaptive.enhanced,false);
await p.tick(.2,2);await p.tick(1,0,true);
assert.equal(p.status.adaptive.enhanced,true);
await p.tick(26,0,true);assert.equal(p.status.adaptive.enhanced,false);
const local=replay(false);await stalls(local);assert.equal(local.commands.length,0);
const single=replay();await single.tick(0,1);
for(let i=0;i<18;i++)await single.tick(1,0,true);
assert.equal(single.commands.length,0);
for(const [bitrate,expected] of [[425000,2],[47500,0],[56500,0],[110000,1]]){
  const q=replay(true,{bitrate}); q.surface.measure(115000);await q.tick(0,1);
  assert.equal(q.status.adaptive.level,expected);
}
const fast=replay(true,{bytes:30000000,throughput:140000});await fast.tick(0,2);
assert.equal(fast.status.adaptive.level,0);
fast.surface.control('speed',2);await fast.tick(1,4);
assert.equal(fast.status.adaptive.target,16);assert.equal(fast.status.adaptive.reserve,64);
await fast.tick(121,30);assert.equal(fast.status.adaptive.level,1);
await fast.tick(121,30);assert.equal(fast.status.adaptive.level,0);
const transfer=replay(true,{level:3});await transfer.tick(0,5);
assert.deepEqual(transfer.commands,[['buffer',3]]);
transfer.surface.control('seek',1);await transfer.tick(1,10);
await stalls(transfer);assert.equal(transfer.status.adaptive.level,3);
const policy=transfer.window.tgdAdaptive.policy({},()=>assert.fail('false starvation'));
const frame={position:1,duration:3,bufferedUntil:2,waiting:true,starving:true};
for(const extra of [{},{paused:true},{starving:false},{ended:true}]){
  policy.reset(); policy.sample({...frame,...extra});await transfer.tick(3,1);
  const result=policy.sample({...frame,...extra});assert(!result.enhanced);assert.equal(result.reserve,2);
}
transfer.surface.dispose();const before=transfer.commands.length;
transfer.surface.control('speed',2);await transfer.tick(1,2);assert.equal(transfer.commands.length,before);
console.log('PASS local, single stall, skip, timeout, bitrate, speed, expiry, demotion, transfer, EOF, disposal');
