import {Channel, convertFileSrc, invoke, isTauri} from '@tauri-apps/api/core';
import {downloadQuality} from './quality';
import {previewTuning} from './transfer';

export type Step = {event:string; token?:string; user?:string; seconds?:number; error?:string};
export type Group = {id:string; title:string|null; username:string|null; kind:'channel'|'group'|'supergroup'; archived:boolean; protected:boolean; favorite:boolean};
export type Folder = {path:string;free:number};
export type Page = {peer:string;seen:number;pages:number;added:number;skipped:number;reason?:string;done:boolean};
export type Variant = {media_id:string;size:number;width:number;height:number;codec?:string;localId?:number};
export type Row = {name?:string;downloadBlocked?:string;localId?:number;imageUrl?:string;variants?:Variant[];width?:number;height?:number;duration?:number;date?:number;kind?:string;peer?:string; media_id?:string; poster?:string|null; line:number; reason?:string; message_id?:number; title?:string; album?:string; size?:number; caption?:string; path?:string};
export type EnqueueResult = {status:'added'|'duplicate'|'busy'|'failed';count:number;message:string};
export type Preview = {newest?:number|null; ticket?:string; root?:string; rows:Row[]; bytes:number; count:number; next?:number|null; skipped?:number};
export type Job = {media_id?:string;id:number;peer:string;message:number;state:string;path:string;bytes:number;reason?:string|null;attempt:number;available:number};
export type MutateAction = 'pause'|'resume'|'retry'|'cancel'|'raise';
export type WebInfo = {running:boolean;url?:string;code?:string};
export type Update = {at:number; bytes:number|null; total:number; bps?:number; eta?:number; seconds?:number|null; ms?:number; sha256?:string; reused?:number; file?:string};
type Filter = {formats:string[]; minBytes:number; maxBytes:number; layout:string; downloadQuality?:string};
type Scan = Filter & {replay?:boolean;mode:string; ascending:boolean; count?:number; start?:number; end?:number; confirmAll?:boolean};
export type Subscription = {id:number;revision:number;peer:string;paused:boolean;root:string;options:Scan;schedule:null|{mode:string;value:number;due:number;proxy:string};runs:{started:number;finished:number|null;result:string|null;added:number;revision:number}[]};
export type SubscriptionAction = 'list'|'add'|'replace'|'pause'|'resume'|'delete';
export type MediaRow = {media_id?:string;coverKey?:string;id:number;peer:string;message:number;name:string;format:string;bytes:number;finished:number;favorite:boolean;durationMs:number|null};
export type MediaCategory = 'all'|'image'|'video'|'audio'|'gif'|'file';
export type MediaSort = 'default'|'oldest'|'newest'|'largest'|'smallest';
export type MediaFilter = {before:number; cursorValue?:number; category?:MediaCategory; sort?:MediaSort; query:string; peer:string; from:number; to:number; format:string; min:number; max:number; favorites:boolean; minMs:number; maxMs:number; workspaceScope?:string; coverId?:number; favoriteKeys?:readonly (readonly [string,number,string])[]};
export type MediaAction = 'favorite'|'unfavorite'|'folder'|'open'|'thumb';
export type MediaGroup = {peer:string;count:number};

function stream<T>(receive:(value:T)=>void) {
  const events = new Channel<T>();
  events.onmessage = receive;
  return events;
}

