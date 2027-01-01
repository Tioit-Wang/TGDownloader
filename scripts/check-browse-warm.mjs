// Offline: transpile only these sources in memory. No desktop, profile, or DB access.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';

let now=1000000,seq=0;
const timers=new Map(),win=new EventTarget(),doc={hidden:false,querySelector:()=>null,addEventListener(){}};
win.setTimeout=(fn,delay)=>{timers.set(++seq,{fn,at:now+delay});return seq};
const modules={'./mediaTrace':{trace(){}}};
function load(file){
 const source=readFileSync(new URL(`../src/${file}`,import.meta.url),'utf8');
 const js=ts.transpile(source,{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX},file);
 const exports={};
 Function('exports','require','window','document','Date','clearTimeout',js)(exports,id=>modules[id]??{},win,doc,{now:()=>now},id=>timers.delete(id));
 return exports;
}
async function tick(){
 const entry=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];
 assert.ok(entry,'expected another idle tick');
 const [id,{at,fn}]=entry;timers.delete(id);now=at;fn();
 await new Promise(resolve=>setImmediate(resolve));
}
const heads=new Map(),requests=[],covers=[];
const key=id=>JSON.stringify(['browse-v2','u','root',id]);
const page=peer=>({root:'root',next:10,newest:12,rows:[12,11,10].map(message_id=>({peer,message_id,media_id:'id',size:5,kind:'video'}))});
const cache=modules['./browseCache']=load('browseCache.ts');
cache.snapshot=async k=>heads.get(k);
cache.remember=async(k,value)=>{heads.set(k,{at:now,value});return true};
const desktop={preview:async args=>{assert.equal(args.before,undefined);assert.equal(args.idle,true);requests.push(args.group);return page(args.group)}};
modules['./desktop']={desktop};
modules['./GroupFeed']=load('GroupFeed.tsx');
modules['./Cover']={coversIdle:()=>true,warmCover:async(scope,proxy,row,start)=>{
 assert.equal(scope,JSON.stringify(['u','root']));assert.equal(proxy,'proxy');
 if(start())covers.push([row.peer,row.message_id]);
}};
const {warmGroups,warmPlan}=load('browseWarm.ts');
const start=(ids,plan=warmPlan())=>warmGroups(plan,ids.map(id=>({id,protected:id==='invalid'?null:id==='0'})),['selected'],'u','root','proxy');
const activity=detail=>win.dispatchEvent(Object.assign(new Event('media-activity'),{detail}));
const plan=warmPlan();
heads.set(key('cached'),{at:now,value:page('cached')});
let stop=start(['invalid','selected','cached',...Array.from({length:20},(_,i)=>String(i))],plan);
activity(true);await tick();await tick();activity(false);doc.hidden=true;await tick();await tick();doc.hidden=false;
let release;
const busy=cache.serialized(()=>new Promise(resolve=>{release=resolve}));
await tick();assert.equal(plan.seen.size,0);release();await busy;
for(let n=0;timers.size&&n<50;n++)await tick();
assert.equal(timers.size,0);assert.equal(plan.seen.size,12);assert.equal(covers.length,10);
assert.deepEqual(requests,Array.from({length:11},(_,i)=>String(i)));
assert.deepEqual(covers.slice(0,4),[['cached',12],['cached',11],['0',12],['0',11]]);
assert.ok(heads.get(key('0')).value.warmedAt);stop();
stop=start(['more'],plan);assert.equal(timers.size,0);stop();
// Unrelated foreground reads never wait for an idle IPC; exact scope may share it.
let finish;
desktop.preview=()=>new Promise(resolve=>{finish=resolve});
stop=start(['slow']);await tick();await tick();
assert.ok(cache.warmingHead(key('slow'),'proxy'));assert.equal(cache.warmingHead(key('slow'),'changed'),undefined);
assert.equal(await cache.serialized(async()=>123),123);
stop();finish(page('slow'));await new Promise(resolve=>setImmediate(resolve));
assert.equal(heads.has(key('slow')),false);assert.equal(timers.size,0);
// A disconnected history must not be replaced by a speculative first page.
heads.set(key('gap'),{at:now-400000,value:page('gap')});
desktop.preview=async({group})=>({...page(group),next:50,newest:60});
stop=start(['gap']);await tick();await tick();assert.equal(heads.get(key('gap')).value.next,10);stop();
const failed=warmPlan();desktop.preview=async()=>{throw Error('平台等待尚未结束')};
stop=start(['fail','later'],failed);await tick();await tick();
assert.ok(failed.coolUntil-now>=900000);stop();assert.equal(timers.size,0);
console.log('browse warm: offline checks passed');
console.log('UI_ASSERT warm idle flag; heads=11, covers=10; protected included, selected/invalid excluded, cancelled late head discarded, gap preserved, cooling >=900s');
