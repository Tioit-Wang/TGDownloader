import {useEffect,useRef,useState} from 'react';
import {desktop,type Tracked} from './desktop';
import './SharingSettings.css';

type Props={account:string;groups:Tracked[]};
type Policy=Awaited<ReturnType<typeof desktop.sharing>>;
const labels={mark:'继续下载并标记',review:'进入待确认列表'};
const choices=Object.entries(labels).map(([value,text])=><option key={value} value={value}>{text}</option>);

export default function SharingSettings({account,groups}:Props){
 if(!account)return <p>登录后可管理去重策略。</p>;
 return <Settings key={account} account={account} groups={groups.filter(g=>!g.removed)}/>;
}

function Settings({account,groups}:Props){
 const [selected,select]=useState('');
 const peer=groups.find(g=>g.peer===selected)?.peer??groups[0]?.peer??null;
 const [result,setResult]=useState<{peer:string|null;policy:Policy}>();
 const [status,setStatus]=useState<'loading'|'saving'|'saved'|'ready'|'error'>('loading');
 const sequence=useRef(0);
 const writing=useRef(false);
 const policy=result?.peer===peer?result.policy:undefined;
 const pending=status==='loading'||status==='saving'||(!policy&&status!=='error');

 async function request(target:string|null,value?:Policy['override']){
  if(writing.current)return;
  const id=++sequence.current;
  writing.current=value!==undefined;
  setStatus(writing.current?'saving':'loading');
  try{
   const response=await desktop.sharing(account,target,value);
   // A global write returns no group override. Resolve the selected group again.
   const current=target===peer?response:await desktop.sharing(account,peer);
   if(id===sequence.current){setResult({peer,policy:current});setStatus(value===undefined?'ready':'saved')}
  }catch{
   if(id===sequence.current){setResult(undefined);setStatus('error')}
  }finally{if(id===sequence.current)writing.current=false}
 }
 useEffect(()=>{
  void request(peer);
  return ()=>{sequence.current++;writing.current=false};
 },[peer]);

 return <section className="sharing-settings" aria-label="订阅去重策略" aria-busy={pending}>
  <h2>订阅去重策略</h2>
  <p>多项特征高度相似时，按以下策略处理。仅封面相似不会拦截下载，也不会自动删除文件。</p>
  {policy&&<>
   <label>全局默认<select disabled={pending} value={policy.global} onChange={e=>void request(null,e.target.value as Policy['global'])}>{choices}</select></label>
   {peer?<div className="sharing-group">
    <label>跟踪群组<select disabled={pending} value={peer} onChange={e=>select(e.target.value)}>
     {groups.map(g=><option key={g.peer} value={g.peer}>{g.dialog.title} · {g.peer}</option>)}
    </select></label>
    <label>本群策略<select disabled={pending} value={policy.override??''} onChange={e=>void request(peer,(e.target.value||null) as Policy['override'])}>
     <option value="">继承全局</option>{choices}
    </select></label>
    <div className="sharing-effective" role="status">当前生效：<strong>{labels[policy.effective]}</strong> · {policy.source==='group'?'本群设置':'继承全局'}</div>
   </div>:<p>还没有跟踪群组。添加后可为单个群组设置策略。</p>}
  </>}
  {status==='error'?<div role="alert">无法确认当前策略，请重新读取后再试。 <button type="button" className="soft" onClick={()=>void request(peer)}>重新读取</button></div>:
   <p role="status">{pending?(status==='saving'?'正在保存…':'正在读取…'):status==='saved'?'策略已保存。':'更改后自动保存。继承全局的群组会随默认策略更新。'}</p>}
 </section>;
}
