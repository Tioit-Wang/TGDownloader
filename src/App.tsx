import {useEffect, useRef, useState, type FormEvent} from 'react';
import {desktop, type Step} from './desktop';
import ProxyField from './ProxyField';
import {QRCodeSVG} from 'qrcode.react';
import Groups from './Groups';
import WebApp from './WebApp';
import Navigation, {type View} from './Navigation';
import ThemeSwitch from './ThemeSwitch';
import './App.css';

export default function App(){
  if(!desktop.available()) return <WebApp/>;
  return <DesktopApp/>;
}

function AppBar({status}:{status:string}){
  return <header className="app-bar">
    <div className="brand">
      <span className="mark" aria-hidden="true">TG</span>
      <span className="brand-text">
        <span className="brand-name">TG Downloader</span>
        <span className="brand-sub">Telegram 媒体下载管理器</span>
      </span>
    </div>
    <span className="status-pill" title="本机状态">{status}</span>
    <ThemeSwitch/>
  </header>;
}

function DesktopApp(){
 const live=useRef(true);
 const [version,setVersion]=useState('');
 const [phone,setPhone]=useState(false);
 const [busy,setBusy]=useState(false);
 const [step,setStep]=useState<Step>({event:'start'});
 const [message,setMessage]=useState('');
 const [view,setView]=useState<View>('groups');
 useEffect(()=>{live.current=true;return()=>{live.current=false}},[]);
 const [proxy,setProxy]=useState('');
 const [checking,setChecking]=useState(true);
 const [pending,setPending]=useState(false);
 const [needsProxy,setNeedsProxy]=useState(false);
 const checkId=useRef(0);
 async function restore(failure=''){
  const id=++checkId.current;
  setChecking(true);setMessage('');setTested(undefined);
  try{
   const [v,user,endpoint,unfinished]=await desktop.startup();
   if(!live.current||id!==checkId.current)return;
   setVersion(v);setPending(!!unfinished);setNeedsProxy(!!user&&!endpoint);
   if(user)setProxy(endpoint??'');
   setStep(user?{event:'saved',user}:{event:'start'});
   if(!user)setMessage(failure);
  }catch(e){if(live.current&&id===checkId.current){setVersion('');setMessage(String(e))}}
  finally{if(live.current&&id===checkId.current)setChecking(false)}
 }
 useEffect(()=>{const timer=setTimeout(()=>void restore(),0);return()=>clearTimeout(timer)},[]);
 async function discard(){
  setBusy(true);setMessage('');
  try{if(await desktop.discardLogin())await restore()}
  catch(e){setMessage(String(e))}finally{setBusy(false)}
 }
 async function configure(user:string){
  if(busy||!ready)return;
  setBusy(true);setMessage('');
  try{setProxy(await desktop.saveProxy(user,proxy.trim()));setNeedsProxy(false)}
  catch(e){setMessage(String(e))}finally{setBusy(false)}
 }
 const [tested,setTested]=useState<string>();
 const ready=!!version && !!tested && tested===proxy.trim();
 async function start(e:FormEvent<HTMLFormElement>){
  e.preventDefault(); const f=new FormData(e.currentTarget);
  if(!ready||busy)return;
  setProxy(proxy.trim());
  setTested(undefined);
  const receive=(s:Step)=>{if(!live.current)return;setStep(s); setMessage(s.error?'验证未通过，请重新输入。':'')};
  setMessage('');setBusy(true);setStep({event:'waiting'});
  const args={api:Number(f.get('api')),hash:String(f.get('hash')).trim(),proxy:proxy.trim(),phone:phone?String(f.get('phone')).trim():''};
  try {await desktop.login(args,receive)} catch(err){if(live.current)await restore(String(err))} finally {if(live.current)setBusy(false)}
 }
 async function reply(action:string,value=''){
  setMessage('');setStep({event:'waiting'});
  try {await desktop.answer(action,value)}catch(err){if(!live.current)return;setStep(current=>current.event==='waiting'?step:current);setMessage(String(err))}
 }
 function navigate(next:View){
  setView(next);
  if(typeof window!=='undefined') window.scrollTo(0,0);
 }
 const savedUser=step.event==='saved'?step.user:undefined;
 const status=savedUser
  ? (version?`本机账号已登记 · ${version}`:'本机账号已登记')
  : (version?`Rust 已连接 · ${version}`:'正在检查本机账号');
 if(savedUser&&!pending&&!needsProxy&&proxy&&version&&!checking) return <div className="desk">
  <Navigation active={view} onChange={navigate}/>
  <Groups key={savedUser} user={savedUser} proxy={proxy} view={view} navigate={navigate} version={version}/>
 </div>;
 const retry=<button className="cancel" disabled={busy} onClick={()=>void restore()}>重新检查本机状态</button>;
 return <div className="app-shell">
  <div className="app-chrome"><AppBar status={status}/></div>
  <main className="desktop-main login-main">
   <section className="login-card">
    <aside><span className="tag">首次设置</span><h1>连接 Telegram</h1>
     <ol><li>测试本机免认证 SOCKS5 代理。</li><li>填写自己的 API ID 和 Hash，扫码或用手机号授权。</li><li>核对账号，选择可写目录并检查可用空间。</li></ol>
     <p className="note">登录会话由 Windows 本机加密保护。不会自动扫描或下载。</p></aside>
    <article aria-live="polite">{checking?<p>正在检查本机登记和代理设置…</p>:!version?<><h2>无法读取本机状态</h2>{retry}</>:pending?<>
     <h2>上次登录未完成登记</h2>
     <p>未能核实这次授权的账号绑定，已暂停登录。可以保留授权并稍后重试，或确认清理本次未完成的登记后重新登录。</p>
     <p>清理不会撤销 Telegram 服务端会话。需要时请在 Telegram 的「设备」中结束会话。</p>
     <button disabled={busy} onClick={()=>void discard()}>清理本次登记并重新登录</button>{retry}
    </>:savedUser?<>
     <h2>为账号 {savedUser} 设置代理</h2>
     <p>本机未保存此账号的代理，已暂停群组同步。请输入实际端口，测试后确认保存。下次启动会使用此代理。</p>
     <ProxyField disabled={busy} value={proxy} onChange={setProxy} onTested={setTested}/>
     <button disabled={busy||!ready} onClick={()=>void configure(savedUser)}>保存并继续</button>
     <button className="cancel" disabled={busy} onClick={async()=>{setBusy(true);try{if(!await desktop.logout(savedUser))setBusy(false)}catch(e){setMessage(String(e));setBusy(false)}}}>注销本机账号 / 切换账号</button>
    </>:!busy?<form onSubmit={start} autoComplete="off">
     <div className="tabs">{['扫码登录','手机号登录'].map((t,i)=><button type="button" key={t} aria-pressed={phone===!!i} onClick={()=>setPhone(!!i)}>{t}</button>)}</div>
     <ProxyField value={proxy} onChange={setProxy} onTested={setTested}/>
     <small>登录成功后为此账号记住端口，下次启动使用该代理。</small>
     <label>API ID<input name="api" type="number" min="1" max="2147483647" required/></label>
     <label>API Hash<input name="hash" type="password" pattern="[0-9a-fA-F]{32}" required autoComplete="off"/></label>
     {phone&&<label>手机号（含国家区号）<input name="phone" type="tel" placeholder="+86…" required/></label>}
     <button disabled={!ready}>{phone?'获取验证码':'生成登录二维码'}</button></form>:<>
     {step.event==='qr'&&step.token?<><h2>使用手机扫码</h2><QRCodeSVG value={'tg://login?token='+step.token} size={188} marginSize={4}/><p>Telegram → 设置 → 设备 → 连接桌面设备。过期后自动刷新。</p></>:step.event==='code'||step.event==='password'?<form onSubmit={e=>{e.preventDefault();void reply(step.event,String(new FormData(e.currentTarget).get('answer')))}}><label>{step.event==='code'?'Telegram 验证码':'二步验证密码'}<input autoFocus required autoComplete="off" type="password" name="answer"/></label><button>确认</button></form>:<p>{step.event==='flood'?`Telegram 要求等待 ${step.seconds} 秒`:'正在等待登录引擎…'}</p>}
     <button className="cancel" onClick={()=>void reply('cancel')}>取消登录</button></>}
     {message&&<p role="alert">{message}</p>}</article>
   </section>
  </main>
 </div>;
}
