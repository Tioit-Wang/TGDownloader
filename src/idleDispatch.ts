export type DispatchSignal = {
  account: string
  generation: number
  signal: 'activity' | 'tick' | 'stop'
}
export type DispatchStatus = { idle: boolean; queued: number; running: number; cooling: boolean; warning?: string|null }

// Rust owns the deadline. No synthetic scroll, focus, pointer jitter, or periodic
// refresh may reset it. Coalesce bursts but always report the trailing input.
export function startIdleDispatch(
  account: string,
  generation: number,
  send: (event: DispatchSignal) => Promise<unknown>,
  onError: (error: unknown) => void = () => console.warn('调度信号发送失败'),
) {
  const inputs = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'click']
  let done = false
  let pending = false
  let next: DispatchSignal['signal'] | undefined
  let timer: number | undefined
  let last = performance.now()
  let dirty = false
  const emit = async (signal: DispatchSignal['signal']) => {
    if (pending) {
      if (signal !== 'tick' || !next) next = signal
      return
    }
    pending = true
    try {
      await send({ account, generation, signal })
    } catch (error) {
      if (signal === 'activity') dirty = true
      onError(error)
    } finally {
      pending = false
      const queued = next
      next = undefined
      if (queued) void emit(queued === 'tick' && dirty ? 'activity' : queued)
    }
  }
  const activity = () => {
    timer = undefined
    dirty = false
    void emit('activity')
  }
  const input = (event: Event) => {
    if (done || !event.isTrusted) return
    const now = performance.now()
    const immediate = now - last >= 250
    last = now
    dirty = true
    if (timer !== undefined) window.clearTimeout(timer)
    if (immediate) activity()
    else timer = window.setTimeout(activity, 250)
  }
  inputs.forEach(type => window.addEventListener(type, input, { capture: true, passive: true }))
  activity()
  const interval = window.setInterval(() => {
    if (dirty) {
      if (timer === undefined) activity()
    } else if (performance.now() - last >= 60_000) void emit('tick')
  }, 1000)
  return () => {
    if (done) return
    done = true
    inputs.forEach(type => window.removeEventListener(type, input, true))
    window.clearInterval(interval)
    window.clearTimeout(timer)
    void emit('stop')
  }
}
