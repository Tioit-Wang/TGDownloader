// Shared by the media viewer and the optional detached WebView. One outstanding
// binary read per surface: slow paints skip stale frames rather than queue them.
(() => {
  function open(canvas, options, update, fallback) {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const session = crypto.randomUUID();
    const context = canvas.getContext('2d', {alpha: false});
    let disposed = false, first = true, frame = 0, epoch = 0, last = 0, previousFlags = -1;
    let sourceWidth = 0, sourceHeight = 0, seekTarget, seekDeadline = 0;
    let adaptive;
    if (options.remote && window.tgdAdaptive) {
      adaptive = window.tgdAdaptive.policy(options,level => control('buffer',level));
    }
    const deadline = setTimeout(fail, 15000);
    const opened = invoke('mpv_open', {...options, session});
    if (adaptive && options.level) control('buffer',options.level);
    function dispose() {
      if (disposed) return;
      disposed = true;
      cancelAnimationFrame(frame);
      clearTimeout(deadline);
      canvas.removeAttribute('data-active');
      canvas.width = canvas.height = 1;
      void opened.then(() => invoke('mpv_stop', {session})).catch(() => {});
    }
    function fail() {
      if (disposed) return;
      dispose();
      fallback();
    }
    function control(action, value) {
      if (disposed) return;
      if (action === 'seek' || action === 'pause') adaptive?.reset();
      if (action === 'speed') adaptive?.speed(value);
      if (action === 'skipBuffer') adaptive?.skip();
      if (action === 'seek') {
        ++epoch;
        seekTarget = value;
        seekDeadline = performance.now() + 2500;
      }
      void opened.then(() => disposed ? undefined : invoke('mpv_control', {session, action, value})).catch(fail);
    }
    async function pull() {
      if (disposed) return;
      const key = epoch;
      // Use the unrotated render box; quarter turns swap its width and height.
      const box = canvas.clientWidth ? {width:canvas.clientWidth, height:canvas.clientHeight} : canvas.parentElement.getBoundingClientRect();
      const width = Math.max(1, Math.min(sourceWidth || 1920, 1920, Math.ceil(box.width * devicePixelRatio)));
      const height = Math.max(1, Math.min(sourceHeight || 1920, 1920, Math.ceil(box.height * devicePixelRatio)));
      const bytes = await invoke('mpv_frame', {session, width, height});
      if (disposed) return;
      if (key === epoch) {
        const header = new DataView(bytes);
        const w = header.getUint32(0,true), h = header.getUint32(4,true);
        const position = header.getFloat64(8,true), duration = header.getFloat64(16,true);
        const bufferedUntil = header.getFloat64(24,true), flags = header.getUint32(32,true);
        sourceWidth = header.getUint32(36,true);
        sourceHeight = header.getUint32(40,true);
        const now = performance.now();
        if (seekTarget !== undefined && (Math.abs(position-seekTarget) < 0.8 || now > seekDeadline)) seekTarget = undefined;
        if (w && h && seekTarget === undefined) {
          if (!context || w > 1920 || h > 1920 || bytes.byteLength !== 48+w*h*4) throw Error('Invalid native frame');
          if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
          context.putImageData(new ImageData(new Uint8ClampedArray(bytes,48),w,h),0,0);
          canvas.dataset.active = 'true';
          clearTimeout(deadline);
        }
        if ((flags & 8) && first && !w) return fail();
        if (canvas.dataset.active && seekTarget === undefined && (first || flags !== previousFlags || now-last >= 100)) {
          if (!Number.isFinite(position) || !Number.isFinite(duration)) throw Error('Invalid native time');
          const paused = !!(flags & 2), waiting = !!(flags & 4), ended = !!(flags & 8);
          canvas.dataset.position = String(position);
          canvas.dataset.duration = String(duration);
          canvas.dataset.paused = String(paused);
          const state = {position,duration,bufferedUntil,paused,waiting,ended,first,starving:!!(flags & 16)};
          update({...state, adaptive:adaptive?.sample(state)});
          previousFlags = flags;
          first = false;
          last = now;
          if (ended) return;
        }
      }
      if (!disposed) frame = requestAnimationFrame(() => void pull().catch(fail));
    }
    void opened.then(pull).catch(fail);
    return {control,dispose,measure(rate){ if (!disposed) adaptive?.measure(rate); }};
  }
  window.tgdMpv = {open};
})();
