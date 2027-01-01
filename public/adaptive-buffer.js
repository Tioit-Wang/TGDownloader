// A policy owns one media generation. All durations are in media seconds unless noted.
(() => {
  function policy(options, change) {
    let level = options.level || 0, speed = options.speed || 1, bytesPerSecond = options.bitrate || 0;
    let rate = options.throughput || 0, measuredAt = performance.now();
    let run, stall, strikes = 0, counted = false, skipped = false, lastStrike = -Infinity;
    const recent = [];
    const select = next => {
      if (next === level) return;
      level = next;
      change(level);
    };
    const reset = () => { run = stall = undefined; counted = skipped = false; strikes = 0; recent.length = 0; };
    function sample(frame) {
      const now = performance.now()/1000;
      const {position, duration, bufferedUntil, starving, paused, waiting, ended} = frame;
      if (!bytesPerSecond && duration>0 && options.bytes>0) bytesPerSecond = options.bytes/duration;
      const ratio = rate && bytesPerSecond && now-measuredAt/1000<45 ? rate/(bytesPerSecond*speed) : null;
      const floor = ratio===null ? 0 : ratio<.8 ? 2 : ratio<1.1 ? 1 : 0;
      const ahead = Math.max(0,bufferedUntil-position);
      if (paused || ended || (waiting && !starving)) reset();
      else {
        if (floor>level) select(floor);
        if (starving && run!==undefined && (!duration || position<duration-.4)) {
          stall ??= now;
          const delay = now-stall, watched = stall-run;
          while (recent.length && recent[0].end<=now-30) recent.shift();
          const lost = recent.reduce((n,r)=>n+r.end-Math.max(now-30,r.start),delay);
          if (!counted && delay>=1 && (watched<8 || delay>watched || lost>=9)) {
            counted=true;
            strikes=now-lastStrike<30 ? strikes+1 : 1;
            lastStrike=now;
            if (strikes>=2) { select(Math.min(3,level+1)); strikes=0; }
          }
        } else if (!waiting) {
          if (stall!==undefined) {
            if (!counted && now-stall>=1) strikes=0;
            recent.push({start:stall,end:now});
            run=stall=undefined; counted=skipped=false;
          }
          run ??= now;
          if (level>floor && now-run>=120 && ahead>=8*speed) { select(level-1); run=now; strikes=0; }
        }
      }
      const remaining = duration>0 ? Math.max(0,duration-position) : Infinity;
      const target = Math.min(remaining,[1.5,4,8,15][level]*Math.max(1,speed));
      const enhanced = level>0 && stall!==undefined && !skipped && now-stall<25;
      // Leave headroom for packet overhead and variable bitrate. Quantize the
      // tail so each frame does not restart the scheduler's stability timer.
      const capacity = bytesPerSecond>0 ? (16<<level)*1024*1024*.7/bytesPerSecond : Infinity;
      const reserve = Math.min(remaining,capacity,(8<<level)*Math.max(1,speed));
      return {level, target, ahead, enhanced, reserve:Math.floor(reserve)};
    }
    return {sample,reset,skip(){ skipped=true; }, speed(v){speed=v;}, measure(v){rate=v;measuredAt=performance.now();}};
  }
  window.tgdAdaptive = {policy};
})();
