// Executed in Chromium before React mounts. Reuse tracking's empty workspace IPC only.
export default function installCatalog(installWorkspace) {
  installWorkspace();
  const native = window.__TAURI_INTERNALS__;
  const workspace = native.invoke;
  const mode = location.search.slice(1), lost = mode === 'lost';
  const dialog = {id: '-201', title: 'T2_fixture', kind: 'supergroup', username: null,
    archived: false, favorite: false, protected: false};
  const peer = dialog.id, root = 'T2-sandbox', account = '202';
  const remote = lost ? 'denied' : mode === 'deleted' ? 'deleted' : 'normal';
  const handle = 2 ** 51 + 1;
  let leases = 0;
  const rows = (mode === 'deleted' ? [12] : [12, 11]).map((id, i) => ({
    peer, line: i + 1, message_id: id, media_id: `document:${id}`, kind: 'video',
    name: `fixture-${id}.mp4`, size: 4096, width: 320, height: 180, duration: 2, date: 1700000000 + id,
    catalog: {remote, local: i ? 'none' : 'available', versions: 1, version: `document:${id}`, item: 0, sources: i ? [] : [`document:${id}`]},
    ...(remote === 'normal' ? {} : {downloadBlocked: '远端不可用'}),
  }));
  const probe = window.catalogProbe = {mode, trace: [], failures: [], fixture: window.trackingProbe.violations};
  const gate = Promise.withResolvers();
  probe.rejectRemote = gate.resolve;
  const {trace, failures} = probe;
  native.convertFileSrc = (id, protocol) => {
    if (protocol !== 'tgdvideo' || id !== String(handle) || leases < 1) failures.push('wrong-handle');
    trace.push('video-url');
    return probe.url;
  };
  native.invoke = async (cmd, args = {}) => {
    const scoped = args.account === account && args.peer === peer && args.root === root;
    switch (cmd) {
      case 'login_state': return {...await workspace(cmd), user: account};
      case 'tracking_check':
        if (!lost || !trace.includes('open') || trace.includes('check') || args.account !== account || args.peer !== peer ||
            args.generation !== 1 || args.revision !== 1 || args.proxy !== '127.0.0.1:1') break;
        trace.push('check');
        return {status: 'unavailable', permission: 'lost', revision: 1};
      case 'report_playback': {
        const s = args.sample;
        if ((lost || mode === 'deleted') && s && typeof s.session === 'string' && Number.isInteger(s.seq) &&
            Number.isFinite(s.buffered) && ['connecting', 'waiting', 'playing', 'ended'].includes(s.phase)) return;
        break;
      }
      case 'plugin:event|listen':
        if (['cadence-committed', 'cadence-cover'].includes(args.event)) return args.handler;
        break;
      case 'sync_center':
        if (args.account === account && args.generation === 1 && args.root === root && args.peer === null && args.action === 'snapshot')
          return {account, generation: 1, root, sequence: 1, groups: []};
        break;
      case 'cadence_focus':
        if (args.account === account && args.generation === 1 && args.manual === false && args.visit === null && (args.peer === null || args.peer === peer)) return;
        break;
      case 'pick_root': if (args.restore) return {path: root, free: 100e9}; break;
      case 'idle_dispatch': if(args.account===account && args.generation===1 && ['activity','tick','stop'].includes(args.signal))return {idle:false,queued:0,running:0,cooling:false};break;
      case 'preview_cache': if(args.account===account && args.root===root && args.key?.peer===peer && args.value==null)return null;break;
      case 'catalog_preferences': if(scoped && args.settings==null)return {category:'media',sort:'newest',filenameOnly:false};break;
      case 'tracking_manage':
        if(args.action?.kind!=='visit'||args.generation!==1||args.revision!==1||args.peer!==peer)break;
      case 'tracking_list':
        if (args.account !== account) break;
        trace.push('tracking');
        return {generation: 1, groups: [{peer, dialog: structuredClone(dialog), removed: false,
          pinned: false, revision: 1, permission: lost ? 'lost' : 'allowed', trackedAt: 1, subscribed: false, pending: false}]};
      case 'list_groups':
        trace.push(mode === 'restart' ? 'no-dialogs' : 'dialogs');
        if (mode === 'restart') throw Error('fixture-offline');
        return {groups: [structuredClone(dialog)], me: {title: 'fixture', username: null, avatar: null}};
      case 'catalog_feed':
        if (!scoped || args.after != null) break;
        trace.push('feed');
        return {root, count: rows.length, bytes: rows.length * 4096, newest: 12, next: null, gaps: [],
          anchor: null, rows: structuredClone(rows)};
      case 'cadence_head':
        if (lost || mode === 'restart' || args.peer !== peer || args.proxy !== '127.0.0.1:1' || args.visit !== null || args.force !== false || 'before' in args) break;
        trace.push('remote');
        await gate.promise;
        trace.push('offline');
        throw Error('fixture-offline');
      case 'media_covers':
        if (lost || mode === 'restart' || args.peer !== peer) break;
        trace.push('covers');
        return args.choices.map(() => null);
      case 'catalog_local': {
        const f = args.file;
        if (!scoped || f?.key?.message !== 12 || f?.key?.item !== 0 || f.version !== 'document:12' || f.source !== 'document:12') break;
        trace.push('local');
        leases++;
        return handle;
      }
      case 'catalog_release':
        if (args.id !== handle || !leases) break;
        leases--; trace.push('release'); return;
      case 'preview_video': case 'download_preview': case 'enqueue_group': case 'tracking_prepare': break;
      case 'queue_action': if (args.action !== 'list') break; return workspace(cmd, args);
      default: return workspace(cmd, args);
    }
    failures.push(cmd);
    throw Error('blocked IPC');
  };
}

