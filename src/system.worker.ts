/// <reference lib="webworker" />
import { expose, transfer, wrap, type Remote } from 'comlink'
import { PermissionDeniedError } from './api'
import type {
  KernelApi,
  NetFetchOpts,
  NetFetchResult,
  PageKernel,
  PageRuntimeApi,
  ProcInfo,
  UiApi,
} from './api'
import { parsePage, type PageFile } from './page'

declare const self: DedicatedWorkerGlobalScope

/* ------------------------------------------------------------------ */
/* scheduler: process table + warm worker pool                         */
/* ------------------------------------------------------------------ */

interface Proc {
  id: number
  name: string
  perms: string[]
  worker: Worker
  runtime: Remote<PageRuntimeApi>
}

const procs = new Map<number, Proc>()
const standby: Worker[] = []
let nextId = 0
const POOL_SIZE = 1

const newPageWorker = () =>
  new Worker(new URL('./page.worker.ts', import.meta.url), { type: 'module' })

function warm() {
  while (standby.length < POOL_SIZE) standby.push(newPageWorker())
}
warm()

const procInfo = (p: Proc): ProcInfo => ({
  id: p.id,
  name: p.name,
  permissions: p.perms,
})

async function spawn(page: PageFile): Promise<ProcInfo> {
  const id = nextId++
  const worker = standby.pop() ?? newPageWorker()
  warm()

  const proc: Proc = {
    id,
    name: page.name,
    perms: page.permissions,
    worker,
    runtime: wrap(worker),
  }
  procs.set(id, proc)

  // kernel services for this page are exposed on the parent channel
  expose(kernelApiFor(proc), worker)

  // The DOM bridge is a capability: pages without the `dom` permission get
  // no MessagePort at all, so bridge calls can never reach the host.
  const domOk = has(proc, 'dom')
  const channel = domOk ? new MessageChannel() : null
  worker.postMessage(
    {
      type: 'init',
      id,
      name: page.name,
      js: page.js,
      port: channel ? channel.port2 : null,
    },
    channel ? [channel.port2] : [],
  )

  // hand the DOM bridge port to the host and mount the page
  const inst = {
    id,
    name: page.name,
    html: page.html,
    css: page.css,
    permissions: page.permissions,
    port: channel ? channel.port1 : null,
  }
  await ui.mount(channel ? transfer(inst, [channel.port1]) : inst)
  return procInfo(proc)
}

async function kill(id: number) {
  const proc = procs.get(id)
  if (!proc) return
  procs.delete(id)
  proc.worker.terminate()
  for (const subs of busSubs.values()) subs.delete(id)
  await ui.unmount(id)
}

/* ------------------------------------------------------------------ */
/* storage: OPFS persistence, namespaced per page                      */
/* ------------------------------------------------------------------ */

const opfs = navigator.storage.getDirectory()
const enc = (s: string) => encodeURIComponent(s)

async function pageDir(name: string, create: boolean) {
  const root = await opfs
  const pages = await root.getDirectoryHandle('pages', { create })
  return pages.getDirectoryHandle(enc(name), { create })
}

const storage = {
  async get(name: string, key: string): Promise<unknown> {
    const dir = await pageDir(name, false).catch(() => undefined)
    if (!dir) return undefined
    try {
      const fh = await dir.getFileHandle(`${enc(key)}.json`)
      return JSON.parse(await (await fh.getFile()).text())
    } catch {
      return undefined
    }
  },
  async set(name: string, key: string, value: unknown): Promise<void> {
    const dir = await pageDir(name, true)
    const fh = await dir.getFileHandle(`${enc(key)}.json`, { create: true })
    const w = await fh.createWritable()
    await w.write(JSON.stringify(value))
    await w.close()
  },
  async remove(name: string, key: string): Promise<void> {
    const dir = await pageDir(name, false).catch(() => undefined)
    await dir?.removeEntry(`${enc(key)}.json`).catch(() => {})
  },
  async keys(name: string): Promise<string[]> {
    const dir = await pageDir(name, false).catch(() => undefined)
    if (!dir) return []
    const out: string[] = []
    for await (const k of dir.keys()) {
      out.push(decodeURIComponent(k.replace(/\.json$/, '')))
    }
    return out
  },
}

/* ------------------------------------------------------------------ */
/* network                                                             */
/* ------------------------------------------------------------------ */

async function netFetch(
  url: string,
  opts: NetFetchOpts = {},
): Promise<NetFetchResult> {
  const res = await fetch(url, opts)
  return {
    status: res.status,
    statusText: res.statusText,
    headers: Object.fromEntries(res.headers.entries()),
    body: await res.text(),
  }
}

