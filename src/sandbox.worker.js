// Classic worker. The iframe that starts it is an opaque sandbox with
// `default-src 'none'`. This script then removes web APIs from the global
// object before running page code. Lexical bindings below stay unreachable
// to `Function` and `eval`.
'use strict'

const postToHost = postMessage.bind(self)
const onMessage = addEventListener.bind(self)
const setTimeout_ = setTimeout.bind(self)
const clearTimeout_ = clearTimeout.bind(self)
const setInterval_ = setInterval.bind(self)
const clearInterval_ = clearInterval.bind(self)
const queueMicrotask_ = queueMicrotask.bind(self)
const console_ = console
const consoleSafe = Object.freeze({
  log: console_.log.bind(console_),
  info: console_.info.bind(console_),
  warn: console_.warn.bind(console_),
  error: console_.error.bind(console_),
  debug: console_.debug.bind(console_),
})

const KEEP = new Set([
  'Object',
  'Function',
  'Array',
  'Number',
  'String',
  'Boolean',
  'Symbol',
  'BigInt',
  'Math',
  'JSON',
  'Date',
  'Promise',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'WeakRef',
  'FinalizationRegistry',
  'RegExp',
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'AggregateError',
  'ArrayBuffer',
  'DataView',
  'Proxy',
  'Reflect',
  'Intl',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
  'decodeURI',
  'decodeURIComponent',
  'encodeURI',
  'encodeURIComponent',
  'NaN',
  'Infinity',
  'undefined',
  'globalThis',
  'self',
  'Int8Array',
  'Uint8Array',
  'Uint8ClampedArray',
  'Int16Array',
  'Uint16Array',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
  'BigInt64Array',
  'BigUint64Array',
  'Atomics',
])

function neuter(obj) {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (KEEP.has(key)) continue
    const desc = Object.getOwnPropertyDescriptor(obj, key)
    if (!desc?.configurable) continue
    try {
      delete obj[key]
    } catch {
      // A non-deletable web API stays, but the iframe CSP and opaque origin
      // still keep it off the host network and the host storage.
    }
  }
}

for (
  let obj = self;
  obj && obj !== Object.prototype;
  obj = Object.getPrototypeOf(obj)
) {
  neuter(obj)
}

self.console = consoleSafe

// Timers the page sees. The host can pause them; in-flight awaits still finish.
let paused = false
let nextTimer = 1
const timers = new Map()
const microtasks = []
const held = []
const pauseHooks = new Set()
const resumeHooks = new Set()

function schedule(entry) {
  if (paused) return
  if (entry.kind === 'timeout') {
    entry.native = setTimeout_(() => {
      if (paused || !timers.has(entry.id)) return
      timers.delete(entry.id)
      entry.fn.apply(undefined, entry.args)
    }, entry.left)
    return
  }
  entry.native = setInterval_(() => {
    if (paused || !timers.has(entry.id)) return
    entry.fn.apply(undefined, entry.args)
  }, entry.ms)
}

function armTimer(kind, fn, ms, args) {
  if (typeof fn !== 'function') return 0
  const delay = Math.max(0, Number(ms) || 0)
  const id = nextTimer++
  const entry = {
    id,
    kind,
    fn,
    args,
    native: 0,
    ms: delay,
    left: delay,
    due: Date.now() + delay,
  }
  timers.set(id, entry)
  schedule(entry)
  return id
}

function clearTimer(id) {
  const entry = timers.get(id)
  if (!entry) return
  timers.delete(id)
  if (entry.kind === 'timeout') clearTimeout_(entry.native)
  else clearInterval_(entry.native)
}

self.setTimeout = (fn, ms, ...args) => armTimer('timeout', fn, ms, args)
self.clearTimeout = clearTimer
self.setInterval = (fn, ms, ...args) => armTimer('interval', fn, ms, args)
self.clearInterval = clearTimer
self.queueMicrotask = (fn) => {
  if (typeof fn !== 'function') return
  if (paused) microtasks.push(fn)
  else queueMicrotask_(fn)
}

