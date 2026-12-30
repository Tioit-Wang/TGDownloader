import {useEffect, useState} from 'react';
import {desktop, type IdlePolicy} from './desktop';
import './IdleLimit.css';

const modes = {
  auto: ['自动调节', '根据网络状况调整速度。'],
  unlimited: ['不限制', '仍会为播放让路，并遵守平台等待时间和并发限制。'],
  custom: ['自定义速度', '所有闲时任务共享此上限。'],
  off: ['关闭', '停止闲时加载，不影响主动浏览。'],
} as const;

export default function IdleLimit() {
  const [mode, setMode] = useState<IdlePolicy['mode']>('auto');
  const [speed, setSpeed] = useState('512');
  const [state, setState] = useState<'loading'|'failed'|'ready'|'saving'|'saved'|'error'>('loading');
  const [retry, setRetry] = useState(0);
  function display(policy: IdlePolicy) {
    setMode(policy.mode);
    setSpeed(String(policy.kib || 512));
  }
  useEffect(() => {
    let live = true;
    setState('loading');
    void desktop.idleLimit().then(policy => {
      if (live) { display(policy); setState('ready'); }
    }, () => { if (live) setState('failed'); });
    return () => { live = false; };
  }, [retry]);
  const kib = Number(speed);
  const valid = Number.isInteger(kib) && kib >= 1 && kib <= 102400;
  const invalid = mode === 'custom' && !valid;
  const saving = state === 'saving';
  async function save() {
    if (invalid || saving) return;
    setState('saving');
    try {
      display(await desktop.setIdleLimit({mode, kib: valid ? kib : 512}));
      setState('saved');
    } catch { setState('error'); }
  }
  return <section className="idle-limit">
    <h2>闲时加载限速</h2>
    {state === 'loading' ? <p role="status">正在读取设置…</p> : state === 'failed' ?
      <p role="alert">无法读取闲时设置。<button type="button" className="plain" onClick={() => setRetry(n => n + 1)}>重试</button></p> : <>
      <div className="idle-limit-controls">
        <select aria-label="闲时加载限速" value={mode} disabled={saving} onChange={e => {
          setMode(e.target.value as IdlePolicy['mode']); setState('ready');
        }}>
          {Object.entries(modes).map(([key, [label]]) => <option key={key} value={key}>{label}</option>)}
        </select>
        {mode === 'custom' && <label><input aria-label="闲时共享速度" type="number" min={1} max={102400} step={1}
          disabled={saving} value={speed} aria-invalid={invalid} onChange={e => {setSpeed(e.target.value); setState('ready');}}/> KiB/s</label>}
        <button type="button" disabled={saving || invalid} onClick={save}>{saving ? '保存中…' : '保存闲时设置'}</button>
        {state === 'saved' && <span role="status">已保存</span>}
      </div>
      <p>{modes[mode][1]}此设置不改变正式下载的限速。</p>
      {invalid && <p role="alert">请输入 1 至 102400 之间的整数。</p>}
      {state === 'error' && <p role="alert">保存失败，请重试。</p>}
    </>}
  </section>;
}
