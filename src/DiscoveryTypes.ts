export type Rule={
 mode:'inherit'|'media'|'image'|'video'|'all';quality:string;
 minBytes:number|null;maxBytes:number|null;minSeconds:number|null;maxSeconds:number|null;minHeight:number|null;
 include:string[];exclude:string[];directory:string;
};
export type DiscoveryState={
 generation:number;global:Rule;globalRevision:number;
 change?:{effective:number;updated:number;withdrawn:number;protected:number;started:number;decided:number};
 groups:{peer:string;grantRevision:number;revision:number;baseline:number;watermark:number;cursor:number|null;
  paused:boolean;indexPaused:boolean;rules:Rule|null;replacement:boolean;candidates:number}[];
};
export type DiscoveryRequest={account:string;generation:number;revision:number}&(
 {action:'global';rules:Rule}|
 ({peer:string;grantRevision:number;globalRevision:number;recheck:boolean}&({action:'group';rules:Rule}|{action:'inherit'}))|
 {action:'pause'|'resumeCatchUp'|'resumeSkip'|'pauseIndex'|'resumeIndex';peer:string;grantRevision:number}
);
export type ActivityFilter='discovered'|'matched'|'completed'|'waiting'|'duplicate'|'review'|'failed'|'filtered'|'withdrawn';
type Outcome={id:number;result:Exclude<ActivityFilter,'discovered'|'matched'>;reason:string};
export type ActivityRow=Outcome&{peer:string;message:number;item:number;version:string;grantRevision:number;ruleRevision:number;published:number;firstSeen:number;matched:boolean};
export type ActivityEvent=Outcome&{at:number;attempt:number|null;revision:number|null};
export type ActivityPage<T>={entries:T[];next:number|null;snapshot:number};
export type ActivitySummary=ActivityPage<ActivityRow>&{totals:Record<ActivityFilter,number>};
