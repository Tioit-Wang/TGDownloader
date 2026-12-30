import {useEffect,useRef,useState} from 'react';
import {desktop,type Tracked} from './desktop';
import type {DiscoveryRequest,DiscoveryState,Rule} from './DiscoveryTypes';
import DiscoveryRules,{draftOf,parseRule} from './DiscoveryRules';
import DiscoveryActivity from './DiscoveryActivity';
import './Discovery.css';

type Props={account:string;proxy:string;groups:Tracked[]};
type GroupState=DiscoveryState['groups'][number];
type Action=Exclude<DiscoveryRequest['action'],'global'|'group'|'inherit'>;

export default function DiscoverySettings(props:Props){
 if(!props.account)return <p>登录后可管理订阅下载。</p>;
 return <Settings key={props.account} {...props}/>;
}

function Settings({account,proxy,groups}:Props){
 const [state,setState]=useState<DiscoveryState>();
 const [pending,setPending]=useState(true);
 const [notice,setNotice]=useState('');
 const [error,setError]=useState('');
 const [resume,setResume]=useState<string>();
 const busy=useRef(false);
 const titles=new Map(groups.map(g=>[g.peer,g.dialog.title]));
 async function run(request?:DiscoveryRequest){
  if(busy.current)return;
  busy.current=true;setPending(true);setError('');setNotice('');
  try{
   const next=await (request?desktop.discoveryControl(request,proxy):desktop.discovery(account));
   setState(next);setResume(undefined);
   if(request)window.dispatchEvent(new CustomEvent('discovery-control',{detail:{account,generation:next.generation}}));
   if(request){
    const c=next.change;
    let message=request.action==='global'?'全局规则已保存。':request.action==='group'||request.action==='inherit'?'本群规则已保存。':'订阅状态已更新。';
    if(c)message+=` 从 ${new Date(c.effective*1000).toLocaleString()} 发布的新增开始生效。`;
    if(c&&'recheck' in request&&request.recheck)message+=` 重检：匹配 ${c.updated}，撤出 ${c.withdrawn}。跳过：已领取、已起传或已完成 ${c.started}，受保护或其他来源 ${c.protected}，待确认或人工决定 ${c.decided}。`;
    setNotice(message);
   }
  }catch{
   setError(request?'操作未确认，请刷新状态后重试。':'读取订阅状态失败，请重试。');
  }finally{busy.current=false;setPending(false)}
 }
 useEffect(()=>{void run()},[]);
 function control(g:GroupState,action:Action){
  if(state)void run({account,generation:state.generation,peer:g.peer,grantRevision:g.grantRevision,revision:g.revision,action});
 }
 return <section className="discovery" aria-label="订阅下载" aria-busy={pending}>
  <div className="ds-row"><h2>订阅下载</h2>
   <button type="button" className="soft" disabled={pending} onClick={()=>run()}>{state?'刷新状态':'重新读取'}</button>
  </div>
  <p>只处理开启基线之后发布的匹配资源。暂停订阅不影响索引，暂停后台索引仍可主动刷新。</p>
  {pending?<p role="status">正在核验订阅状态…</p>:error?<p role="alert">{error}</p>:notice&&<p role="status">{notice}</p>}
  {state&&<>
   <details className="ds-details"><summary>全局下载规则</summary>
   <GlobalEditor key={`${state.generation}:${state.globalRevision}`} rule={state.global} disabled={pending}
    save={rules=>run({account,generation:state.generation,revision:state.globalRevision,action:'global',rules})}/>
   </details>
   <DiscoveryActivity key={state.generation} account={account} generation={state.generation} groups={groups}/>
   {!state.groups.length&&<p>还没有启用订阅。在工作台右键点击已跟踪群组，选择「开启订阅下载」。</p>}
   {state.groups.map(g=><article key={g.peer} className="ds-group">
    <div className="ds-row"><strong><bdi>{titles.get(g.peer)||g.peer}</bdi></strong><span>{g.rules?'本群规则':'继承全局'} · 替换版本{g.replacement?'开启':'关闭'}</span></div>
    <dl>{[['开启基线',g.baseline],['连续水位',g.watermark],['补漏断点',g.cursor??'无'],['候选数',g.candidates]].map(([name,value])=><div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
    <div className="ds-row"><span data-paused={g.paused}>订阅下载 · {g.paused?'已暂停':'已开启'}</span>
     <button type="button" className="soft" disabled={pending} aria-expanded={g.paused?resume===g.peer:undefined}
      onClick={()=>g.paused?setResume(resume===g.peer?undefined:g.peer):control(g,'pause')}>{g.paused?(resume===g.peer?'取消恢复':'恢复订阅'):'暂停订阅'}</button></div>
    {g.paused&&resume===g.peer&&<div className="ds-resume">
     <p>是否补齐暂停期间的匹配新增？不会越过开启基线。</p>
     <button type="button" disabled={pending} onClick={()=>control(g,'resumeCatchUp')}>补齐暂停期新增</button>
     <button type="button" className="soft" disabled={pending} onClick={()=>control(g,'resumeSkip')}>跳过，仅从现在开始</button>
    </div>}
    <div className="ds-row"><span data-paused={g.indexPaused}>后台索引 · {g.indexPaused?'已暂停':'已开启'}</span>
     <button type="button" className="soft" disabled={pending} onClick={()=>control(g,g.indexPaused?'resumeIndex':'pauseIndex')}>{g.indexPaused?'恢复索引':'暂停索引'}</button></div>
    <GroupEditor key={`${state.generation}:${g.grantRevision}:${g.revision}:${state.globalRevision}`} group={g} global={state.global} disabled={pending}
      save={(rules,recheck)=>run({account,peer:g.peer,generation:state.generation,grantRevision:g.grantRevision,revision:g.revision,globalRevision:state.globalRevision,recheck,...(rules?{action:'group',rules} as const:{action:'inherit'} as const)})}/>
   </article>)}
  </>}
 </section>;
}

function GlobalEditor({rule,disabled,save}:{rule:Rule;disabled:boolean;save:(rule:Rule)=>void}){
 const [draft,setDraft]=useState(()=>draftOf(rule));
 const parsed=parseRule(draft);
 const unchanged=JSON.stringify(draft)===JSON.stringify(draftOf(rule));
 return <>
  <p>仅影响继承该规则的群组。补漏按发布时间使用当时的规则，不追改已有任务。{!unchanged&&'当前修改尚未保存。'}</p>
  <DiscoveryRules draft={draft} change={setDraft} disabled={disabled}/>
  {typeof parsed==='string'&&<p role="alert">{parsed}</p>}
  <button type="button" disabled={disabled||unchanged||typeof parsed==='string'} onClick={()=>typeof parsed!=='string'&&save(parsed)}>保存全局规则</button>
  <button type="button" className="soft" disabled={disabled||unchanged} onClick={()=>setDraft(draftOf(rule))}>撤销修改</button>
 </>;
}

function GroupEditor({group,global,disabled,save}:{group:GroupState;global:Rule;disabled:boolean;save:(rules:Rule|null,recheck:boolean)=>void}){
 const [open,setOpen]=useState(false);
 const [inherit,setInherit]=useState(!group.rules);
 const [draft,setDraft]=useState(()=>draftOf(group.rules??global));
 const [recheck,setRecheck]=useState(false);
 const parsed=inherit?null:parseRule(draft);
 const unchanged=inherit?!group.rules:!!group.rules&&JSON.stringify(draft)===JSON.stringify(draftOf(group.rules));
 return <details className="ds-details ds-editor" onToggle={e=>setOpen(e.currentTarget.open)}>
  <summary>编辑本群规则</summary>
  {open&&<>
   <p>默认只影响生效后发布的新增，停机补漏仍按发布时间匹配。</p>
   <label className="ds-choice"><input type="checkbox" disabled={disabled} checked={inherit} onChange={e=>setInherit(e.target.checked)}/>全部继承全局规则</label>
   {!inherit&&<DiscoveryRules group draft={draft} change={setDraft} disabled={disabled}/>}
   <label className="ds-choice"><input name="recheck" type="checkbox" disabled={disabled||group.paused} checked={recheck} onChange={e=>setRecheck(e.target.checked)}/>重新检查尚未开始的订阅任务</label>
   <p>{group.paused?'恢复订阅后才可重检。':'仅限本群，未匹配的候选和等待任务将撤出。不会回扫历史，也不改变手动、已领取、已起传或已完成的任务。'}</p>
   {typeof parsed==='string'&&<p role="alert">{parsed}</p>}
   <button type="button" disabled={disabled||(unchanged&&!recheck)||typeof parsed==='string'} onClick={()=>typeof parsed!=='string'&&save(parsed,recheck)}>保存本群规则</button>
  </>}
 </details>;
}
