import type {Rule} from './DiscoveryTypes';
import './Discovery.css';

const numeric={minBytes:'最小体积（字节）',maxBytes:'最大体积（字节）',minSeconds:'最短时长（秒）',maxSeconds:'最长时长（秒）',minHeight:'最低分辨率（短边像素）'};
const keys=Object.keys(numeric) as (keyof typeof numeric)[];
const heights=[144,240,360,480,540,720,1080,1440,2160,4320];
export function draftOf(rule:Rule){
 const str=(n:number|null)=>n===null?'':String(n);
 return {mode:rule.mode,quality:rule.quality,minBytes:str(rule.minBytes),maxBytes:str(rule.maxBytes),minSeconds:str(rule.minSeconds),maxSeconds:str(rule.maxSeconds),minHeight:str(rule.minHeight),
  include:rule.include.join('\n'),exclude:rule.exclude.join('\n'),directory:rule.directory};
}
type Draft=ReturnType<typeof draftOf>;
export function initialDraft(mode:Rule['mode']){
 return draftOf({mode,quality:'original',minBytes:null,maxBytes:null,minSeconds:null,maxSeconds:null,minHeight:null,include:[],exclude:[],directory:''});
}
const bytes=(s:string)=>new TextEncoder().encode(s).length;
export function parseRule(d:Draft):Rule|string{
 for(const k of keys)if(d[k]&&(!/^\d+$/.test(d[k])||!Number.isSafeInteger(Number(d[k]))))return `${numeric[k]}须为非负安全整数。`;
 const number=(s:string)=>s===''?null:Number(s);
 const minBytes=number(d.minBytes),maxBytes=number(d.maxBytes),minSeconds=number(d.minSeconds),maxSeconds=number(d.maxSeconds);
 if(minBytes!==null&&maxBytes!==null&&minBytes>maxBytes)return '最小体积不能大于最大体积。';
 if(minSeconds!==null&&maxSeconds!==null&&minSeconds>maxSeconds)return '最短时长不能大于最长时长。';
 const words=(s:string)=>s.split('\n').map(w=>w.trim()).filter(Boolean);
 const include=words(d.include),exclude=words(d.exclude);
 if(include.length+exclude.length>128||[...include,...exclude].some(w=>bytes(w)>256))return '最多 128 个关键词，每个不超过 256 字节。';
 const directory=d.directory;
 if(bytes(directory)>512||directory&&directory.split('/').some(part=>!part||part!==part.trim()||part.endsWith('.')||
  /[\x5c:{}<>"|?*\p{Cc}]/u.test(part)||/^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)\p{N})$/iu.test(part.split('.')[0].trimEnd())))return '请填写有效的相对子目录，以 / 分层，最多 512 字节。';
 return {mode:d.mode,quality:d.quality,minBytes,maxBytes,minSeconds,maxSeconds,minHeight:number(d.minHeight),include,exclude,directory};
}

export default function DiscoveryRules({draft:d,change,disabled,group=false}:{draft:Draft;change:(next:Draft)=>void;disabled:boolean;group?:boolean}){
 const bind=(k:keyof Draft)=>({name:k,value:d[k],onChange:(e:{target:{value:string}})=>change({...d,[k]:e.target.value})});
 return <fieldset className="ds-rules" disabled={disabled} aria-label={group?'本群详细规则':'全局规则'}>
  <label>资源类型<select {...bind('mode')}>
   {group&&<option value="inherit">仅类型继承全局</option>}
   <option value="media">全部媒体</option><option value="video">视频</option><option value="image">图片</option><option value="all">全部媒体与文件</option>
  </select></label>
  <label>视频画质<select {...bind('quality')}>
   <option value="original">原始</option><option value="best">最高画质</option><option value="smallest">最小体积</option>
   {heights.map(n=><option key={n} value={`${n}p`}>仅 {n}p</option>)}
   {heights.map(n=><option key={n} value={n}>优先不超过 {n}p</option>)}
  </select></label>
  {keys.map(k=><label key={k}>{numeric[k]}<input {...bind(k)} inputMode="numeric" placeholder="不限"/></label>)}
  <label>下载子目录<input {...bind('directory')} placeholder="留空使用根目录"/></label>
  <label>包含任一关键词<textarea rows={2} {...bind('include')} placeholder="每行一个"/></label>
  <label>排除任一关键词<textarea rows={2} {...bind('exclude')} placeholder="每行一个，排除优先"/></label>
 </fieldset>;
}
