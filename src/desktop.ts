import type {PlaybackCoverage} from './PlaybackCoverage';
import {Channel, convertFileSrc, invoke, isTauri} from '@tauri-apps/api/core';
import {cadenceHead} from './cadenceBridge';
import {downloadQuality} from './quality';
import {previewTuning} from './transfer';
import type {SearchQuery,SearchSettings,SearchPage} from './ResourceSearch';
import type {DispatchSignal,DispatchStatus} from './idleDispatch';

export type Step = {event:string; token?:string; user?:string; seconds?:number; error?:string};
export type Group = {id:string; title:string|null; username:string|null; kind:'channel'|'group'|'supergroup'; archived:boolean; protected:boolean; favorite:boolean};
export type Tracked = {peer:string;dialog:Group;removed:boolean;pinned:boolean;revision:number;permission:string;trackedAt:number;subscribed:boolean;everSubscribed?:boolean;grantRevision:number;rootEpoch:number;pending:boolean;unread:number;resources:number;visited:number;latest:number};
export type PlaybackSample={session:string;seq:number;phase:'connecting'|'waiting'|'playing'|'ended';buffered:number;reserve?:number};
export type IdlePolicy={mode:'auto'|'unlimited'|'custom'|'off';kib:number};
export type GrantChoice = {enabled:boolean;mode:'inherit'|'media'|'video'|'image'|'all';replacement:boolean;rules?:import('./DiscoveryTypes').Rule|null};
export type VisitRequest={account:string;root:string;generation:number;peer:string;revision:number;rootEpoch:number;visit:string;open:boolean};
export type TrackingSnapshot = {generation:number;groups:Tracked[]};
export type TrackAction = {kind:'pin';enabled:boolean}|{kind:'move';target:string}|{kind:'restoreSubscription';catchUp:boolean}|{kind:'read'|'readAll'|'remove'|'restore'|'visit'|'telegram'};
export type Folder = {path:string;free:number};
export type VolumeInfo = {reserveGib:number;status:{free:number;reserve:number;committed:number;requested:number;allowed:boolean;warning:boolean;reason:string|null}|null;error:string|null};
type CacheScope = {account:string;root:string};
type CleanupScope = import('./PreviewSettings').Scope;
type CacheUsage = import('./PreviewSettings').Usage;
type CleanupPlan = import('./PreviewSettings').Plan;
export type Page = {peer:string;seen:number;pages:number;added:number;skipped:number;reason?:string;done:boolean};
export type Variant = {media_id:string;size:number;width:number;height:number;mime?:string;codec?:string;localId?:number};
export type CatalogMark = {remote:import('./CatalogStatus').CatalogRemote;local:import('./CatalogStatus').CatalogLocal;versions:number;version:string;item:number;sources?:string[];previous?:Row[];historical?:boolean;
 category?:string;
 history?:{version:string;created:number;row:Row;qualities:{source:string;quality:string;local:import('./CatalogStatus').CatalogLocal;localId?:number|null}[]}[]};
