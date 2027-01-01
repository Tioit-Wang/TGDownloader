// Inject before main.tsx: keep the actual Tauri JS bindings, replace only native IPC.
export default function installTrackingFixture() {
  const mixed = location.search === '?mixed';
  const user = 'T1-fixture', root = 'T1-sandbox', proxy = '127.0.0.1:1';
  const labels = ['favorite', 'removed', 'restricted', 'protected', 'allowed'];
  const dialogs = labels.map((label, i) => ({
    id: String(-101 - i), title: `T1_${label}_fixture`, kind: 'supergroup', username: null,
    archived: false, favorite: i === 0, protected: label === 'protected',
  }));
  // Only access status vetoes warming; forwarding policy is independent.
  const groups = mixed ? dialogs.slice(1).map(dialog => ({
    peer: dialog.id, dialog, removed: dialog === dialogs[1], pinned: false, revision: 1,
    permission: dialog === dialogs[2] ? 'restricted' : 'allowed', trackedAt: 1, subscribed: false,
  })) : [];
  const legacy = [{id: 1, revision: 1, peer: dialogs[0].id, root, paused: false, runs: [],
    options: {mode: 'recent', count: 1, ascending: false, formats: [], minBytes: 0, maxBytes: 1024, layout: '{group}/{file}'},
    schedule: {mode: 'interval', value: 60, due: 1, proxy}}];
  const trace = [], violations = [];
  const state = window.trackingProbe = {trace, violations};
  state.visible = () => labels.filter((_, i) => document.body.innerText.includes(dialogs[i].title));
  let callback = 0;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {unregisterListener() {}};
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    transformCallback: () => ++callback, unregisterCallback() {},
    async invoke(cmd, args = {}) {
      if (cmd === 'network_totals') return [0, 0];
      const peer = args.group ?? args.peer;
      const label = labels[dialogs.findIndex(row => row.id === peer)] ?? 'unknown';
      const now=performance.now();
      if(cmd==='idle_dispatch'&&args.signal==='activity')state.lastInput=now;
      if(cmd==='idle_dispatch'&&args.signal==='tick'&&!(now-state.lastInput>=59990))violations.push('tick-before-60s');
      const resource = cmd === 'preview_links' || cmd === 'media_covers';
      const event = resource ? `${cmd}:${label}` : args.action ? `${cmd}:${args.action}` : cmd;
      trace.push(event);
      if (resource && (!mixed || !['allowed','protected'].includes(label))) violations.push(event);
      if (resource && args.idle!==true) violations.push('missing-idle-lane');
      if(resource&&!(now-state.lastInput>=60000))violations.push('resource-before-60s');
      switch (cmd) {
        case 'plugin:event|listen': if(typeof args.event==='string'&&Number.isInteger(args.handler))return args.handler;break;
        case 'plugin:event|unlisten': if(Number.isInteger(args.eventId))return;break;
        case 'sync_center':
          if(args.account===user&&args.root===root&&args.generation===1&&args.action==='snapshot'&&args.peer===null)
            return {account:user,generation:1,sequence:1,paused:false,groups:[],downloadBps:0,playbackBps:0,backgroundBps:0};
          break;
        case 'cadence_focus': if(args.account===user&&args.generation===1&&args.peer===null&&args.visit===null)return;break;
        case 'desktop_version': return '1.1-fixture';
        case 'login_state': return {user, proxy, pending: false};
        case 'pick_root': if (args.restore) return {path: root, free: 100e9}; break;
        case 'volume_settings': if (args.reserveGib == null) return {reserveGib:5,status:{free:100e9,reserve:5*2**30,committed:0,requested:0,allowed:true,warning:false,reason:null},error:null}; break;
        case 'tracking_list': if (args.account === user) return structuredClone({generation: 1, groups}); break;
        case 'idle_dispatch': if(args.account===user&&args.generation===1&&['activity','tick','stop'].includes(args.signal))return {idle:args.signal==='tick'&&now-state.lastInput>=60000,queued:0,running:0,cooling:false};break;
        case 'preview_cache': if(args.account===user&&args.root===root&&[dialogs[3].id,dialogs[4].id].includes(args.key?.peer)&&args.value==null)return null;break;
        case 'list_groups': return {groups: structuredClone(dialogs), me: {title: 'fixture', username: null, avatar: null}};
        case 'queue_action': if (args.action === 'list') return {rows: [], changed: 0}; break;
        case 'download_quota': if (!args.settings) return {daily: 0, monthly: 0, start: 0, end: 0, today: 0, month: 0, confirmed: 0, day: '', open: true}; break;
        case 'bot_control': case 'web_control': if (args.action === 'status') return {running: false, status: 'offline'}; break;
        case 'media_groups': return [];
        case 'media_page': return {rows: [], more: false};
        case 'preview_links': return {root, count: 1, bytes: 32, rows: [
          {peer, line: 1, kind: 'photo', message_id: 1, media_id: '7', size: 32},
        ]};
        case 'media_covers': return args.choices.map(() => null);
        case 'subscriptions': case 'subscription_action': violations.push(event); return structuredClone(legacy);
      }
      // Fail even if React handles the rejection (scans, enqueue, dispatch, unknown writes).
      violations.push(event);
      throw Error('unexpected IPC: ' + cmd);
    },
  };
}

