import {listen} from '@tauri-apps/api/event';
import {desktop,type Tracked} from './desktop';
import {warmCover} from './Cover';

type Signal={account:string;generation:number;peer:string};
// Rust owns the watch, eligibility and every deadline. Native events refresh
// SQLite views or opportunistically warm one cover through the P5 cache path.
export function discoveryWatch(account:string,generation:number,root:string,proxy:string,groups:()=>Tracked[],warn:(message:string)=>void){
 let live=true,warming=false;
 const scope=JSON.stringify([account,root]);
 const valid=(s:Signal)=>live&&s?.account===account&&s.generation===generation&&/^-[1-9]\d*$/.test(s.peer);
 const allowed=(s:Signal)=>valid(s)&&groups().some(g=>g.peer===s.peer&&!g.removed&&g.permission==='allowed'&&typeof g.dialog.protected==='boolean'&&g.dialog.id===s.peer);
 const seen=new Set<string>();
 async function warm(s:Signal){
  if(warming||!allowed(s)||seen.size>=10)return;
  warming=true;
  try{
   const page=await desktop.feed(account,s.peer,root);
   if(!allowed(s)||page.cooling||page.root!==root)return;
   const row=page.rows.find(r=>r.peer===s.peer&&!r.localId&&r.media_id&&r.message_id&&r.size&&
    ['video','photo','image','gif'].includes(r.kind??'')&&!seen.has(JSON.stringify([s.peer,r.message_id,r.media_id])));
   if(!row)return;
   seen.add(JSON.stringify([s.peer,row.message_id,row.media_id]));
   await warmCover(scope,proxy,row,()=>allowed(s),()=>allowed(s));
  }catch{/* Busy, local-only or revoked: never force a retry from the renderer. */}
  finally{warming=false}
 }
 const listeners=[
  listen<Signal>('cadence-committed',({payload:s})=>{
   if(!valid(s))return;
   window.dispatchEvent(new CustomEvent('cadence-committed',{detail:s}));
   window.dispatchEvent(new Event('catalog-committed'));
  }),
  listen<Signal>('cadence-cover',({payload})=>void warm(payload)),
 ];
 for(const ready of listeners)void ready.catch(()=>{if(live)warn('无法接收更新通知，请重新打开工作台。')});
 return ()=>{
  live=false;
  for(const ready of listeners)void ready.then(stop=>stop()).catch(()=>{});
 };
}