export type CatalogAnchor = {published:number;key:{message:number;item:number}};
export type Row = {retryCover?:boolean;catalog?:CatalogMark;name?:string;downloadBlocked?:string;localId?:number;imageUrl?:string;variants?:Variant[];width?:number;height?:number;duration?:number;date?:number;kind?:string;peer?:string; media_id?:string; poster?:string|null; line:number; reason?:string; message_id?:number; title?:string; album?:string; size?:number; caption?:string; path?:string};
export type EnqueueResult = {status:'added'|'duplicate'|'busy'|'failed';count:number;message:string};
export type Preview = {newest?:number|null; ticket?:string; root?:string; rows:Row[]; bytes:number; count:number; next?:number|null; skipped?:number};
export type Job = {groupTitle?:string|null;poster?:string|null;origin?:'manual'|'subscription'|'history'|'bot'|'legacy';dedupMark?:boolean;media_id?:string;id:number;peer:string;message:number;state:string;path:string;bytes:number;reason?:string|null;attempt:number;available:number};
export type MutateAction = 'pause'|'resume'|'retry'|'cancel'|'raise';
export type WebInfo = {running:boolean;url?:string;code?:string};
export type Update = {at:number; bytes:number|null; total:number; bps?:number; eta?:number; seconds?:number|null; ms?:number; sha256?:string; reused?:number; file?:string;disk?:'warning'|'paused'};
type Filter = {formats:string[]; minBytes:number; maxBytes:number; layout:string; downloadQuality?:string};
type Scan = Filter & {replay?:boolean;mode:string; ascending:boolean; count?:number; start?:number; end?:number; confirmAll?:boolean};
export type Subscription = {id:number;revision:number;peer:string;paused:boolean;root:string;options:Scan;schedule:null|{mode:string;value:number;due:number;proxy:string};runs:{started:number;finished:number|null;result:string|null;added:number;revision:number}[]};
export type SubscriptionAction = 'list'|'add'|'replace'|'pause'|'resume'|'delete';
export type MediaRow = {copy?:boolean;media_id?:string;coverKey?:string;id:number;peer:string;message:number;name:string;format:string;bytes:number;finished:number;favorite:boolean;durationMs:number|null};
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

export type CoverReply=string|{temporary:string;warning:string|null}|{frame:true}|{failure:string}|null;
type CoverMessage={index:number;value:CoverReply};
type CoverOptions={small?:boolean;signal?:AbortSignal;receive?:(item:CoverMessage)=>void};
export const coverBatchSize=32;
export const coverCancelled='封面请求已取消';
export function coverStreaming(){
 const internals=(window as Window & {__TAURI_INTERNALS__?:{transformCallback?:unknown}}).__TAURI_INTERNALS__;
 return typeof internals?.transformCallback==='function';
}

async function covers(proxy:string,peer:string,rows:Row[],idle=false,visit?:string,
 photos?:(import('./photoPolicy').PhotoRequest|null)[],comparison=false,options:CoverOptions={}){
 const {signal,receive,small}=options;
 if(signal?.aborted)throw coverCancelled;
 if(!rows.length||rows.length>coverBatchSize||small&&(idle||comparison||!rows.some(r=>r.media_id?.startsWith('document:'))))throw Error('预览图批次无效');
 const choices=rows.map(({message_id,media_id,size,catalog},i)=>({message_id,media_id,size,
  ...(photos?.[i]&&media_id?.startsWith('photo:')?{photo:photos[i],...(catalog?{identity:{item:catalog.item,version:catalog.version}}:{})}:{})}));
 const args={proxy,peer,choices,...(comparison?{comparison:true}:{}),...(visit?{visit}:{}),...(small?{small:true}:{})};
 if(idle||!receive||!coverStreaming()){
  return invoke<CoverReply[]>('media_covers',{...args,...(idle?{idle:true}:{})});
 }
 const token=crypto.randomUUID();
 // Channel delivery and the invoke reply are independent. Only distinct, valid
 // slots count toward the native fence, even on a partially failed operation.
 const images:CoverReply[]=Array(rows.length).fill(null),seen=new Set<number>();
 let expected:number|undefined,finish!:()=>void,cancel!:(reason:string)=>void;
 const delivered=new Promise<void>(resolve=>{finish=resolve});
 const aborted=new Promise<never>((_,reject)=>{cancel=reject});
 const channel=stream<CoverMessage>(item=>{
  const index=item?.index;
  if(signal?.aborted||!Number.isInteger(index)||index<0||index>=rows.length||seen.has(index))return;
  seen.add(index);images[index]=item.value;receive(item);
  if(seen.size===expected)finish();
 });
 function abort(){
  cancel(coverCancelled);
  void invoke('cancel_covers',{token}).catch(()=>{});
 }
 signal?.addEventListener('abort',abort,{once:true});
 try{
  const reply=await Promise.race([aborted,invoke<CoverReply[]|{streamed:number;error?:string}>('media_covers',{...args,token,stream:channel})]);
  if(Array.isArray(reply))return reply.map((image,i)=>seen.has(i)?images[i]:image);
  expected=reply.streamed;
  if(!Number.isInteger(expected)||expected<seen.size||expected>rows.length)throw Error('预览图批次无效');
  if(seen.size<expected){
   let timeout:number|undefined;
   const lost=new Promise<never>((_,reject)=>{timeout=window.setTimeout(()=>reject(reply.error||Error('封面通道读取超时')),15000)});
   try{await Promise.race([delivered,aborted,lost])}finally{clearTimeout(timeout)}
  }
  if(reply.error)throw reply.error;
  return images;
 }finally{
  signal?.removeEventListener('abort',abort);
  channel.onmessage=()=>{};
 }
}

