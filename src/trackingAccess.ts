import {invoke} from '@tauri-apps/api/core';
import type {Tracked} from './desktop';

type CheckStatus='busy'|'cooling'|'unavailable'|'verified';
type Result={permission:string;revision:number;status:CheckStatus};
type AccessRow=Tracked & {accessStatus?:'cooling'|'unavailable'|null};
const pending=new Map<string,Promise<Result>>();

// Native checks are leased too: other windows/metadata workers may own a probe.
export function checkTracking(account:string,generation:number,row:Tracked,proxy:string){
 const {peer,revision}=row;
 const key=JSON.stringify([account,generation,peer,revision,proxy]);
 const current=pending.get(key);
 if(current)return current;
 const request=invoke<Result>('tracking_check',{account,peer,generation,revision,proxy})
  .finally(()=>pending.delete(key));
 pending.set(key,request);
 return request;
}
export function accessReason(row:AccessRow){
 if(row.accessStatus==='cooling')return '平台等待中';
 if(row.accessStatus==='unavailable')return '暂时无法核验';
 if(row.permission==='restricted')return '需要重新核验访问权限';
 if(row.permission==='lost')return '已失去访问权限';
 return row.permission==='allowed'?'':'权限待核验';
}
export function checkMessage(status:CheckStatus){
 switch(status){
  case 'busy':return '已有核验在进行，请稍后再试';
  case 'cooling':return '平台等待中，暂不发起请求';
  case 'verified':return '';
  default:return '暂时无法核验，保留上次权限';
 }
}
