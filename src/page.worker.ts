/// <reference lib="webworker" />
import { expose, proxy, wrap, type Remote } from 'comlink'
import type {
  EventCallback,
  EventProps,
  HostApi,
  MutateOp,
  NetFetchOpts,
  PageKernelClient,
} from './api'

declare const self: DedicatedWorkerGlobalScope

interface InitMsg {
  type: 'init'
  id: number
  name: string
  js: string
  port: MessagePort | null
}

// Bus subscribers for this page; the kernel calls `deliver` on the exposed
// runtime api, which fans out locally.
const busLocal = new Map<string, Set<(data: never) => void>>()
expose(
  {
    deliver: (topic: string, data: unknown) => {
      busLocal.get(topic)?.forEach((cb) => (cb as (d: unknown) => void)(data))
    },
  },
  self,
)

self.onmessage = (e: MessageEvent<InitMsg>) => {
  if (e.data?.type === 'init') boot(e.data)
}

// Pages without the `dom` permission get no bridge port; a stub rejects
// every host call so `page.*` surfaces "permission denied" errors.
const deniedHost = (): Remote<HostApi> =>
  new Proxy({} as Remote<HostApi>, {
    get: () => () => Promise.reject(new Error('permission denied: dom')),
  })

function boot({ id, name, js, port }: InitMsg) {
  const host = port ? wrap<HostApi>(port) : deniedHost()
  const kernel = wrap(self) as unknown as PageKernelClient

  // Mutations are queued and flushed as one batched `mutate` call per
  // microtask, collapsing bursts of writes into a single message.
  const ops: MutateOp[] = []
  let opResolvers: ((err?: unknown) => void)[] = []
  let flushQueued = false

  const flush = () => {
    flushQueued = false
    if (!ops.length) return
    const batch = ops.splice(0)
    const resolvers = opResolvers
    opResolvers = []
    // Batch failures reject each queued caller (e.g. denied `dom`).
    const done = (err?: unknown) => resolvers.forEach((r) => r(err))
    void host.mutate(batch).then(() => done(), done)
  }

  const enqueue = (op: MutateOp): Promise<void> =>
    new Promise((resolve, reject) => {
      ops.push(op)
      opResolvers.push((err) => (err ? reject(err) : resolve()))
      if (!flushQueued) {
        flushQueued = true
        queueMicrotask(flush)
      }
    })

  // Reads and listener registration go out immediately — after flushing any
  // pending writes, so ordering is preserved.
  const read = <T>(fn: () => Promise<T>): Promise<T> => {
    flush()
    return fn()
  }

  // Event listeners are deduplicated per (ref, type): one host listener and
  // one proxied dispatcher fan out to all callbacks inside this worker.
  interface ListenerGroup {
    set: Set<EventCallback>
    hid: Promise<number>
  }
  const listeners = new Map<string, ListenerGroup>()

  const on = (ref: number, type: string, cb: EventCallback) => {
    const key = `${ref}:${type}`
    let group = listeners.get(key)
    if (!group) {
      const set = new Set<EventCallback>()
      const dispatch = (props: EventProps) => set.forEach((f) => f(props))
      flush()
      const hid = host.listen(ref, type, proxy(dispatch))
      // keep the rejection observed — a denied `dom` rejects registration
      void hid.catch(() => {})
      group = { set, hid }
      listeners.set(key, group)
    }
    group.set.add(cb)
  }

  const off = (ref: number, type: string, cb: EventCallback) => {
    const key = `${ref}:${type}`
    const group = listeners.get(key)
    if (!group?.set.delete(cb)) return
    if (!group.set.size) {
      listeners.delete(key)
      void group.hid.then((hid) => host.unlisten(hid)).catch(() => {})
    }
  }

  const el = (ref: number) => ({
    ref,
    text: (value?: string) =>
      value === undefined
        ? read(() => host.getText(ref))
        : enqueue({ op: 'setText', ref, value }),
    html: (value: string) => enqueue({ op: 'setHTML', ref, value }),
    attr: (attrName: string, value?: string) =>
      value === undefined
        ? read(() => host.getAttr(ref, attrName))
        : enqueue({ op: 'setAttr', ref, name: attrName, value }),
    css: (prop: string, value: string) =>
      enqueue({ op: 'setStyle', ref, prop, value }),
    $: (selector: string) =>
      read(() => host.query(ref, selector)).then((r) =>
        r === null ? null : el(r),
      ),
    $$: (selector: string) =>
      read(() => host.queryAll(ref, selector)).then((refs) => refs.map(el)),
    release: () => enqueue({ op: 'release', ref }),
    on: (type: string, cb: EventCallback) => on(ref, type, cb),
    off: (type: string, cb: EventCallback) => off(ref, type, cb),
  })

  /* -------------------------------------------------------------- */
  /* unified page api — everything this process can do hangs off    */
  /* the single `page` object injected into the page script          */
  /* -------------------------------------------------------------- */

  const busOn = (topic: string, cb: (data: never) => void) => {
    let set = busLocal.get(topic)
    if (!set) {
      set = new Set()
      busLocal.set(topic, set)
      // if the subscription is denied, drop it — the callback can never
      // fire anyway, and this keeps the rejection observed
      void kernel.bus.subscribe(topic).catch(() => {
        if (busLocal.get(topic) === set) busLocal.delete(topic)
      })
    }
    set.add(cb)
  }

  const busOff = (topic: string, cb: (data: never) => void) => {
    const set = busLocal.get(topic)
    if (!set?.delete(cb)) return
    if (!set.size) {
      busLocal.delete(topic)
      void kernel.bus.unsubscribe(topic).catch(() => {})
    }
  }

  const page = {
    id,
    name,
    root: el(0),

    // DOM — proxied over the bridge channel
    $: (selector: string) =>
      read(() => host.query(0, selector)).then((r) =>
        r === null ? null : el(r),
      ),
    $$: (selector: string) =>
      read(() => host.queryAll(0, selector)).then((refs) => refs.map(el)),

    // IPC — topics routed by the kernel to other pages
    emit: (topic: string, data: unknown) => kernel.bus.emit(topic, data),
    on: busOn,
    off: busOff,

    // network — fetch executed inside the system worker
    fetch: (url: string, opts?: NetFetchOpts) => kernel.net.fetch(url, opts),

    // persistence — OPFS, namespaced to this page
    store: {
      get: (key: string) => kernel.storage.get(key),
      set: (key: string, value: unknown) => kernel.storage.set(key, value),
      remove: (key: string) => kernel.storage.remove(key),
      keys: () => kernel.storage.keys(),
    },

    // scheduler — process table & lifecycle
    list: () => kernel.sys.list(),
    launch: (url: string) => kernel.sys.launch(url),
    close: (target: number) => kernel.sys.close(target),
    exit: () => kernel.sys.exit(),
  }

  const body = new Function('page', `return (async () => {\n${js}\n})()`)
  Promise.resolve(body(page)).catch(
    (err: unknown) =>
      void host
        .reportError(
          err instanceof Error ? (err.stack ?? err.message) : String(err),
        )
        .catch(() => {}),
  )
}
