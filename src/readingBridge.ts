import {invoke} from '@tauri-apps/api/core';
import type {Preview} from './desktop';
import type {SearchCursor, SearchQuery} from './ResourceSearch';

export type ReadingScope={account:string;root:string;peer:string};
export type DateSpan={from:number;to:number};
export type Slot={message:number;item:number;published:number};
export type Fence={epoch:number;generation:number};
export type Reading={fence:Fence;target:Slot|null;offset:number;seen:number;newCount:number;after:SearchCursor|null;exact:boolean;needsFetch:boolean;matched:number};
export type GridReading={jump:{target:Slot|null;offset:number;top?:boolean;highlight?:boolean};report:(slot:Slot,offset:number,save:boolean)=>void};
export type FilteredPage=Preview & {anchor:null;after:SearchCursor|null;cooling?:boolean;gaps?:{lo:number;hi:number}[]};

// Keep group exit and rapid reentry ordered, including across React lifetimes.
const pending=new Map<string,Promise<unknown>>();
export function saveReading(scope:ReadingScope,slot:Slot,offset:number,seen:number,fence:Fence){
 const key=JSON.stringify(scope);
 const request={root:scope.root,op:'save',...slot,offset,seen,fence};
 const write=()=>invoke('catalog_anchor',{account:scope.account,peer:scope.peer,request});
 const job=Promise.resolve(pending.get(key)).then(write,write).finally(()=>{if(pending.get(key)===job)pending.delete(key)});
 pending.set(key,job);
 return job;
}
export async function resolveReading(scope:ReadingScope,query:SearchQuery,span?:DateSpan,slot?:Pick<Slot,'message'|'item'>,mode:'restore'|'latest'='restore'){
 await pending.get(JSON.stringify(scope))?.catch(()=>{});
 const request=slot?{root:scope.root,op:'locate',query,key:slot}:{root:scope.root,op:span?'date':mode,query,...span};
 return invoke<Reading>('catalog_anchor',{account:scope.account,peer:scope.peer,request});
}
export function nearby(scope:ReadingScope,span:DateSpan,proxy:string,visit?:string){
 return invoke<{committed:boolean}>('catalog_nearby',{...scope,...span,proxy,visit});
}
export function filteredFeed(scope:ReadingScope,query:SearchQuery,after?:SearchCursor){
 return invoke<FilteredPage>('catalog_feed',{...scope,query:{...query,after}});
}
