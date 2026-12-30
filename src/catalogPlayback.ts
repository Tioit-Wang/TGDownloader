import {desktop,type Row} from './desktop';

export function localSource(row:Row, selected?:string) {
 const mark=row.catalog;
 if(mark?.local!=='available')return undefined;
 const sources=mark.sources??(row.media_id?[row.media_id]:[]);
 if(selected&&sources.includes(selected))return selected;
 return !selected||mark.historical?sources[0]:undefined;
}
export function remoteBlocked(row:Row){
 const mark=row.catalog;
 return !!mark&&(mark.historical||mark.remote==='deleted'||mark.remote==='denied'||mark.remote==='unknown'||mark.local==='missing'||mark.local==='otherDirectory');
}
export async function openLocal(scope:string,row:Row,source:string){
 const [account,root]=JSON.parse(scope);
 if(!account||!root||!row.catalog||!row.peer||!row.message_id)throw Error('本地索引范围已改变');
 return desktop.local(account,root,row,source);
}
export function releasePlayback(id:number){
 const close=id>=2**51&&id<2**52?desktop.releaseLocal(id):desktop.stream('',undefined,id);
 void close.catch(()=>{});
}
