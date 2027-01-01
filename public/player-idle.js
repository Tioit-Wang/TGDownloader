'use strict';
// Both WebViews use the same pointer sequence. Decide at press, before focus
// changes or a long press can erase the intent to reveal hidden controls.
window.tgdPlayerIdle = (root, stage) => {
  const events = new AbortController();
  const listen = (el, name, fn) => el.addEventListener(name, fn, {capture:true, signal:events.signal});
  let timer, wokeUntil = 0, consume = false, pressed = false;
  function hide() {
    if (CSS.supports('selector(select:open)') && root.querySelector('select:open')) return schedule();
    root.dataset.idle = 'true';
  }
  function schedule() {
    clearTimeout(timer);
    if (!pressed) timer = setTimeout(hide, 2800);
  }
  function wake() {
    delete root.dataset.idle;
    schedule();
  }
  listen(root, 'pointermove', () => {
    if (root.dataset.idle) wokeUntil = performance.now() + 300;
    wake();
  });
  listen(root, 'pointerdown', e => {
    pressed = true;
    consume = e.button === 0 && stage.contains(e.target) && (!!root.dataset.idle || performance.now() < wokeUntil);
    wokeUntil = 0;
    wake();
  });
  function release() {
    if (!pressed) return;
    pressed = false;
    schedule();
  }
  listen(window, 'pointerup', release);
  listen(window, 'pointercancel', release);
  listen(window, 'blur', release);
  listen(root, 'click', e => {
    if (consume && stage.contains(e.target)) {
      e.preventDefault();
      e.stopPropagation();
    }
    consume = false;
  });
  listen(window, 'keydown', wake);
  listen(root, 'focusin', wake);
  listen(root, 'wheel', wake);
  schedule();
  return () => { events.abort(); clearTimeout(timer); delete root.dataset.idle; };
};
