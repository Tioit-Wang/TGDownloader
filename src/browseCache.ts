import type {Preview} from './desktop';
export let mediaActive=false;
if(typeof window!=='undefined')window.addEventListener('media-activity',e=>{mediaActive=(e as CustomEvent<boolean>).detail});

// Background IPC must not extend the foreground serialization chain. A user
// opening that exact head can adopt its read, never another workspace's.
let head:{key:string;proxy:string;request:Promise<Preview>}|undefined;
export function warmingHead(key:string,proxy:string){
 return head?.key===key&&head.proxy===proxy?head.request:undefined;
}
export async function warmHead(key:string,proxy:string,request:Promise<Preview>){
 head={key,proxy,request};
 try{return await request}finally{if(head?.request===request)head=undefined}
}

// Only the desktop WebView uses these snapshots. Cache failure must not block live reads.
// `at` is a freshness hint for warm reads, never an expiry or eviction key.
let opening:Promise<IDBDatabase>|undefined;
function store(){
 return opening??=new Promise<IDBDatabase>((resolve,reject)=>{
  const req=indexedDB.open('tg-browse-v1',1);
  req.onupgradeneeded=()=>req.result.createObjectStore('snapshots');
  req.onsuccess=()=>resolve(req.result);
  req.onerror=()=>reject(req.error);
 });
}
export async function snapshot<T>(key:string):Promise<{at:number;value:T}|undefined>{
 try{
  const db=await store();
  return await new Promise<{at:number;value:T}|undefined>((resolve,reject)=>{
   const req=db.transaction('snapshots').objectStore('snapshots').get(key);
   req.onerror=()=>reject(req.error);
   req.onsuccess=()=>resolve(req.result);
  });
 }catch{return undefined}
}
export async function cached<T>(key:string){return (await snapshot<T>(key))?.value}
export async function remember(key:string,value?:unknown){
 try{
  const db=await store();
  const tx=db.transaction('snapshots','readwrite');
  const s=tx.objectStore('snapshots');
  if(value===undefined)s.delete(key);else s.put({at:Date.now(),value},key);
  return await new Promise<boolean>(resolve=>{tx.oncomplete=()=>resolve(true);tx.onabort=()=>resolve(false)});
 }catch{return false}
}
// Keep metadata operations ordered; a full queue run must not hold this chain.
let tail=Promise.resolve();
let foreground=0;
let quietAfter=0;
export function readsIdle(){return !foreground&&Date.now()>=quietAfter}
export function serialized<T>(job:()=>Promise<T>){
 foreground++;
 const result=tail.then(job);
 function finish(){foreground--;quietAfter=Date.now()+1500}
 tail=result.then(finish,finish);
 return result;
}

// Covers already have a bounded pump and Rust physical permits. Waiting for a
// JPEG must not serialize a foreground refresh or the start of playback.
const covers=new Set<Promise<void>>();
export function coverRead(job:()=>Promise<void>){
 foreground++;
 const result=Promise.resolve().then(job);
 const done=()=>{foreground--;quietAfter=Date.now()+1500;covers.delete(fence)};
 const fence=result.then(done,done);
 covers.add(fence);
 return result;
}

// Wait for already submitted reads, but allow new reads and playback while
// the queue runs. The backend serializes only connection startup and retuning.
export function afterReads<T>(start:()=>Promise<T>){ return Promise.all([tail,...covers]).then(start); }
