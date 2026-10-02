export type EventProps = Record<string, string | number | boolean | undefined>
export type EventCallback = (props: EventProps) => void

// DOM mutations applied by the host. Page workers queue these and flush them
// in batches (one message per microtask) to reduce cross-thread traffic.
export type MutateOp =
  | { op: 'setText'; ref: number; value: string }
  | { op: 'setHTML'; ref: number; value: string }
  | { op: 'setAttr'; ref: number; name: string; value: string }
  | { op: 'setStyle'; ref: number; prop: string; value: string }
  | { op: 'release'; ref: number }

// Exposed by the host document to each page worker via Comlink.
// ref 0 is the page's root (shadow root); other refs are element handles.
export interface HostApi {
  // Reads go over dedicated RPC calls; pending mutations are flushed first so
  // ordering is preserved.
  query(ref: number, selector: string): number | null
  queryAll(ref: number, selector: string): number[]
  getText(ref: number): string | null
  getAttr(ref: number, name: string): string | null
  // Writes are batched via `mutate`.
  mutate(ops: MutateOp[]): void
  // One listener registration per (ref, type); returns a listener id for
  // `unlisten`.
  listen(ref: number, type: string, cb: EventCallback): number
  unlisten(id: number): void
  reportError(message: string): void
}

// Thrown by kernel services when a page lacks the required manifest
// permission. Page workers see this as a rejected RPC promise.
export class PermissionDeniedError extends Error {
  readonly page: string
  readonly permission: string
  constructor(page: string, permission: string) {
    super(`permission denied: ${permission} (page "${page}")`)
    this.name = 'PermissionDeniedError'
    this.page = page
    this.permission = permission
  }
}

// A loaded page instance: data + the MessagePort wired to its DOM bridge.
// `port` is null when the page lacks the `dom` permission — the capability
// is withheld entirely rather than checked per call.
export interface PageInstance {
  id: number
  name: string
  html: string
  css: string
  permissions: string[]
  port: MessagePort | null
}

export interface ProcInfo {
  id: number
  name: string
  permissions: string[]
}

/* ---------- kernel services (exposed per page worker) ---------- */

// Persistence — backed by OPFS under /pages/<name>/<key>.json.
export interface StorageApi {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  keys(): Promise<string[]>
}

export interface NetFetchOpts {
  method?: string
  headers?: Record<string, string>
  body?: string
}

export interface NetFetchResult {
  status: number
  statusText: string
  headers: Record<string, string>
  body: string
}

// Network — fetch performed inside the system worker.
export interface NetApi {
  fetch(url: string, opts?: NetFetchOpts): Promise<NetFetchResult>
}

// IPC event bus — topics routed by the kernel between page workers.
export interface BusApi {
  emit(topic: string, data: unknown): void
  subscribe(topic: string): void
  unsubscribe(topic: string): void
}

// Process control / navigation.
export interface SysApi {
  list(): ProcInfo[]
  launch(url: string): Promise<ProcInfo>
  close(id: number): Promise<void>
  exit(): Promise<void>
}

// The kernel API bound to one page instance, exposed on the page worker's
// parent channel.
export interface PageKernel {
  storage: StorageApi
  net: NetApi
  bus: BusApi
  sys: SysApi
}

// PageKernel as seen from inside a page worker: Comlink resolves nested
// object paths on the wire, so `kernel.storage.get()` etc. are all async.
export interface PageKernelClient {
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    remove(key: string): Promise<void>
    keys(): Promise<string[]>
  }
  net: {
    fetch(url: string, opts?: NetFetchOpts): Promise<NetFetchResult>
  }
  bus: {
    emit(topic: string, data: unknown): Promise<void>
    subscribe(topic: string): Promise<void>
    unsubscribe(topic: string): Promise<void>
  }
  sys: {
    list(): Promise<ProcInfo[]>
    launch(url: string): Promise<ProcInfo>
    close(id: number): Promise<void>
    exit(): Promise<void>
  }
}

// Exposed by each page worker; lets the kernel deliver bus events.
export interface PageRuntimeApi {
  deliver(topic: string, data: unknown): void
}

/* ---------- host-side UI service ---------- */

// Exposed by the main thread; the kernel calls it to mount/unmount pages.
export interface UiApi {
  mount(inst: PageInstance): void
  unmount(id: number): void
}

/* ---------- system worker top-level API ---------- */

// Exposed by the system worker to the main thread.
export interface KernelApi {
  loadUrl(url: string): Promise<ProcInfo>
  loadFile(file: File): Promise<ProcInfo>
  unload(id: number): void
  list(): ProcInfo[]
}

// KernelApi as seen from the main thread (all calls are async).
export interface KernelClient {
  loadUrl(url: string): Promise<ProcInfo>
  loadFile(file: File): Promise<ProcInfo>
  unload(id: number): Promise<void>
  list(): Promise<ProcInfo[]>
}
