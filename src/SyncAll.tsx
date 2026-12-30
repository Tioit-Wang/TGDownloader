import {useLayoutEffect,useRef,useState} from 'react';
import {desktop} from './desktop';
import './SyncAll.css';

type Props={account:string;root:string;peer:string;proxy:string;disabled:boolean;committed:()=>void};
type Run={token?:string;timer?:number;stopping:boolean;cancelling?:boolean;pages:number;rows:number};
type Result=Awaited<ReturnType<typeof desktop.syncAll>>;
const labels={idle:'',starting:'正在启动…',running:'收录中',complete:'收录完成',cooling:'平台冷却中，请稍后重试',
 cancelled:'已取消',failed:'同步失败',stopping:'正在取消…',lost:'进度读取失败',uncertain:'取消未确认'};

export function SyncAll({account,root,peer,proxy,disabled,committed}:Props){
 const scope={account,root,peer,proxy};
 const active=useRef<Run|null>(null);
 const notify=useRef(committed);
 const [state,setState]=useState<keyof typeof labels>('idle');
 const [progress,setProgress]=useState('');
 useLayoutEffect(()=>{notify.current=committed},[committed]);
 useLayoutEffect(()=>{
  setState('idle');setProgress('');
  return ()=>{
   const run=active.current;
   active.current=null;
   if(!run)return;
   clearTimeout(run.timer);
   // An outstanding start owns its own cleanup until its token is known.
   if(run.token&&!run.cancelling)void desktop.syncAll({account,root,peer,proxy,action:'cancel',token:run.token}).catch(()=>{});
  };
 },[account,root,peer,proxy,disabled]);

 function accept(run:Run,result:Result){
  const {state,pages,rows}=result;
  const changed=pages!==run.pages||rows!==run.rows;
  run.pages=pages;run.rows=rows;
  setProgress(`${pages} 页 · ${rows} 条`);setState(state);
  if(state==='running')run.timer=window.setTimeout(()=>void poll(run),900);
  else active.current=null;
  if(changed)notify.current();
 }
 async function poll(run:Run){
  if(active.current!==run||run.stopping||!run.token)return;
  setState('running');
  let result:Result;
  try{result=await desktop.syncAll({...scope,action:'status',token:run.token})}
  catch{if(active.current===run&&!run.stopping)setState('lost');return}
  if(active.current!==run||run.stopping)return;
  if(result.token!==run.token){setState('lost');return}
  accept(run,result);
 }
 async function cancel(run:Run){
  if(run.cancelling)return;
  clearTimeout(run.timer);
  run.stopping=true;setState('stopping');
  if(!run.token)return;
  run.cancelling=true;
  let result:Result|undefined;
  try{result=await desktop.syncAll({...scope,action:'cancel',token:run.token})}
  catch{/* Keep the token for an explicit retry. */}
  run.cancelling=false;
  if(active.current!==run)return;
  if(!result||result.token!==run.token||result.state==='running'){
   setState('uncertain');return;
  }
  accept(run,result);
 }
 async function start(){
  if(disabled||active.current)return;
  const run:Run={stopping:false,pages:0,rows:0};
  active.current=run;setState('starting');setProgress('');
  let result:Result;
  try{result=await desktop.syncAll({...scope,action:'start'})}
  catch{if(active.current===run){active.current=null;setState('failed')}return}
  if(active.current!==run){
   if(result.state==='running')void desktop.syncAll({...scope,action:'cancel',token:result.token}).catch(()=>{});
   return;
  }
  run.token=result.token;
  if(run.stopping&&result.state==='running')return cancel(run);
  accept(run,result);
 }
 const busy=state==='starting'||state==='running'||state==='stopping'||state==='lost'||state==='uncertain';
 const retry=state==='failed'||state==='cooling'||state==='cancelled';
 return <div className="sync-all">
  <small role="status" aria-live="polite">{[labels[state],progress,'只收录，不下载'].filter(Boolean).join(' · ')}</small>
  {state==='lost'&&<button type="button" className="plain" disabled={disabled} onClick={()=>active.current&&void poll(active.current)}>重试读取</button>}
  {busy?<button key="cancel" type="button" className="plain" disabled={disabled||state==='stopping'} onClick={event=>{
   if(event.detail<2&&active.current)void cancel(active.current);
  }}>{state==='uncertain'?'重试取消':'取消同步'}</button>:
  <button type="button" className="soft" disabled={disabled} onClick={event=>{if(event.detail<2)void start()}}>{retry?'重试同步全部':'同步全部'}</button>}
 </div>;
}
export default SyncAll;
