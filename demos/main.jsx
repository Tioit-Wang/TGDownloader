import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { resetDemo } from './shared';

const demos = {
  semi: ['Semi Design', () => import('./semi/App.jsx')],
  arco: ['Arco Design', () => import('./arco/App.jsx')],
  antd: ['Ant Design 6', () => import('./antd/App.jsx')],
  mantine: ['Mantine', () => import('./mantine/App.jsx')],
};
const params = new URLSearchParams(location.search);
const known = id => Object.hasOwn(demos, id);
const keys = Object.keys(demos);
const root = createRoot(document.querySelector('#root'));
const frame = params.get('demo');
const current = known(params.get('lib')) ? params.get('lib') : 'semi';
const theme = () => sessionStorage.getItem('tg-ui-dark') === '1';

function Comparison() {
  const [left, setLeft] = useState(current);
  const [right, setRight] = useState(known(params.get('vs')) && params.get('vs') !== current ? params.get('vs') : '');
  const [dark, setDark] = useState(theme);
  const [generation, reset] = useState(0);
  function choose(a, b) {
    if (a === b) b = left;
    setLeft(a); setRight(b);
    history.replaceState(null, '', `?lib=${a}${b ? '&vs='+b : ''}`);
  }
  function toggleTheme() {
    sessionStorage.setItem('tg-ui-dark', dark ? '0' : '1');
    setDark(!dark);
  }
  return <div className="comparison" data-dark={dark}>
    <header>
      <strong>组件库对比</strong>
      <nav aria-label="选择组件库">{keys.map(id => <button key={id} aria-pressed={left === id} onClick={() => choose(id, right)}>{demos[id][0]}</button>)}</nav>
      <select aria-label="并排对比" value={right} onChange={e => choose(left, e.target.value)}>
        <option value="">单独查看</option>
        {keys.filter(id => id !== left).map(id => <option key={id} value={id}>对比 {demos[id][0]}</option>)}
      </select>
      <button onClick={toggleTheme}>{dark ? '浅色' : '深色'}</button>
      <button title="重置模拟数据和筛选条件" onClick={() => { resetDemo(); reset(generation + 1); }}>重置</button>
    </header>
    <main>{[left, right].filter(Boolean).map((id,i) => <section key={`${generation}-${i}`}>
      {right && <h2>{demos[id][0]}</h2>}
      <iframe title={demos[id][0]} src={`?demo=${id}`} />
    </section>)}</main>
  </div>;
}

if (known(frame)) {
  document.title = `TG Downloader · ${demos[frame][0]}`;
  const { default: App } = await demos[frame][1]();
  const render = () => root.render(<App dark={theme()} />);
  window.addEventListener('storage', e => { if (e.key === 'tg-ui-dark') render(); });
  render();
} else {
  await import('./comparison.css');
  root.render(<Comparison />);
}
