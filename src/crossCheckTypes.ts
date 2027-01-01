import type {Row} from './desktop';
import type {SearchRow} from './ResourceSearch';

export type ScanState={
 phase:'idle'|'index'|'covers'|'done'|'error'; checked:number; total:number; complete:boolean;
 blocked?:number;sourceMissing?:boolean;
 processed:number; candidates:number; missing:number; hits:{row:SearchRow;score?:number}[]; error?:string;
};
export type PanelProps={
 source:Row; sourceTitle:string; groups:{peer:string;title:string;recent:boolean}[];
 target?:string; threshold:number; onThreshold:(n:number)=>void; onStart:(peer:string)=>void;
 onBack:()=>void; onClose:()=>void; onPlay:(row:SearchRow)=>void; canPlay:(row:SearchRow)=>boolean;
 onLocate:(row:SearchRow)=>void; state:ScanState;
};