function pauseRuntime() {
  if (paused) return
  paused = true
  const now = Date.now()
  for (const entry of timers.values()) {
    if (entry.kind === 'timeout') {
      clearTimeout_(entry.native)
      entry.left = Math.max(0, entry.due - now)
    } else {
      clearInterval_(entry.native)
    }
    entry.native = 0
  }
  for (const cb of pauseHooks) {
    try {
      cb()
    } catch (err) {
      report(err)
    }
  }
}

function resumeRuntime() {
  if (!paused) return
  paused = false
  const now = Date.now()
  for (const entry of timers.values()) {
    if (entry.kind === 'timeout') entry.due = now + entry.left
    schedule(entry)
  }
  for (const task of microtasks.splice(0)) queueMicrotask_(task)
  for (const message of held.splice(0)) {
    try {
      dispatch(message)
    } catch (err) {
      report(err)
    }
  }
  for (const cb of resumeHooks) {
    try {
      cb()
    } catch (err) {
      report(err)
    }
  }
}

let nextRpc = 1
const pending = new Map()

function rpc(message) {
  const id = nextRpc++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    try {
      postToHost({ t: 'rpc', id, ...message })
    } catch (err) {
      pending.delete(id)
      reject(err)
    }
  })
}

const host = (method, args) => rpc({ ns: 'host', method, args })
const kernel = (service, method, args) =>
  rpc({ ns: 'kernel', service, method, args })

const ops = []
let opResolvers = []
let flushQueued = false

function flush() {
  flushQueued = false
  if (!ops.length) return
  const batch = ops.splice(0)
  const resolvers = opResolvers
  opResolvers = []
  const done = (err) => {
    for (const resolve of resolvers) resolve(err)
  }
  host('mutate', [batch]).then(
    () => done(),
    (err) => done(err),
  )
}

function enqueue(op) {
  return new Promise((resolve, reject) => {
    ops.push(op)
    opResolvers.push((err) => (err ? reject(err) : resolve()))
    if (!flushQueued) {
      flushQueued = true
      queueMicrotask_(flush)
    }
  })
}

function read(fn) {
  flush()
  return fn()
}

const listeners = new Map()
const byHostId = new Map()

function on(ref, type, cb) {
  const key = `${ref}:${type}`
  let group = listeners.get(key)
  if (!group) {
    const set = new Set()
    flush()
    const hid = host('listen', [ref, type]).then((id) => {
      byHostId.set(id, set)
      return id
    })
    hid.catch(() => {})
    group = { set, hid }
    listeners.set(key, group)
  }
  group.set.add(cb)
}

function off(ref, type, cb) {
  const key = `${ref}:${type}`
  const group = listeners.get(key)
  if (!group?.set.delete(cb)) return
  if (group.set.size) return
  listeners.delete(key)
  group.hid
    .then((id) => {
      byHostId.delete(id)
      return host('unlisten', [id])
    })
    .catch(() => {})
}

function el(ref) {
  return {
    ref,
    text: (value) =>
      value === undefined
        ? read(() => host('getText', [ref]))
        : enqueue({ op: 'setText', ref, value }),
    html: (value) => enqueue({ op: 'setHTML', ref, value }),
    attr: (name, value) =>
      value === undefined
        ? read(() => host('getAttr', [ref, name]))
        : enqueue({ op: 'setAttr', ref, name, value }),
    css: (prop, value) => enqueue({ op: 'setStyle', ref, prop, value }),
    $: (selector) =>
      read(() => host('query', [ref, selector])).then((found) =>
        found === null ? null : el(found),
      ),
    $$: (selector) =>
      read(() => host('queryAll', [ref, selector])).then((refs) =>
        refs.map(el),
      ),
    release: () => enqueue({ op: 'release', ref }),
    on: (type, cb) => on(ref, type, cb),
    off: (type, cb) => off(ref, type, cb),
  }
}

