import {useEffect, useState} from 'react';
import {desktop} from './desktop';

const GB = 1_000_000_000;
const time = (n:number) => [Math.floor(n/60),n%60].map(v=>String(v).padStart(2,'0')).join(':');
function minute(value:string) {
  const [h,m] = value.split(':').map(Number);
  return h*60+m;
}
export default function Quota({busy,updated}:{busy:boolean;updated:number}) {
  const [q,setQ] = useState<Awaited<ReturnType<typeof desktop.quota>>>();
  const [saving,setSaving] = useState(false);
  const [notice,setNotice] = useState('');
  const [refresh,setRefresh] = useState(0);
  useEffect(()=>{
    if(saving) return;
    let live=true;
    desktop.quota().then(v=>{if(live)setQ(v)},e=>{if(live)setNotice(String(e))});
    return ()=>{live=false};
  },[updated,refresh,saving]);
  async function backup(exporting:boolean,form:HTMLFormElement) {
    setSaving(true);
    try {
      const data=await desktop.quotaFile(exporting);
      if(data===null)return;
      if(data===true){setNotice('已备份已保存的额度和时段，不含账号和用量。');return}
      const [daily,monthly,start,end]=data;
      const fields={daily:daily/GB,monthly:monthly/GB,start:time(start),end:time(end)};
      for(const [key,value] of Object.entries(fields)) (form.elements.namedItem(key) as HTMLInputElement).value=String(value);
      setNotice('已载入预览，核对后点击保存额度才会生效。不会重置已用流量。');
    } catch(e) {setNotice(String(e))} finally {setSaving(false)}
  }
  async function save(form:HTMLFormElement) {
    const data=new FormData(form);
    const bytes=(key:string)=>Math.round(Number(data.get(key))*GB);
    setSaving(true);
    try {
      setQ(await desktop.quota([bytes('daily'),bytes('monthly'),minute(String(data.get('start'))),minute(String(data.get('end')))]));
      setNotice('已保存，下次派发时生效。');
    } catch(e) {setNotice(String(e))} finally {setSaving(false)}
  }
  return <details>
    <summary>下载额度与时段 · {q?`${q.day} UTC · 今日 ${q.today/GB} / ${q.daily/GB} GB · 本月 ${q.month/GB} / ${q.monthly/GB} GB`:'等待读取'}</summary>
    {q && <>
      <p className="queue-hint">本月已核实有效文件 {q.confirmed.toLocaleString()} 字节，预留未核实 {(q.month-q.confirmed).toLocaleString()} 字节。代理计费量未知。按 UTC 派发日预留整份文件，失败或中断保留预留额。</p>
      <form onSubmit={e=>{e.preventDefault();void save(e.currentTarget)}}>
        <fieldset disabled={busy||saving} className="queue-run">
          <legend>{q.open?'读取时允许派发':'读取时不在下载时段'} · 起止相同表示全天，支持跨午夜</legend>
          <label>每日 GB <input required name="daily" type="number" min="0.000000001" step="0.000000001" max="9000000" defaultValue={q.daily/GB}/></label>
          <label>每月 GB <input required name="monthly" type="number" min="0.000000001" step="0.000000001" max="9000000" defaultValue={q.monthly/GB}/></label>
          <label>开始 UTC <input required name="start" type="time" defaultValue={time(q.start)}/></label>
          <label>结束 UTC <input required name="end" type="time" defaultValue={time(q.end)}/></label>
          <button type="submit">保存额度</button>
          <button type="button" onClick={e=>void backup(true,e.currentTarget.form!)}>备份已保存额度</button>
          <button type="button" onClick={e=>void backup(false,e.currentTarget.form!)}>载入额度预览</button>
        </fieldset>
      </form>
    </>}
    <button type="button" disabled={saving} onClick={()=>{setNotice('');setRefresh(n=>n+1)}}>刷新用量</button>
    <span role="status">{notice}</span>
  </details>;
}