/* ------------------------------------------------------------------ */
/* IPC event bus                                                       */
/* ------------------------------------------------------------------ */

const busSubs = new Map<string, Set<number>>()

function busEmit(from: number, topic: string, data: unknown) {
  for (const pid of busSubs.get(topic) ?? []) {
    if (pid === from) continue
    procs
      .get(pid)
      ?.runtime.deliver(topic, data)
      .catch(() => {})
  }
}

function busSubscribe(id: number, topic: string) {
  let subs = busSubs.get(topic)
  if (!subs) busSubs.set(topic, (subs = new Set()))
  subs.add(id)
}

function busUnsubscribe(id: number, topic: string) {
  const subs = busSubs.get(topic)
  if (subs?.delete(id) && !subs.size) busSubs.delete(topic)
}

/* ------------------------------------------------------------------ */
/* kernel api bound to one page worker                                 */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* permissions                                                        */
/* ------------------------------------------------------------------ */

const has = (proc: Proc, perm: string) =>
  proc.perms.includes('*') || proc.perms.includes(perm)

// `net` allows any URL; `net:same-origin` allows the worker's own origin;
// `net:<prefix>` allows absolute URLs starting with <prefix> (an origin
// like "https://api.example.com" covers that whole origin).
function netAllowed(proc: Proc, url: string): boolean {
  if (has(proc, 'net')) return true
  const abs = new URL(url, self.location.origin)
  if (has(proc, 'net:same-origin') && abs.origin === self.location.origin)
    return true
  return proc.perms.some(
    (p) =>
      p.startsWith('net:') &&
      p !== 'net:same-origin' &&
      abs.href.startsWith(p.slice(4)),
  )
}

// `bus` covers all topics; `bus:<topic>` scopes emit+subscribe to one topic.
const busAllowed = (proc: Proc, topic: string) =>
  has(proc, 'bus') || proc.perms.includes(`bus:${topic}`)

// `sys` is an umbrella over sys:list / sys:launch / sys:close. sys.exit is
// always allowed — a page may always terminate itself.
const sysAllowed = (proc: Proc, op: string) =>
  has(proc, 'sys') || has(proc, `sys:${op}`)

function kernelApiFor(proc: Proc): PageKernel {
  const deny = (perm: string): never => {
    throw new PermissionDeniedError(proc.name, perm)
  }
  return {
    storage: {
      get: (key) =>
        has(proc, 'storage') ? storage.get(proc.name, key) : deny('storage'),
      set: (key, value) =>
        has(proc, 'storage')
          ? storage.set(proc.name, key, value)
          : deny('storage'),
      remove: (key) =>
        has(proc, 'storage') ? storage.remove(proc.name, key) : deny('storage'),
      keys: () =>
        has(proc, 'storage') ? storage.keys(proc.name) : deny('storage'),
    },
    net: {
      fetch: (url, opts) =>
        netAllowed(proc, url)
          ? netFetch(url, opts)
          : deny(`net:${new URL(url, self.location.origin).href}`),
    },
    bus: {
      emit: (topic, data) =>
        busAllowed(proc, topic)
          ? busEmit(proc.id, topic, data)
          : deny(`bus:${topic}`),
      subscribe: (topic) =>
        busAllowed(proc, topic)
          ? busSubscribe(proc.id, topic)
          : deny(`bus:${topic}`),
      unsubscribe: (topic) =>
        busAllowed(proc, topic)
          ? busUnsubscribe(proc.id, topic)
          : deny(`bus:${topic}`),
    },
    sys: {
      list: () => (sysAllowed(proc, 'list') ? api.list() : deny('sys:list')),
      launch: (url) =>
        sysAllowed(proc, 'launch')
          ? fetchText(url).then((t) => spawn(parsePage(t)))
          : deny('sys:launch'),
      close: (id) => (sysAllowed(proc, 'close') ? kill(id) : deny('sys:close')),
      exit: () => kill(proc.id),
    },
  }
}

/* ------------------------------------------------------------------ */
/* api exposed to the host document                                    */
/* ------------------------------------------------------------------ */

const ui = wrap<UiApi>(self)

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`fetch ${url}: ${res.status}`)
  return res.text()
}

const api: KernelApi = {
  loadUrl: (url) => fetchText(url).then((t) => spawn(parsePage(t))),
  loadFile: (file) => file.text().then((t) => spawn(parsePage(t))),
  unload: (id) => void kill(id),
  list: () => [...procs.values()].map(procInfo),
}

expose(api)
