import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import vm from 'node:vm'

const source = readFileSync(new URL('../src/idleDispatch.ts', import.meta.url), 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
let now = 0, id = 0
const listeners = new Map(), timers = new Map(), events = []
const window = {
  addEventListener(type, fn) { listeners.set(type, fn) },
  removeEventListener(type, fn) { assert.equal(listeners.get(type), fn); listeners.delete(type) },
  setTimeout(fn, ms) { timers.set(++id, { fn, at: now + ms }); return id },
  setInterval(fn, ms) { timers.set(++id, { fn, at: now + ms, ms }); return id },
  clearInterval(key) { timers.delete(key) }, clearTimeout(key) { timers.delete(key) },
}
const exports = {}
vm.runInNewContext(js.outputText, { exports, window, performance: { now: () => now } })
const flush = () => new Promise(resolve => setImmediate(resolve))
async function advance(ms) {
  const end = now + ms
  for (;;) {
    const first = [...timers.entries()].sort((a,b) => a[1].at - b[1].at)[0]
    if (!first || first[1].at > end) break
    const [key, timer] = first
    now = timer.at
    if (timer.ms) timer.at += timer.ms
    else timers.delete(key)
    timer.fn()
    await flush()
  }
  now = end
}
let resolveTick
const stop = exports.startIdleDispatch('1', 2, async event => {
  assert.equal(event.account, '1'); assert.equal(event.generation, 2)
  events.push(event.signal)
  if (event.signal === 'tick' && !resolveTick) await new Promise(resolve => { resolveTick = resolve })
})
await advance(59000)
assert.deepEqual(events, ['activity'])
assert(!listeners.has('mousemove') && !listeners.has('scroll'))
listeners.get('click')({ isTrusted: false })
await advance(1000)
assert.deepEqual(events, ['activity','tick'])
console.log('UI_ASSERT synthetic ignored; 59s no tick; 60s tick')
listeners.get('pointerdown')({ isTrusted: true })
resolveTick(); await flush()
assert.deepEqual(events, ['activity','tick','activity'])
console.log('UI_ASSERT input during IPC serialized; account and generation preserved')
for (const type of ['wheel','keydown','touchstart']) listeners.get(type)({ isTrusted: true })
await advance(250)
assert.equal(events.length,4); assert.equal(events[3],'activity')
await advance(59000); assert.equal(events.length,4)
console.log('UI_ASSERT burst trailing activity, no premature idle')
stop(); stop(); await flush()
assert.equal(listeners.size + timers.size,0); assert.equal(events[4],'stop'); assert.equal(events.length,5)
console.log('UI_ASSERT idempotent stop removes all handlers and timers')
