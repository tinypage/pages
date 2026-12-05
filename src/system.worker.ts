/// <reference lib="webworker" />
import { expose, wrap } from 'comlink'
import { PermissionDeniedError } from './api'
import type {
  AppInfo,
  KernelApi,
  NetFetchOpts,
  NetFetchResult,
  PageKernel,
  ProcInfo,
  ProcState,
  UiApi,
} from './api'
import { parsePage, type PageFile } from './page'

declare const self: DedicatedWorkerGlobalScope

/* ------------------------------------------------------------------ */
/* scheduler                                                           */
/* ------------------------------------------------------------------ */

interface Proc {
  id: number
  name: string
  perms: string[]
  state: ProcState
}

const procs = new Map<number, Proc>()
let nextId = 0

const procInfo = (proc: Proc): ProcInfo => ({
  id: proc.id,
  name: proc.name,
  permissions: proc.perms,
  state: proc.state,
})

function noteState(id: number, state: ProcState) {
  const proc = procs.get(id)
  if (!proc) return
  if (state === 'running') {
    for (const other of procs.values()) {
      other.state = other.id === id ? 'running' : 'paused'
    }
    return
  }
  proc.state = 'paused'
}

async function spawn(page: PageFile): Promise<ProcInfo> {
  const id = nextId++
  const proc: Proc = {
    id,
    name: page.name,
    perms: page.permissions,
    state: 'running',
  }
  for (const other of procs.values()) other.state = 'paused'
  procs.set(id, proc)
  try {
    await ui.mount({
      id,
      name: page.name,
      html: page.html,
      css: page.css,
      js: page.js,
      permissions: page.permissions,
      dom: has(proc, 'dom'),
    })
  } catch (err) {
    procs.delete(id)
    await ui.unmount(id).catch(() => {})
    throw err
  }
  return procInfo(proc)
}

async function kill(id: number) {
  const proc = procs.get(id)
  if (!proc) return
  procs.delete(id)
  for (const subs of busSubs.values()) subs.delete(id)
  await ui.unmount(id)
}

/* ------------------------------------------------------------------ */
/* storage: OPFS persistence, namespaced per page                      */
/* ------------------------------------------------------------------ */

const opfs = navigator.storage.getDirectory()
const enc = (value: string) => encodeURIComponent(value)

async function pageDir(name: string, create: boolean) {
  const root = await opfs
  const pages = await root.getDirectoryHandle('pages', { create })
  return pages.getDirectoryHandle(enc(name), { create })
}

const storage = {
  async get(name: string, key: string): Promise<unknown> {
    const dir = await pageDir(name, false).catch(() => undefined)
    if (!dir) return null
    try {
      const fh = await dir.getFileHandle(`${enc(key)}.json`)
      return JSON.parse(await (await fh.getFile()).text())
    } catch {
      return null
    }
  },
  async set(name: string, key: string, value: unknown): Promise<void> {
    const text = JSON.stringify(value)
    if (typeof text !== 'string') throw new Error('store value must be JSON')
    const dir = await pageDir(name, true)
    const fh = await dir.getFileHandle(`${enc(key)}.json`, { create: true })
    const writable = await fh.createWritable()
    await writable.write(text)
    await writable.close()
  },
  async remove(name: string, key: string): Promise<void> {
    const dir = await pageDir(name, false).catch(() => undefined)
    await dir?.removeEntry(`${enc(key)}.json`).catch(() => {})
  },
  async keys(name: string): Promise<string[]> {
    const dir = await pageDir(name, false).catch(() => undefined)
    if (!dir) return []
    const out: string[] = []
    for await (const key of dir.keys()) {
      out.push(decodeURIComponent(key.replace(/\.json$/, '')))
    }
    return out
  },
}

async function removePageDir(name: string) {
  const root = await opfs
  const pages = await root.getDirectoryHandle('pages').catch(() => undefined)
  await pages?.removeEntry(enc(name), { recursive: true }).catch(() => {})
}

/* ------------------------------------------------------------------ */
/* installed packages — OPFS system/apps/<name>.json                   */
/* ------------------------------------------------------------------ */

interface Installed {
  text: string
  page: PageFile
}

const installed = new Map<string, Installed>()

const appInfo = (page: PageFile): AppInfo => ({
  name: page.name,
  permissions: page.permissions,
})

async function appsDir(create: boolean) {
  const root = await opfs
  const system = await root.getDirectoryHandle('system', { create })
  return system.getDirectoryHandle('apps', { create })
}

