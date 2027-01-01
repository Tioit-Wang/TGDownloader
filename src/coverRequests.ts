import {desktop,coverCancelled,type CoverReply,type Row} from './desktop';
import type {PhotoRequest} from './photoPolicy';

export type RequestSlot={id:string;hdId?:string;row:Row;photo:PhotoRequest|null};
type Outcome={value:CoverReply;error?:unknown};
type Flight={signal:AbortSignal;result:Promise<Outcome>;finish:(outcome:Outcome)=>void};
const flights=new Map<string,Flight>();

// The id includes the committed workspace generation, proxy and exact preview
// key. Only a grid consumer may join a higher-quality request, never vice versa.
export function flightKey(scope:string,generation:number,proxy:string,resource:string){
 return JSON.stringify([scope,generation,proxy,resource]);
}
function lookup(id:string){
 const flight=flights.get(id);
 return flight&&!flight.signal.aborted?flight:undefined;
}
export function inFlight(id:string){return !!lookup(id)}
export function joinCover(slot:RequestSlot,receive:(outcome:Outcome,adoptedHD:boolean)=>void){
 const hd=slot.hdId&&lookup(slot.hdId),flight=hd||lookup(slot.id);
 if(!flight)return false;
 void flight.result.then(result=>receive(result,!!hd));return true;
}

export async function requestCovers(slots:RequestSlot[],proxy:string,visit:string|undefined,small:boolean,
 comparison:boolean,signal:AbortSignal,receive:(index:number,outcome:Outcome,adoptedHD:boolean)=>Promise<void>|void,
 submitted?:(count:number)=>void){
 if(signal.aborted)return;
 const owned:{slot:RequestSlot;flight:Flight}[]=[];
 const completed=slots.map((slot,index)=>{
  const hd=slot.hdId&&lookup(slot.hdId);
  let flight=hd||lookup(slot.id);
  if(!flight){
   let finish!:(outcome:Outcome)=>void;
   const result=new Promise<Outcome>(resolve=>{finish=resolve});
   flight={signal,result,finish};flights.set(slot.id,flight);owned.push({slot,flight});
  }
  return flight.result.then(outcome=>{if(!signal.aborted)return receive(index,outcome,!!hd)});
 });
 async function submit(){
  if(!owned.length)return;
  const deliver=({index,value}:{index:number;value:CoverReply})=>owned[index].flight.finish({value});
  try{
   submitted?.(owned.length);
   const images=await desktop.covers(proxy,owned[0].slot.row.peer!,owned.map(o=>o.slot.row),false,visit,
    owned.map(o=>o.slot.photo),comparison,{signal,small:small&&owned.some(o=>o.slot.row.media_id?.startsWith('document:')),receive:deliver});
   // Legacy desktop stubs return arrays without calling receive. Promise
   // resolution is idempotent, including for slots already streamed above.
   owned.forEach(({flight},index)=>flight.finish({value:images[index]??null}));
  }catch(error){
   for(const {flight} of owned)flight.finish({value:null,error:signal.aborted?coverCancelled:error});
  }
 }
 // Aborting a subscriber must not wait for another batch's request or
 // cancel its owner. Legacy array hosts may also finish after unmount.
 let release!:()=>void;
 const aborted=new Promise<void>(resolve=>{release=resolve});
 signal.addEventListener('abort',release,{once:true});
 try{await Promise.race([Promise.all([submit(),...completed]),aborted])}finally{
  signal.removeEventListener('abort',release);
  if(signal.aborted)for(const {flight} of owned)flight.finish({value:null,error:coverCancelled});
  for(const {slot,flight} of owned)if(flights.get(slot.id)===flight)flights.delete(slot.id);
 }
}