// Both the grid decoder and online comparison use this single remote preview
// slot. A cancelled open still has to return its id and close before handoff.
let frameTail=Promise.resolve();
let frameLease:{id:number;release:()=>void}|undefined;
async function previewFrame(proxy:string,row?:Row,visit?:string,close?:number,valid?:()=>boolean){
 if(close!==undefined){
  try{return await invoke<number>('preview_frame',{proxy,close})}
  finally{if(frameLease?.id===close){frameLease.release();frameLease=undefined}}
 }
 const prior=frameTail;
 let release!:()=>void;
 frameTail=new Promise<void>(resolve=>{release=resolve});
 await prior;
 try{
  if(valid&&!valid())throw coverCancelled;
  const id=await invoke<number>('preview_frame',{proxy,peer:row?.peer,message:row?.message_id,media:row?.media_id,size:row?.size,visit});
  frameLease={id,release};return id;
 }catch(error){release();throw error}
}

export const desktop = {
  networkTotals:()=>invoke<[number,number]>('network_totals'),
  available: isTauri,
  quotaFile: (exporting:boolean) => invoke<true|null|[number,number,number,number]>('quota_file',{export:exporting}),
  logout: (account:string) => invoke<boolean>('logout_local',{account}),
  bot: (action:'status'|'start'|'stop'|'save'|'forget'|'quality',proxy:string,token?:string,downloadQuality?:string) => invoke<{running:boolean;status:string;proxy?:string;root?:string}>('bot_control',{action,proxy,token,downloadQuality}),
  folder: (restore=false) => invoke<Folder|null>('pick_root',{restore}),
  volume: (reserveGib?:number) => invoke<VolumeInfo>('volume_settings',{reserveGib}),
  comparisonWait:(ctx:CacheScope)=>invoke<number>('comparison_wait',{...ctx}),
  previewCache: (ctx:CacheScope,key:import('./previewStore').PreviewKey,value?:string)=>invoke<string|null>('preview_cache',{...ctx,key,...(value===undefined?{}:{value})}),
  previewUsage: (ctx:CacheScope)=>invoke<CacheUsage>('preview_usage',ctx),
  previewMigrate: (ctx:CacheScope,directory:string)=>invoke<void>('preview_migrate',{...ctx,directory}),
  previewCleanup: (ctx:CacheScope,scope:CleanupScope,token?:string)=>invoke<CleanupPlan>('preview_cleanup',{...ctx,scope,...(token===undefined?{}:{token})}),
  feed: (account:string,peer:string,root:string,after?:CatalogAnchor) => invoke<Preview & {anchor:CatalogAnchor|null;cooling?:boolean}>('catalog_feed',{account,peer,root,after}),
  search: (account:string,root:string,query:SearchQuery) => invoke<SearchPage>('catalog_search',{account,root,query}),
  preferences: (account:string,root:string,peer:string|null,settings:SearchSettings|null) => invoke<SearchSettings>('catalog_preferences',{account,root,peer,settings}),
  dispatch: (event:DispatchSignal,proxy:string) => invoke<DispatchStatus>('idle_dispatch',{...event,proxy}),
  reportPlayback:(sample:PlaybackSample)=>invoke<void>('report_playback',{sample}),
  idleLimit:()=>invoke<IdlePolicy>('idle_limit'),
  setIdleLimit:(limit:IdlePolicy)=>invoke<IdlePolicy>('set_idle_limit',{limit}),
  syncAll: (request:{account:string;root:string;peer:string;proxy:string;action:'start'|'status'|'cancel';token?:string}) => invoke<{token:string;state:'running'|'complete'|'cooling'|'cancelled'|'failed';pages:number;rows:number;reason?:string}>('sync_all',{request}),
  local: (account:string,root:string,row:Row,source:string) => invoke<number>('catalog_local',{account,root,peer:row.peer,file:{key:{message:row.message_id,item:row.catalog?.item},version:row.catalog?.version,source}}),
  catalogImage: (account:string,root:string,row:Row,source:string) => invoke<string>('catalog_image',{account,root,peer:row.peer,file:{key:{message:row.message_id,item:row.catalog?.item},version:row.catalog?.version,source}}),
  catalogFolder: (account:string,root:string,row:Row,source:string) => invoke<void>('catalog_folder',{account,root,peer:row.peer,file:{key:{message:row.message_id,item:row.catalog?.item},version:row.catalog?.version,source}}),
  latest: (account:string,root:string,row:MediaRow) => invoke<import('./ResourceSearch').SearchRow>('catalog_latest',{account,root,peer:row.peer,id:row.id,message:row.message,source:row.media_id}),
  releaseLocal: (id:number) => invoke<void>('catalog_release',{id}),
  enqueueGroup: (args:Filter & {group:string;root:string;proxy:string},rows:Row[]) => invoke<number>('enqueue_group',{...args,choices:rows.map(({message_id,media_id,size})=>({message_id,media_id,size}))}),
  covers,previewFrame,
  stream: (proxy:string,row?:Row,close?:number,part?:(sample:[number,number])=>void) => invoke<number>('preview_video',{proxy,peer:row?.peer,message:row?.message_id,media:row?.media_id,close,tuning:close===undefined?previewTuning():undefined,meter:stream(part??(()=>{}))}),
  playbackCoverage: (id:number) => invoke<PlaybackCoverage | null>('playback_coverage',{id}),
  embeddedVideo: () => isTauri() && navigator.userAgent.includes('Windows') && !!window.tgdMpv,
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
  tracking: (account:string) => invoke<TrackingSnapshot>('tracking_list',{account}),
  visit:(request:VisitRequest,proxy:string)=>invoke<void>('tracking_visit',{request,proxy}),
  grant: (account:string,root:string,generation:number,row:Tracked,{rules,...choice}:GrantChoice,proxy:string) => invoke<TrackingSnapshot>('tracking_grant',{request:{account,root,rootEpoch:row.rootEpoch,generation,peer:row.peer,revision:row.revision,grantRevision:row.grantRevision,choice,...(rules===undefined?{}:{rules})},proxy}),
  discovery:(account:string)=>invoke<import('./DiscoveryTypes').DiscoveryState>('discovery_state',{account}),
  discoveryControl:(request:import('./DiscoveryTypes').DiscoveryRequest,proxy:string)=>invoke<import('./DiscoveryTypes').DiscoveryState>('discovery_control',{request,proxy}),
  discoveryTick:(account:string,peer:string,proxy:string)=>invoke<boolean>('discovery_tick',{account,peer,proxy}),
  discoveryHints:(account:string,generation:number,proxy:string,token:string,stop:boolean)=>invoke<string[]>('discovery_hints',{account,generation,proxy,token,stop}),
  manage: (account:string,generation:number,row:Tracked|undefined,action:TrackAction,proxy:string) => invoke<TrackingSnapshot>('tracking_manage',{account,generation,peer:row?.peer,revision:row?.revision,action,proxy}),
  prepareTracking: (account:string,generation:number,proxy:string) => invoke<boolean>('tracking_prepare',{account,generation,proxy}),
  track: (account:string,generation:number,peers:string[],proxy:string) => invoke<{peer:string;status:'added'|'existing'|'restore'|'unavailable'}[]>('tracking_add',{account,generation,peers,proxy}),
  groups: (proxy:string) => invoke<{groups:Group[];me:{title:string;username:string|null;avatar:string|null}}>('list_groups',{proxy}),
  favorite: (account:string,peer:string,enabled:boolean) => invoke<void>('favorite_group',{account,peer,enabled}),
  // The retired History component is exercised only by the isolated race fixture.
  // No legacy subscription or bulk-history command is exposed to the desktop.
  scan: async (_proxy:string,_peers:string[],_options:Scan|{mode:'subscription';id:number;revision:number},_receive:(p:Page)=>void):Promise<{added:number;limited:number}> => { throw Error('历史下载请在资源页勾选') },
  schedule: async (_s:Subscription,_mode:string,_value:number,_proxy:string,_confirmed:boolean):Promise<Subscription[]> => { throw Error('旧计划已停用') },
  subscriptions: async (_input:{action:SubscriptionAction|'schedule';peer?:string;options?:Scan;id?:number;revision?:number;confirmed?:boolean;mode?:string;value?:number;proxy?:string}):Promise<Subscription[]> => { throw Error('旧订阅已停用') },
  cancelScan: async () => false,
  quota: (settings:number[]|null=null) => invoke<{daily:number;monthly:number;start:number;end:number;today:number;month:number;confirmed:number;day:string;open:boolean}>('download_quota',{settings}),
  queue: (action:MutateAction|'list',ids:number[],knownPosters?:number[]) => invoke<{rows:Job[];changed:number}>('queue_action',{action,ids,...(knownPosters?.length?{knownPosters}:{})}),
  preview: (args:Filter & {text:string;proxy:string;group?:string;before?:number;idle?:boolean},visit?:string,force=false) => args.group && args.before==null && !args.idle ? cadenceHead(args.group,args.proxy,visit,force) : invoke<Preview>('preview_links',args.group ? {...args,...(visit?{visit}:{})} : {...args,downloadQuality:downloadQuality()}),
  enqueue: (ticket:string,proxy:string,indices?:number[]) => invoke<number>('download_preview',{ticket,proxy,indices}),
  remove: (id:number,file:boolean,proxy:string) => invoke<boolean>('remove_completed',{id,file,proxy}),
  openMessage: (id:number) => invoke<void>('open_message',{id}),
  indexDuration: () => invoke<{added:number;unknown:number}>('index_duration'),
  repair: () => invoke<number>('repair_index'),
  stats: (save=false) => invoke<import('./Overview').Report>('download_stats',{export:save}),
  mediaPage: (filter:MediaFilter) => invoke<{rows:MediaRow[];more:boolean}>('media_page',{filter}),
  duplicates: (row:MediaRow,workspaceScope:string) => invoke<import('./DuplicateTypes').DuplicateResult>('media_duplicates',{row,workspaceScope}),
  saveCopy:(account:string,root:string,id:number)=>invoke<void>('save_media_copy',{account,root,id}),
  copyFolder:(id:number)=>invoke<void>('media_copy_folder',{id}),
  sharing:(account:string,peer:string|null,policy?:'mark'|'review'|null)=>invoke<{global:'mark'|'review';override:'mark'|'review'|null;effective:'mark'|'review';source:'group'|'global'}>('sharing_policy',{account,peer,write:policy!==undefined,policy:policy??null}),
  mediaGroups: () => invoke<MediaGroup[]>('media_groups'),
  mediaAction: (id:number,action:MediaAction) => invoke<string>('media_action',{id,action}),
  videoUrl: (id:number) => convertFileSrc(String(id),'tgdvideo'),
};
