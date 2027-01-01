import {useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import type {MessageAttachment, SearchPost, SearchRow} from './ResourceSearch';
import type {MediaBlocks} from './BlockedMedia';
import {useMedia} from './mediaContext';
import {useSearchPlayback} from './searchPlayback';
import {ContextMenu, type MenuEntry} from './CandidateMenu';
import {useCrossCheck} from './crossCheckContext';
import {Icon} from './CandidateIcons';
import {dateText, durationText, kindOf, kindLabels, readingKey} from './candidateModel';
import {messageLink} from './duplicateMatching';
import {formatBytes} from './queue';
import Cover from './Cover';

// Project normalized matches back onto original UTF-16 boundaries, including non-BMP text.
function fold(char:string){
  const cp=char.codePointAt(0)!;
  const half=cp>=0xff01&&cp<=0xff5e?String.fromCodePoint(cp-0xfee0):char;
  return half>='A'&&half<='Z'?half.toLowerCase():half;
}
function ranges(source:string,query:string){
  if(!query||!source)return [];
  let normalized='',offset=0;
  const positions:number[]=[];
  for(const char of source){
    const part=fold(char);
    for(let i=0;i<part.length;i++)positions.push(offset);
    normalized+=part;offset+=char.length;
  }
  positions.push(source.length);
  const marked=new Uint8Array(normalized.length);
  for(const word of query.split(/\s+/u)){
    const term=Array.from(word,fold).join('');
    if(!term)continue;
    for(let i=normalized.indexOf(term);i>=0;i=normalized.indexOf(term,i+1))marked.fill(1,i,i+term.length);
  }
  const result:[number,number][]=[];
  for(let i=0;i<marked.length;i++){
    if(!marked[i])continue;
    const start=i;
    while(i<marked.length&&(marked[i]||positions[i]===positions[i-1]))i++;
    result.push([positions[start],positions[i]]);
  }
  return result;
}
function Highlight({value,text}:{value:string;text:string}){
  const parts=[];
  let last=0;
  for(const [start,end] of ranges(value,text)){
    parts.push(value.slice(last,start),<mark key={start}>{value.slice(start,end)}</mark>);
    last=end;
  }
  return <>{parts}{value.slice(last)}</>;
}
function Caption({value,text}:{value:string;text:string}){
  const [expanded,toggle]=useState(false);
  const chars=Array.from(value);
  const long=chars.length>260;
  const firstHit=text?ranges(value,text)[0]?.[0]??0:0;
  const start=Math.max(0,Math.min(chars.length-240,Array.from(value.slice(0,firstHit)).length-66));
  const excerpt=long&&!expanded?`${start?'…':''}${chars.slice(start,start+240).join('')}${start+240<chars.length?'…':''}`:value;
  return <p className="ms-caption"><Highlight value={excerpt} text={text}/>{long&&
    <button type="button" className="plain" aria-expanded={expanded} onClick={()=>toggle(v=>!v)}>{expanded?'收起':'展开全文'}</button>}</p>;
}
function downloadable(row:MessageAttachment){
  return !row.removed&&!row.downloadBlocked&&!!row.message_id&&!!row.media_id&&!!row.size&&
    !row.catalog?.historical&&['normal','replaced'].includes(row.catalog?.remote??'');
}
const fileHit=(r:MessageAttachment)=>r.nameHit||r.referenceHit;

// Preserve Telegram order; distribute each visual row by its members' aspect ratios.
// File/audio messages use the compact list instead of a mosaic.
function albumLines(rows:MessageAttachment[]){
  const groups:MessageAttachment[][]=[];
  const visual=rows.every(r=>['image','video','gif'].includes(kindOf(r)));
  for(let i=0;i<rows.length;){
    const left=rows.length-i;
    const count=!visual?1:left===4?2:left===3&&i===0&&(rows[0].width??0)>(rows[0].height??0)?1:Math.min(3,left);
    groups.push(rows.slice(i,i+count));i+=count;
  }
  return groups;
}
function proportion(row:MessageAttachment){
  return row.width&&row.height?Math.max(.85,Math.min(1.65,row.width/row.height)):1.15;
}
type Props={post:SearchPost;text:string;blocks:MediaBlocks;onLocate:(row:SearchRow)=>void;coverAhead?:number;prefetchCovers:boolean};
export default function MessageCard({post,text,blocks,onLocate,coverAhead,prefetchCovers}:Props){
  const media=useMedia();
  const crossCheck=useCrossCheck();
  const [menu,setMenu]=useState<{row:MessageAttachment;x:number;y:number}>();
  const [notice,notify]=useState('');
  const [busy,setBusy]=useState(false);
  const sending=useRef(false);
  const rows=post.rows.filter(blocks.allows);
  const openMedia=useSearchPlayback();
  if(!rows.length)return null;
  const first=rows[0];
  const origin=rows.find(fileHit)??rows.find(r=>r.captionHit)??first;
  const captions=new Map<string,boolean>();
  for(const r of rows){
    for(const value of [r.caption,r.description,r.text])if(value?.trim())captions.set(value,!!(captions.get(value)||r.captionHit));
  }
  const all=rows.filter(downloadable);
  const hits=all.filter(fileHit);
  function open(row:MessageAttachment){
    try{notify('');openMedia(row,rows)}
    catch(error){notify(error instanceof Error?error.message:'无法打开媒体')}
  }
  async function copy(row:MessageAttachment){
    const link=messageLink(row);
    if(!link)return;
    try{await navigator.clipboard.writeText(link);notify('已复制消息链接')}
    catch{notify('复制失败，请检查剪贴板权限')}
  }
  async function download(list:MessageAttachment[]){
    if(!list.length||sending.current)return;
    sending.current=true;setBusy(true);notify('');
    try{
      const result=await media.download(list);
      if(result.status!=='added')notify(result.message);
    }
    catch{notify('下载失败，请稍后重试')}
    finally{sending.current=false;setBusy(false)}
  }
  function actions(row:MessageAttachment):MenuEntry[]{
    return [
      ...(crossCheck&&kindOf(row)==='video'?[{kind:'item' as const,id:'cross-check',label:'对查',hint:'指定群组',onSelect:()=>crossCheck(row)}]:[]),
      {kind:'item',id:'locate',label:'定位到原群',onSelect:()=>onLocate(row)},
      {kind:'item',id:'link',label:'复制链接',disabled:!messageLink(row),onSelect:()=>void copy(row)},
      {kind:'item',id:'download',label:'下载此附件',icon:'download',disabled:busy||!downloadable(row),onSelect:()=>void download([row])},
      ...(media.local(row)?[{kind:'item' as const,id:'folder',label:'打开所在目录',icon:'folder',onSelect:()=>media.folder(row)}]:[]),
      {kind:'item',id:'block',label:'屏蔽此媒体 ID',disabled:!row.media_id,onSelect:()=>{
        try{if(row.media_id)blocks.update(row.media_id,true)}catch{notify('屏蔽失败，请检查本机存储')}
      }},
    ];
  }
  return <article className="ms-post" data-published={post.published}>
    <header>
      <span className="ms-avatar" aria-hidden="true" style={{background:`hsl(${Math.abs(Number(first.peer)%357)} 48% 41%)`}}>{Array.from(first.sourceTitle)[0]}</span>
      <strong>{first.sourceTitle}</strong><time>{dateText(post.published,'full')}</time>
      <span className="ms-summary">{rows.length>1?`相册 · 已收录 ${rows.length} 个附件`:kindLabels[kindOf(first)]}{rows.some(r=>r.captionHit)?' · 说明命中':''}</span>
    </header>
    <div className="ms-body">
    {[...captions].map(([value,hit],i)=><Caption key={i} value={value} text={hit?text:''}/>)}
    <div className="ms-attachments" data-single={rows.length===1}>
      {albumLines(rows).map(line=>{
        const width=line.reduce((sum,row)=>sum+proportion(row),0);
        const file=['file','audio'].includes(kindOf(line[0]));
        const compact=rows.length===1||file;
        const pairSize=!file&&rows.length<=2&&line.length===rows.length;
        return <div key={readingKey(line[0])} className="ms-line" data-compact={compact} data-pair-size={pairSize||undefined} style={compact||pairSize?undefined:{aspectRatio:String(Math.max(2.1,width))}}>
        {line.map(row=>{
        const i=rows.indexOf(row);
        const kind=kindOf(row), label=kindLabels[kind];
        const name=row.name?.trim()&&row.name!=='未命名资源'?row.name:`${label} ${i+1}`;
        const detail=row.referenceHit?'同媒体引用':row.nameHit?'文件名命中':'';
        return <div className="ms-attachment" key={readingKey(row)} data-slot={readingKey(row)} style={{flexGrow:proportion(row)}} data-hit={row.nameHit?'name':row.referenceHit?'reference':undefined}
          onContextMenu={e=>{e.preventDefault();setMenu({row,x:e.clientX,y:e.clientY})}}>
          <button type="button" className="ms-open" title={name} aria-label={`${kind==='video'?'播放':'查看'}${label} ${name} ${detail}`} onClick={()=>open(row)}>
            <span className="ms-face">
              <Icon name={kind} size={29}/>
              {coverAhead!==undefined&&<Cover row={row} search searchPrefetch={prefetchCovers} localOnly={!downloadable(row)} ahead={coverAhead}/>}
              <span className="ms-type">{kind==='video'&&<Icon name="play" size={12} filled/>}{label}{kind==='video'&&row.duration?` · ${durationText(row.duration)}`:''}</span>
              {detail&&<span className="ms-hit">{detail}</span>}
            </span>
            {compact&&<span className="ms-name"><Highlight value={name} text={row.nameHit?text:''}/></span>}
          </button>
          <div className="ms-file-meta">{compact&&<span>{media.local(row)?'已下载':!downloadable(row)?'仅浏览':formatBytes(row.size??0)}</span>}
            <button className="plain" type="button" aria-haspopup="menu" aria-label={`附件 ${i+1} 操作`} onClick={e=>{
              const rect=e.currentTarget.getBoundingClientRect();setMenu({row,x:rect.left,y:rect.bottom});
            }}><Icon name="more" size={17}/></button>
          </div>
        </div>;
        })}</div>;
      })}
    </div>
    {rows.length>1&&rows.filter(r=>r.nameHit&&r.name).map(row=><p className="ms-reference" key={readingKey(row)}>附件 {rows.indexOf(row)+1} · <Highlight value={row.name!} text={text}/></p>)}
    {rows.filter(r=>r.referenceHit&&r.matchedName).map(row=><p className="ms-reference" key={readingKey(row)}>同一媒体在其他消息中的文件名：<Highlight value={row.matchedName!} text={text}/></p>)}
    <footer>
      <button type="button" className="plain" onClick={()=>onLocate(origin)}>定位原群</button>
      {messageLink(first)&&<button type="button" className="plain" onClick={()=>void copy(first)}>复制消息链接</button>}
      <span className="ms-spacer"/>
      {hits.length>0&&hits.length<all.length&&<button type="button" className="soft ms-download-hit" disabled={busy} onClick={()=>void download(hits)}>下载命中项（{hits.length}）</button>}
      {all.length>0&&<button type="button" className="ms-download" disabled={busy} onClick={()=>void download(all)}><Icon name="download" size={15}/>{rows.length===1?'下载':all.length===rows.length?`下载全部（${all.length}）`:`下载可用项（${all.length}）`}</button>}
    </footer>
    {notice&&<p role="status" className="ms-notice">{notice}</p>}
    </div>
    {menu&&createPortal(<div className="candidate-shell"><ContextMenu label="附件操作" x={menu.x} y={menu.y} entries={actions(menu.row)} onClose={()=>setMenu(undefined)}/></div>,document.body)}
  </article>;
}
