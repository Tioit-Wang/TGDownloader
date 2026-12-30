import {invoke} from '@tauri-apps/api/core';
import type {Preview} from './desktop';

export type TrayPolicy={index:boolean;cover:boolean;subscription:boolean};
export const cadenceSettings=(settings:TrayPolicy|null)=>invoke<TrayPolicy>('cadence_settings',{settings});

// Serialize only focus changes. A slow history read must never delay a leave.
let pending:Promise<void>=Promise.resolve();
export function cadenceFocus(account:string,generation:number,peer:string|null,visit?:string){
 const args={account,generation,peer,visit:peer?visit??null:null,manual:false};
 pending=pending.catch(()=>{}).then(()=>invoke<void>('cadence_focus',args));
 return pending;
}
export async function cadenceHead(peer:string,proxy:string,visit?:string,force=false){
 const focus=pending;
 await focus;
 if(focus!==pending)throw Error('已离开群组');
 return invoke<Preview>('cadence_head',{peer,proxy,visit:visit??null,force});
}
