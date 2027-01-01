import type {CandidateItem} from './candidateModel';
import type {Row} from './desktop';

// Match the channel offset used by the desktop message URL builder.
export function messageLink(row:Row){
 const channel=-Number(row.peer)-1_000_000_000_000;
 const message=row.message_id;
 if(!/^-[1-9]\d*$/.test(row.peer??'')||!Number.isSafeInteger(channel)||channel<=0||channel>=1_000_000_000_000||
    !message||!Number.isInteger(message)||message<1||message>2147483647)return;
 return `https://t.me/c/${channel}/${message}`;
}

export type Matches={items:CandidateItem[];reason:'媒体 ID 相同'|'封面相似'};
export function identityGroups<T extends {row:Row}>(items:T[]){
 // A video may be indexed under a different default quality in another post.
 const owners=new Map<string,number>();
 const parents=items.map((_,i)=>i);
 function root(i:number){
  while(parents[i]!==i){parents[i]=parents[parents[i]];i=parents[i]}
  return i;
 }
 items.forEach(({row},index)=>{
  for(const id of [row.media_id,...(row.variants??[]).map(v=>v.media_id)]){
   if(!id?.trim())continue;
   const prior=owners.get(id);
   if(prior===undefined)owners.set(id,index);
   else parents[root(index)]=root(prior);
  }
 });
 const groups=new Map<number,T[]>();
 items.forEach((item,i)=>{
  const key=root(i),group=groups.get(key);
  if(group)group.push(item);else groups.set(key,[item]);
 });
 return [...groups.values()];
}

export async function fingerprint(url:string){
 const image=new Image();image.src=url;await image.decode();
 if(Math.min(image.naturalWidth,image.naturalHeight)<16)return;
 const canvas=document.createElement('canvas');canvas.width=canvas.height=8;
 const ctx=canvas.getContext('2d');if(!ctx)return;
 ctx.imageSmoothingQuality='high';ctx.drawImage(image,0,0,8,8);
 const pixels=ctx.getImageData(0,0,8,8).data;
 // Ignore blank frames and flat placeholders, even if perfectly identical.
 let low=255,high=0;
 for(let i=0;i<pixels.length;i+=4){
  const value=(pixels[i]+pixels[i+1]+pixels[i+2])/3;
  low=Math.min(low,value);high=Math.max(high,value);
 }
 if(high-low<18)return;
 return {pixels,aspect:image.naturalWidth/image.naturalHeight};
}
type Print=NonNullable<Awaited<ReturnType<typeof fingerprint>>>;
export type CoverSample={item:CandidateItem;print:Print};
export function visualGroups(samples:CoverSample[],threshold:number):Matches[]{
 const groups:{print:Print;items:CandidateItem[]}[]=[];
 for(const {item,print} of samples){
  const group=groups.find(g=>coverScore(g.items[0],item,g.print,print,threshold)!==undefined);
  if(group)group.items.push(item);else groups.push({print,items:[item]});
 }
 return groups.filter(g=>g.items.length>1).map(({items})=>({reason:'封面相似',items}));
}
type MediaShape={kind?:string;duration?:number};
export function compatibleDuration(a:MediaShape,b:MediaShape){
 return !(a.duration&&b.duration&&Math.abs(a.duration-b.duration)>1);
}
export function coverScore(a:MediaShape,b:MediaShape,x:Print,y:Print,threshold:number){
 // Mean absolute RGB error across the 8×8 samples, normalized to 0–100%.
 const limit=(100-threshold)*255*64*3/100;
 if(a.kind!==b.kind||Math.abs(x.aspect/y.aspect-1)>.05||!compatibleDuration(a,b))return;
 let error=0;
 for(let i=0;i<x.pixels.length;i++){
  error+=Math.abs(x.pixels[i]-y.pixels[i]);
  if(error>limit)return;
 }
 return 100-error*100/(255*64*3);
}
