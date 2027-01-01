import { useEffect, useState } from 'react';

const groups = ['全部群组', '山野记录', '城市漫游', '自然影像'];
// The filenames are the original Unsplash image IDs. Only local assets are requested.
const media = [
  ['1470770841072-f978cf4d019e', '多洛米蒂 · 湖边的清晨.mp4', 1, '04:26', '238 MB'],
  ['1519501025264-65ba15a82390', '纽约上空，黄昏航拍.mov', 2, '02:18', '164 MB'],
  ['1507525428034-b723cf961d3e', '海岸线 03｜潮汐与白沙.mp4', 3, '12:05', '1.2 GB'],
  ['1470071459604-3b5ec3a7fe05', '雨后的山谷 · 延时摄影.mp4', 1, '01:42', '92 MB'],
  ['1464822759023-fed622ff2c3b', '穿越雪线：阿尔卑斯徒步影像记录（完整版）.mp4', 1, '23:47', '2.8 GB'],
  ['1477959858617-67f85cf4f1df', '芝加哥建筑漫步 02.mp4', 2, '08:13', '536 MB'],
  ['1441974231531-c6227db76b6e', '森林穿行 · 环境声采集.mov', 3, '05:34', '320 MB'],
  ['1470252649378-9c29740c9fa8', '日出前的十分钟.mp4', 3, '10:00', '785 MB'],
  ['1500530855697-b586d89ba3ee', '公路日记｜向西出发.mp4', 1, '06:28', '412 MB'],
  ['1472396961693-142e6e269027', '林间偶遇 · 野生动物观察.mp4', 3, '03:22', '207 MB'],
  ['1462331940025-496dfbfc7564', '城市之外的夜空.mp4', 2, '07:51', '620 MB'],
  ['1476610182048-b716b8518aae', '冰岛南岸 · 风与水.mp4', 1, '09:17', '909 MB'],
].map(([image, title, source, duration, size], index) => ({
  id: index + 1, title, group: groups[source], duration, size,
  cover: `${import.meta.env.BASE_URL}covers/${image}.jpg`,
}));

const initial = {
  page: '工作台', group: groups[0], view: '网格', query: '', picked: [],
  // Fixed snapshots keep the comparison stable even when switching libraries.
  tasks: { 2: ['下载中', 68], 5: ['已暂停', 32], 7: ['下载中', 9], 10: ['已完成', 100] },
};
const key = 'tg-ui-comparison.v1';
export function resetDemo() { sessionStorage.removeItem(key); }

export function useDemo() {
  useEffect(() => {
    // sessionStorage events synchronize sibling frames, never other tabs.
    const sync = e => {
      if (e.key === key) setState(JSON.parse(sessionStorage.getItem(key) || 'null') ?? initial);
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const [state, setState] = useState(() => JSON.parse(sessionStorage.getItem(key) || 'null') ?? initial);
  const [preview, setPreview] = useState(null);
  const { page, group, view, query, tasks, picked: selected } = state;
  function update(changes) {
    const next = { ...state, ...changes };
    sessionStorage.setItem(key, JSON.stringify(next));
    setState(next);
  }
  const rows = media.filter(item => (page === '工作台' || tasks[item.id]) &&
    (group === groups[0] || item.group === group) &&
    item.title.toLowerCase().includes(query.trim().toLowerCase())
  ).map(item => {
    const [status, progress] = tasks[item.id] ?? ['未下载', 0];
    return { ...item, status, progress };
  });
  const available = rows.filter(item => !tasks[item.id]).map(item => item.id);
  const pick = picked => update({ picked });
  return {
    page, groups, group, query, view, rows, selected, preview, setPreview,
    setPage: page => update({ page, group: groups[0], query: '', picked: [] }),
    setGroup: group => update({ group, query: '', picked: [] }),
    setQuery: query => update({ query, picked: [] }),
    setView: view => update({ view }),
    toggle(id) {
      if (available.includes(id)) pick(selected.includes(id) ? selected.filter(x => x !== id) : [...selected, id]);
    },
    selectAll: () => pick(selected.length === available.length ? [] : available),
    invert: () => pick(available.filter(id => !selected.includes(id))),
    enqueue() {
      if (!selected.length) return;
      const next = { ...tasks };
      for (const id of selected) next[id] = ['下载中', 0];
      update({ tasks: next, picked: [], page: '下载队列', query: '', group: groups[0] });
    },
    pause(id) {
      const task = tasks[id];
      if (!task || task[0] === '已完成') return;
      update({ tasks: { ...tasks, [id]: [task[0] === '已暂停' ? '下载中' : '已暂停', task[1]] } });
    },
  };
}