const busLocal = new Map()

function busOn(topic, cb) {
  let set = busLocal.get(topic)
  if (!set) {
    set = new Set()
    busLocal.set(topic, set)
    kernel('bus', 'subscribe', [topic]).catch((err) => {
      if (busLocal.get(topic) === set) busLocal.delete(topic)
      report(err)
    })
  }
  set.add(cb)
}

function busOff(topic, cb) {
  const set = busLocal.get(topic)
  if (!set?.delete(cb)) return
  if (set.size) return
  busLocal.delete(topic)
  kernel('bus', 'unsubscribe', [topic]).catch(() => {})
}

function report(err) {
  const message = err instanceof Error ? (err.stack ?? err.message) : String(err)
  host('reportError', [message]).catch(() => {})
}

let started = false

function boot(id, name, js) {
  if (started) return
  started = true
  let page
  try {
    page = makePage(id, name)
  } catch (err) {
    report(err)
    return
  }
  try {
    const body = Function(
      'page',
      `'use strict'; return (async () => {\n${js}\n})()`,
    )
    Promise.resolve(body(page)).catch(report)
  } catch (err) {
    report(err)
  }
}

function makePage(id, name) {
  return {
    id,
    name,
    root: el(0),
    $: (selector) =>
      read(() => host('query', [0, selector])).then((found) =>
        found === null ? null : el(found),
      ),
    $$: (selector) =>
      read(() => host('queryAll', [0, selector])).then((refs) => refs.map(el)),
    emit: (topic, data) => kernel('bus', 'emit', [topic, data]),
    on: busOn,
    off: busOff,
    fetch: (url, opts) => kernel('net', 'fetch', opts ? [url, opts] : [url]),
    store: {
      get: (key) => kernel('storage', 'get', [key]),
      set: (key, value) => kernel('storage', 'set', [key, value]),
      remove: (key) => kernel('storage', 'remove', [key]),
      keys: () => kernel('storage', 'keys', []),
    },
    list: () => kernel('sys', 'list', []),
    launch: (url) => kernel('sys', 'launch', [url]),
    open: (name) => kernel('sys', 'open', [name]),
    apps: () => kernel('sys', 'apps', []),
    uninstall: (name) => kernel('sys', 'uninstall', [name]),
    close: (target) => kernel('sys', 'close', [target]),
    exit: () => kernel('sys', 'exit', []),
    onPause: (cb) => {
      if (typeof cb === 'function') pauseHooks.add(cb)
    },
    onResume: (cb) => {
      if (typeof cb === 'function') resumeHooks.add(cb)
    },
  }
}

onMessage('message', (event) => {
  const message = event.data
  if (!message || typeof message !== 'object') return
  try {
    deliver(message)
  } catch (err) {
    report(err)
  }
})

function deliver(message) {
  if (message.t === 'pause') {
    pauseRuntime()
    return
  }
  if (message.t === 'resume') {
    resumeRuntime()
    return
  }
  if (paused && (message.t === 'bus' || message.t === 'dom-event')) {
    held.push(message)
    return
  }
  dispatch(message)
}

function dispatch(message) {
  if (message.t === 'rpc-result') {
    const waiter = pending.get(message.id)
    if (!waiter) return
    pending.delete(message.id)
    if (message.ok) waiter.resolve(message.value)
    else waiter.reject(new Error(message.error || 'call failed'))
    return
  }
  if (message.t === 'dom-event') {
    byHostId.get(message.listener)?.forEach((cb) => cb(message.props))
    return
  }
  if (message.t === 'bus') {
    busLocal.get(message.topic)?.forEach((cb) => cb(message.data))
    return
  }
  if (message.t === 'run') boot(message.id, message.name, message.js)
}