async function loadInstalled() {
  try {
    const dir = await appsDir(true)
    for await (const key of dir.keys()) {
      try {
        const fh = await dir.getFileHandle(key)
        const text = await (await fh.getFile()).text()
        const page = parsePage(text)
        installed.set(page.name, { text, page })
      } catch {
        // Skip a corrupt package. The next install of that name replaces it.
      }
    }
  } catch {
    // OPFS is unavailable. Installs stay empty for this session.
  }
}

function installedList(): AppInfo[] {
  return [...installed.values()]
    .map((item) => appInfo(item.page))
    .sort((a, b) => a.name.localeCompare(b.name))
}

async function killNamed(name: string) {
  const ids = [...procs.values()]
    .filter((proc) => proc.name === name)
    .map((proc) => proc.id)
  for (const id of ids) await kill(id)
}

async function installText(text: string): Promise<AppInfo> {
  const page = parsePage(text)
  const dir = await appsDir(true)
  const fh = await dir.getFileHandle(`${enc(page.name)}.json`, { create: true })
  const writable = await fh.createWritable()
  await writable.write(text)
  await writable.close()
  installed.set(page.name, { text, page })
  await killNamed(page.name)
  return appInfo(page)
}

async function uninstallName(name: string) {
  await killNamed(name)
  installed.delete(name)
  const dir = await appsDir(false).catch(() => undefined)
  await dir?.removeEntry(`${enc(name)}.json`).catch(() => {})
  await removePageDir(name)
  await ui.uninstalled(name)
}

async function openApp(name: string, url?: string): Promise<ProcInfo> {
  const existing = [...procs.values()].find((proc) => proc.name === name)
  if (existing) {
    noteState(existing.id, 'running')
    await ui.focus(existing.id)
    return procInfo(existing)
  }
  const packed = installed.get(name)
  if (packed) return spawn(packed.page)
  if (url) return spawn(parsePage(await fetchText(url)))
  throw new Error(`not installed: ${name}`)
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
    ui.deliver(pid, topic, data).catch(() => {})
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
/* permissions                                                         */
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
    (perm) =>
      perm.startsWith('net:') &&
      perm !== 'net:same-origin' &&
      abs.href.startsWith(perm.slice(4)),
  )
}

// `bus` covers all topics; `bus:<topic>` scopes emit+subscribe to one topic.
const busAllowed = (proc: Proc, topic: string) =>
  has(proc, 'bus') || proc.perms.includes(`bus:${topic}`)

// `sys` is an umbrella over sys:list / sys:launch / sys:close / sys:apps /
// sys:uninstall. sys.exit is always allowed — a page may always terminate itself.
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
          ? fetchText(url).then((text) => spawn(parsePage(text)))
          : deny('sys:launch'),
      open: (name) =>
        sysAllowed(proc, 'launch')
          ? openApp(String(name))
          : deny('sys:launch'),
      apps: () =>
        sysAllowed(proc, 'apps') ? installedList() : deny('sys:apps'),
      uninstall: (name) =>
        sysAllowed(proc, 'uninstall')
          ? uninstallName(String(name))
          : deny('sys:uninstall'),
      close: (id) => (sysAllowed(proc, 'close') ? kill(id) : deny('sys:close')),
      exit: () => kill(proc.id),
    },
  }
}

const CALLS: Record<string, readonly string[]> = {
  storage: ['get', 'set', 'remove', 'keys'],
  net: ['fetch'],
  bus: ['emit', 'subscribe', 'unsubscribe'],
  sys: ['list', 'launch', 'open', 'apps', 'uninstall', 'close', 'exit'],
}

async function invoke(
  id: number,
  service: string,
  method: string,
  args: unknown[],
) {
  const proc = procs.get(id)
  if (!proc) throw new Error(`no such page: ${id}`)
  const allowed = CALLS[service]
  if (!allowed?.includes(method) || !Array.isArray(args)) {
    throw new Error(`unknown call: ${service}.${method}`)
  }
  const apiForPage = kernelApiFor(proc)
  const target = apiForPage[service as keyof PageKernel] as unknown as Record<
    string,
    (...input: unknown[]) => unknown
  >
  return await target[method](...args)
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
  loadUrl: (url) => fetchText(url).then((text) => spawn(parsePage(text))),
  install: (text) => installText(text),
  installed: () => installedList(),
  open: (name, url) => openApp(name, url),
  unload: (id) => void kill(id),
  list: () => [...procs.values()].map(procInfo),
  noteState,
  invoke,
}

await loadInstalled()
expose(api)