export async function exerciseTracking() {
  const {trace, violations, visible} = window.trackingProbe;
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const wait = async (check, label) => {
    const start = performance.now();
    while (!check()) {
      if (performance.now() - start > 10000) throw Error(label);
      await delay(40);
    }
  };
  try {
    await wait(() => ['login_state', 'tracking_list', 'list_groups', 'queue_action:list'].every(k => trace.includes(k)), 'workspace');
    const mixed=location.search==='?mixed';
    // Real browser clock; hold the original allowed head and cover assertions past the new threshold.
    await delay(59000);
    if(trace.some(event=>/^(preview_links|media_covers):/.test(event)))violations.push('early-work');
    trace.push('59s:no-preheat');
    await delay(15000); // Two verified heads and covers, one operation per idle tick.
    const initial = visible();
    trace.push(`initial[${initial}]`);
    const home = document.querySelector('nav [aria-current="page"]');
    const buttons = [...home.closest('nav').querySelectorAll('button')];
    if (buttons.length!==7||buttons.slice(0,3).map(b=>b.ariaLabel).join()!=='工作台,搜索,下载中心') throw Error('navigation coverage');
    for (const button of [...buttons.filter(b => b !== home), home]) {
      if (!button.checkVisibility()) throw Error('hidden navigation');
      button.click();
      await wait(() => button.ariaCurrent === 'page', 'active navigation');
      if(button.ariaLabel==='搜索'){
        await wait(()=>document.querySelector('.search-page .ms-empty')?.checkVisibility(),'independent search');
        if(document.querySelector('.group-column').checkVisibility()||document.querySelector('.group-column input[type=search]'))throw Error('search sidebar');
        if(!mixed&&!document.querySelector('.ms-empty').textContent.includes('尚未跟踪群组'))throw Error('empty search guidance');
      }
      trace.push(`nav${buttons.indexOf(button)}`);
      await delay(400);
    }
    await delay(7200);
    const returned = visible();
    trace.push(`returned[${returned}]`);
    for (const list of [initial, returned]) {
      if (location.search === '?mixed') {
        if (!list.includes('allowed') || list.includes('favorite') || list.includes('removed')) violations.push('main-list');
      } else if (list.length) violations.push('empty-list');
    }
    if (location.search === '?mixed') {
      for (const event of ['preview_links:protected', 'media_covers:protected', 'preview_links:allowed', 'media_covers:allowed']) {
        if (!trace.includes(event)) violations.push(`missing ${event}`);
      }
    }
  } catch (error) { violations.push(error.message); }
  return {trace, violations};
}
