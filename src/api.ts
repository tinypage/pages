export type EventProps = Record<string, string | number | boolean | undefined>
export type EventCallback = (props: EventProps) => void

// DOM mutations applied by the host. The sandbox queues these and flushes them
// in batches (one message per microtask) to reduce cross-thread traffic.
export type MutateOp =
  | { op: 'setText'; ref: number; value: string }
  | { op: 'setHTML'; ref: number; value: string }
  | { op: 'setAttr'; ref: number; name: string; value: string }
  | { op: 'setStyle'; ref: number; prop: string; value: string }
  | { op: 'release'; ref: number }

// DOM bridge for one page. ref 0 is the shadow root; other refs are elements.
// The sandbox never holds these functions — it asks the host to call them.
export interface HostApi {
  query(ref: number, selector: string): number | null
  queryAll(ref: number, selector: string): number[]
  getText(ref: number): string | null
  getAttr(ref: number, name: string): string | null
  mutate(ops: MutateOp[]): void
  // One host listener per registration. Events are pushed back by id.
  listen(ref: number, type: string): number
  unlisten(id: number): void
}

// Thrown by kernel services when a page lacks the required manifest
// permission. The sandbox sees this as a rejected RPC promise.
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

// A loaded page. `dom` is false when the manifest lacks `dom` — the host
// then never attaches a DOM bridge, so those calls cannot reach the shadow root.
export interface PageInstance {
  id: number
  name: string
  html: string
  css: string
  js: string
  permissions: string[]
  dom: boolean
}

export type ProcState = 'running' | 'paused'

export interface ProcInfo {
  id: number
  name: string
  permissions: string[]
  state: ProcState
}

// A package kept by the runtime. Built-in home-screen examples are not in this list.
export interface AppInfo {
  name: string
  permissions: string[]
}

/* ---------- kernel services, one set per running page ---------- */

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

// IPC event bus — topics routed by the kernel between sandboxes.
export interface BusApi {
  emit(topic: string, data: unknown): void
  subscribe(topic: string): void
  unsubscribe(topic: string): void
}

// Process control / navigation.
export interface SysApi {
  list(): ProcInfo[]
  launch(url: string): Promise<ProcInfo>
  open(name: string): Promise<ProcInfo>
  apps(): AppInfo[]
  uninstall(name: string): Promise<void>
  close(id: number): Promise<void>
  exit(): Promise<void>
}

// The kernel API bound to one page. The host calls it through `KernelApi.invoke`.
export interface PageKernel {
  storage: StorageApi
  net: NetApi
  bus: BusApi
  sys: SysApi
}

/* ---------- host-side UI service ---------- */

// Exposed by the main thread; the kernel calls it to mount pages and to
// push bus events into a sandbox.
export interface UiApi {
  mount(inst: PageInstance): void | Promise<void>
  unmount(id: number): void
  deliver(id: number, topic: string, data: unknown): void
  // Bring an existing process's window forward. The host pauses the others.
  focus(id: number): void
  // Drop a home-screen icon the runtime added for an installed package.
  uninstalled(name: string): void
}

/* ---------- system worker top-level API ---------- */

// Exposed by the system worker to the main thread.
export interface KernelApi {
  loadUrl(url: string): Promise<ProcInfo>
  // Parse and store a package. Stops a running process of the same name.
  // Saved `page.store` data is kept.
  install(text: string): Promise<AppInfo>
  installed(): AppInfo[]
  // Foreground a process of this name, or start one from the installed
  // package, or from `url` when the name is not installed.
  open(name: string, url?: string): Promise<ProcInfo>
  unload(id: number): void
  list(): ProcInfo[]
  // Host reports foreground changes. Does not touch the sandbox.
  noteState(id: number, state: ProcState): void
  // Sandbox RPC. `service`/`method` are allow-listed; permissions are checked
  // inside the implementation, per call.
  invoke(
    id: number,
    service: string,
    method: string,
    args: unknown[],
  ): Promise<unknown>
}

// KernelApi as seen from the main thread (all calls are async).
export interface KernelClient {
  loadUrl(url: string): Promise<ProcInfo>
  install(text: string): Promise<AppInfo>
  installed(): Promise<AppInfo[]>
  open(name: string, url?: string): Promise<ProcInfo>
  unload(id: number): Promise<void>
  list(): Promise<ProcInfo[]>
  noteState(id: number, state: ProcState): Promise<void>
  invoke(
    id: number,
    service: string,
    method: string,
    args: unknown[],
  ): Promise<unknown>
}