export const desktop = {
  available: isTauri,
  quotaFile: (exporting:boolean) => invoke<true|null|[number,number,number,number]>('quota_file',{export:exporting}),
  logout: (account:string) => invoke<boolean>('logout_local',{account}),
  bot: (action:'status'|'start'|'stop'|'save'|'forget'|'quality',proxy:string,token?:string,downloadQuality?:string) => invoke<{running:boolean;status:string;proxy?:string;root?:string}>('bot_control',{action,proxy,token,downloadQuality}),
  folder: (restore=false) => invoke<Folder|null>('pick_root',{restore}),
  enqueueGroup: (args:Filter & {group:string;root:string;proxy:string},rows:Row[]) => invoke<number>('enqueue_group',{...args,choices:rows.map(({message_id,media_id,size})=>({message_id,media_id,size}))}),
  covers:(proxy:string,peer:string,rows:Row[])=>invoke<(string|null)[]>('media_covers',{proxy,peer,choices:rows.map(({message_id,media_id,size})=>({message_id,media_id,size}))}),
  stream: (proxy:string,row?:Row,close?:number) => invoke<number>('preview_video',{proxy,peer:row?.peer,message:row?.message_id,media:row?.media_id,close,tuning:close===undefined?previewTuning():undefined}),
  testProxy: (proxy:string) => invoke<number>('test_proxy',{proxy}),
  async startup() {
    const [version,state]=await Promise.all([invoke<string>('desktop_version'),invoke<{user:string|null;proxy:string|null;pending:boolean}>('login_state')]);
    return [version,state.user,state.proxy,state.pending] as const;
  },
  discardLogin: () => invoke<boolean>('discard_login'),
  saveProxy: (account:string,proxy:string) => invoke<string>('save_proxy',{account,proxy}),
  login: (args:{api:number;hash:string;phone:string;proxy:string}, receive:(s:Step)=>void) =>
    invoke<void>('begin_login', {...args, events:stream(receive)}),
  answer: (action:string,value:string) => invoke<void>('answer_login',{action,value}),
  web: (action:'start'|'stop'|'status',port=0,lan?:string) => invoke<WebInfo>('web_control',{action,port,lan}),
  groups: (proxy:string) => invoke<{groups:Group[];me:{title:string;username:string|null;avatar:string|null}}>('list_groups',{proxy}),
  favorite: (account:string,peer:string,enabled:boolean) => invoke<void>('favorite_group',{account,peer,enabled}),
  scan: (proxy:string,peers:string[],options:Scan|{mode:'subscription';id:number;revision:number},receive:(p:Page)=>void) =>
    invoke<{added:number;limited:number}>('scan_history',{proxy,peers,options,events:stream(receive)}),
  schedule: (s:Subscription,mode:string,value:number,proxy:string,confirmed:boolean):Promise<Subscription[]> => desktop.subscriptions({action:'schedule',id:s.id,revision:s.revision,mode,value,proxy,confirmed}),
  subscriptions: (input:{action:SubscriptionAction|'schedule';peer?:string;options?:Scan;id?:number;revision?:number;confirmed?:boolean;mode?:string;value?:number;proxy?:string}) => invoke<Subscription[]>('subscription_action',{input}),
  cancelScan: () => invoke<boolean>('cancel_scan'),
  quota: (settings:number[]|null=null) => invoke<{daily:number;monthly:number;start:number;end:number;today:number;month:number;confirmed:number;day:string;open:boolean}>('download_quota',{settings}),
  queue: (action:MutateAction|'list',ids:number[]) => invoke<{rows:Job[];changed:number}>('queue_action',{action,ids}),
  async run(proxy:string,files:number,connections:number,bps:number,receive:(u:Update)=>void) {
    const events = stream(receive);
    try {return await invoke<number>('run_queue',{proxy,files,connections,bps,events});}
    finally {events.onmessage = () => {};}
  },
  preview: (args:Filter & {text:string;proxy:string;group?:string;before?:number}) => invoke<Preview>('preview_links',args.group ? args : {...args,downloadQuality:downloadQuality()}),
  enqueue: (ticket:string,proxy:string,indices?:number[]) => invoke<number>('download_preview',{ticket,proxy,indices}),
  remove: (id:number,file:boolean,proxy:string) => invoke<boolean>('remove_completed',{id,file,proxy}),
  openMessage: (id:number) => invoke<void>('open_message',{id}),
  indexDuration: () => invoke<{added:number;unknown:number}>('index_duration'),
  repair: () => invoke<number>('repair_index'),
  stats: (save=false) => invoke<import('./Overview').Report>('download_stats',{export:save}),
  mediaPage: (filter:MediaFilter) => invoke<{rows:MediaRow[];more:boolean}>('media_page',{filter}),
  mediaGroups: () => invoke<MediaGroup[]>('media_groups'),
  mediaAction: (id:number,action:MediaAction) => invoke<string>('media_action',{id,action}),
  videoUrl: (id:number) => convertFileSrc(String(id),'tgdvideo'),
};