// Supply a fresh synthetic local clip to the real <video>, not a mocked play() method.
export async function makeClip() {
  const canvas = document.createElement('canvas');
  canvas.width = 320; canvas.height = 180;
  const ctx = canvas.getContext('2d');
  canvas.style.cssText = 'position:fixed;bottom:0;right:0;width:2px;height:2px;pointer-events:none';
  document.body.append(canvas);
  const stream = canvas.captureStream(0);
  const recorder = new MediaRecorder(stream, {mimeType: 'video/webm;codecs=vp8'});
  const chunks = [];
  recorder.ondataavailable = e => chunks.push(e.data);
  const done = new Promise(resolve => { recorder.onstop = resolve; });
  // The encoder can take seconds to start on a cold headless browser. Only count
  // frames after onstart; otherwise stop() can produce a zero-length blob.
  let frames = 0;
  recorder.onstart = () => { frames = 1; };
  recorder.start();
  for (let i = 0; i < 100 && frames < 15; i++) {
    ctx.fillStyle = `rgb(${i * 20 % 255},90,60)`;
    ctx.fillRect(0, 0, 320, 180);
    stream.getVideoTracks()[0].requestFrame();
    if (frames) frames++;
    await new Promise(resolve => setTimeout(resolve, 70));
  }
  recorder.stop(); await done;
  stream.getTracks().forEach(t => t.stop());
  canvas.remove();
  const url = URL.createObjectURL(new Blob(chunks, {type: 'video/webm'}));
  const sample = document.createElement('video');
  sample.src = url; sample.muted = true;
  await sample.play(); sample.pause();
  window.catalogProbe.url = url;
  document.addEventListener('playing', event => {
    if (event.target.currentSrc === url && event.target.videoWidth === 320) window.catalogProbe.trace.push('playing');
  }, true);
}

export async function exerciseCatalog() {
  const {mode, trace, failures, fixture, rejectRemote} = window.catalogProbe;
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const wait = async (check, label) => {
    for (let n = 0; n < 80; n++) {
      if (check()) return;
      await delay(50);
    }
    throw Error(label);
  };
  const visible = node => node?.checkVisibility({opacityProperty: true, visibilityProperty: true}) && node.offsetWidth > 0;
  const group = () => [...document.querySelectorAll('.group-open')].find(b => b.innerText.includes('T2_fixture'));
  const cards = () => [...document.querySelectorAll('.candidate-slot')].filter(visible);
  const card = id => cards().find(c => c.querySelector('.cg-id')?.textContent === `#${id}`);
  const expected = mode === 'deleted' ? [12] : [12, 11];
  const indexed = () => cards().length === expected.length && expected.every(id => card(id));
  try {
    await wait(() => trace.includes('tracking') && trace.includes(mode === 'restart' ? 'no-dialogs' : 'dialogs'), 'workspace');
    await delay(200);
    await wait(() => visible(group()) && !group().disabled, 'tracked-group-unavailable');
    trace.push('open'); group().click();
    await wait(() => trace.includes('feed') && indexed(), 'indexed-rows');
    trace.push(`rows:${cards().length}`);
    if (mode === 'restart') {
      await delay(650);
      if (!indexed()) failures.push('restart-rows-lost');
      return {trace, failures, fixture};
    }
    if (mode !== 'lost') {
      await wait(() => trace.includes('remote'), 'no-remote-verification');
      if (trace.indexOf('remote') < trace.indexOf('feed')) failures.push('remote-first');
      rejectRemote();
      await wait(() => trace.includes('offline') && document.body.innerText.includes('fixture-offline'), 'offline-not-shown');
    }
    await delay(350);
    if (!indexed()) throw Error('rows-lost');
    const reason = {offline: '暂时无法核验远端状态', deleted: '远端已确认删除', lost: '无权访问远端，重访前需重新核验权限'}[mode];
    for (const id of expected) {
      const mark = card(id).querySelector('.cg-meta [role="img"]');
      if (!visible(mark) || mark.title !== reason || mark.ariaLabel !== reason || !mark.textContent.trim()) failures.push(`status:${id}`);
      else trace.push(`mark:${id}`);
    }
    if (mode === 'offline') return {trace, failures, fixture};
    if (mode === 'lost') {
      for (const id of expected) if (!card(id).querySelector('.candidate-check:disabled')) failures.push(`download-enabled:${id}`);
      const face = card(11).querySelector('.cg-face');
      face.dispatchEvent(new MouseEvent('mouseover', {bubbles: true}));
      await delay(1400);
      face.dispatchEvent(new MouseEvent('mouseout', {bubbles: true}));
      trace.push('hover');
    }
    const play = card(12).querySelector('.candidate-open');
    if (!visible(play) || play.disabled) throw Error('play-unavailable');
    trace.push('click'); play.click();
    await wait(() => trace.includes('playing') && trace.lastIndexOf('local') > trace.indexOf('click'), 'local-playback');
    await delay(300);
    const close = document.querySelector('button[aria-label="关闭播放器"]');
    if (!close || close.disabled) throw Error('close-unavailable');
    trace.push('close'); close.click();
    const count = name => trace.filter(event => event === name).length;
    await wait(() => !close.isConnected && count('local') === count('release'), 'local-release');
  } catch (error) {
    if (error.name === 'TypeError') fixture.push('DOM-contract');
    else failures.push(error.message);
  } finally { rejectRemote(); }
  return {trace, failures, fixture};
}
