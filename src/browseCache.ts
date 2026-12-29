// Only the desktop WebView uses these snapshots. Cache failure must not block live reads.
const ttl=7*86400000;
let opening:Promise<IDBDatabase>|undefined;
function store(){
 return opening??=new Promise<IDBDatabase>((resolve,reject)=>{
  const req=indexedDB.open('tg-browse-v1',1);
  req.onupgradeneeded=()=>req.result.createObjectStore('snapshots').createIndex('at','at');
  req.onsuccess=()=>resolve(req.result);
  req.onerror=()=>reject(req.error);
 });
}
export async function cached<T>(key:string):Promise<T|undefined>{
 try{
  const db=await store();
  return await new Promise<T|undefined>((resolve,reject)=>{
   const req=db.transaction('snapshots').objectStore('snapshots').get(key);
   req.onerror=()=>reject(req.error);
   req.onsuccess=()=>resolve(req.result?.at>Date.now()-ttl?req.result.value:undefined);
  });
 }catch{return undefined}
}
export async function remember(key:string,value?:unknown){
 try{
  const db=await store();
  const tx=db.transaction('snapshots','readwrite');
  const s=tx.objectStore('snapshots');
  if(value===undefined)s.delete(key);else s.put({at:Date.now(),value},key);
  const req=s.index('at').openKeyCursor(null,'prev');
  let count=0;
  req.onsuccess=()=>{
   const c=req.result;
   if(!c)return;
   if(++count>40 || Number(c.key)<Date.now()-ttl)s.delete(c.primaryKey);
   c.continue();
  };
  return await new Promise<boolean>(resolve=>{tx.oncomplete=()=>resolve(true);tx.onabort=()=>resolve(false)});
 }catch{return false}
}
// Keep metadata operations ordered; a full queue run must not hold this chain.
let tail=Promise.resolve();
export function serialized<T>(job:()=>Promise<T>){
 const result=tail.then(job);
 tail=result.then(()=>{},()=>{});
 return result;
}

// Wait for already submitted reads, but allow new reads and playback while
// the queue runs. The backend serializes only connection startup and retuning.
export function afterReads<T>(start:()=>Promise<T>){ return tail.then(start); }
