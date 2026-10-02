# .page file format — `page/1.0`

A `.page` file packages a self-contained page — HTML, CSS, and JS — into a
single JSON document.

```json
{
  "$page": "1.0",
  "name": "hello",
  "permissions": ["dom"],
  "html": "<h2>Hello</h2>",
  "css": "h2 { margin: 0 }",
  "js": "const h = await page.$('h2')\nawait h.text('Hello')"
}
```

## Fields

| Field         | Type     | Required | Description                                      |
| ------------- | -------- | -------- | ------------------------------------------------ |
| `$page`       | string   | yes      | Format marker; must be `"1.0"`                   |
| `name`        | string   | yes      | Display name of the page                         |
| `html`        | string   | yes      | Markup for the page body; must be non-empty      |
| `css`         | string   | yes      | Styles scoped to the page (may be `""`)          |
| `js`          | string   | yes      | Page script (may be `""`)                        |
| `permissions` | string[] | no       | Capability manifest; defaults to `[]` (deny all) |

## Execution model

- The page's `html` and `css` are mounted inside a dedicated shadow root —
  styles do not leak between pages or into the host shell.
- The page's `js` runs inside its own dedicated **Web Worker**. The source is
  evaluated as the body of an async function, so top-level `await` is allowed.
- Exactly one object is in scope: **`page`** — the page's view of the system.
  Everything the process can do hangs off it: DOM queries, persistence,
  network, IPC, and process control.

## The `page` API

A page _is_ a process, so `page` is both its DOM and its handle on the
kernel. All methods that cross a thread boundary return promises — `await`
them.

```js
const n = await page.$('#count') // DOM
await n.text('1')

await page.store.set('count', 1) // persistence (OPFS)
const res = await page.fetch('/api') // network

page.on('tick', (d) => n.text(d.now)) // IPC subscribe
await page.emit('ready', {}) // IPC broadcast

const procs = await page.list() // process table
await page.launch('/pages/other.page') // spawn
await page.exit() // self-terminate
```

### Identity & DOM

| Member         | Description                               | Permission |
| -------------- | ----------------------------------------- | ---------- |
| `page.id`      | This page's process id                    | —          |
| `page.name`    | This page's name                          | —          |
| `page.root`    | Element handle for the shadow root        | `dom`      |
| `page.$(sel)`  | First matching element → handle or `null` | `dom`      |
| `page.$$(sel)` | All matching elements → array of handles  | `dom`      |

### `page.store` — persistence (OPFS)

Key/value storage persisted in the Origin Private File System under
`pages/<page-name>/<key>.json`. Values are JSON-serialized. Each page sees
only its own namespace.

| Member                   | Description                 | Permission |
| ------------------------ | --------------------------- | ---------- |
| `page.store.get(key)`    | Read value, `null` if unset | `storage`  |
| `page.store.set(key, v)` | Persist value               | `storage`  |
| `page.store.remove(key)` | Delete key                  | `storage`  |
| `page.store.keys()`      | List keys for this page     | `storage`  |

### `page.fetch` — network

Requests run inside the System Worker; page workers never touch `fetch`
directly. Resolves to `{ status, statusText, headers, body }` — the body is
always text; `JSON.parse` as needed. `opts` accepts `{ method, headers,
body }`. Normal CORS rules apply.

| Member                   | Description  | Permission |
| ------------------------ | ------------ | ---------- |
| `page.fetch(url, opts?)` | HTTP request | `net*`     |

*`net`, `net:same-origin`, or a matching `net:<prefix>` — see Permissions.

### `page.emit` / `page.on` / `page.off` — IPC

Topic-based pub/sub routed by the kernel across all running page workers.
`emit` never reaches the emitter itself; `on` on the `page` object is for
bus topics (DOM events live on element handles). Data is
structured-cloned; delivery is best-effort and not replayed.

| Member                   | Description                                             | Permission |
| ------------------------ | ------------------------------------------------------- | ---------- |
| `page.emit(topic, data)` | Broadcast `data` to all subscribers                     | `bus*`     |
| `page.on(topic, cb)`     | Subscribe; `cb(data)` fires on each emit                | `bus*`     |
| `page.off(topic, cb)`    | Unsubscribe; last removal drops the kernel subscription | `bus*`     |

*`bus` or a matching `bus:<topic>`.

### Process control — scheduler

| Member             | Description                                    | Permission   |
| ------------------ | ---------------------------------------------- | ------------ |
| `page.list()`      | `ProcInfo[]` (`{id, name, permissions}`)       | `sys:list`   |
| `page.launch(url)` | Load another `.page`; resolves with `ProcInfo` | `sys:launch` |
| `page.close(id)`   | Terminate another page                         | `sys:close`  |
| `page.exit()`      | Terminate this page                            | always       |

### Element handles

`el` handles are obtained from `page.$`, `page.$$`, `el.$`, `el.$$`.

| Member                         | Description                                |
| ------------------------------ | ------------------------------------------ |
| `el.text()` / `el.text(v)`     | Get/set `textContent`                      |
| `el.html(v)`                   | Set `innerHTML`                            |
| `el.attr(n)` / `el.attr(n, v)` | Get/set attribute                          |
| `el.css(prop, v)`              | Set an inline style property               |
| `el.$(sel)` / `el.$$(sel)`     | Query within the element                   |
| `el.on(type, cb)`              | Subscribe to a DOM event                   |
| `el.off(type, cb)`             | Unsubscribe a DOM event callback           |
| `el.release()`                 | Drop the host-side handle for this element |

DOM event callbacks receive a small plain-object snapshot (`value`,
`checked`, `key`, `code`, `button`, `detail` where present).

Scheduling notes:

- **Writes are batched.** `text`/`html`/`attr`/`css`/`release` calls are
  coalesced and flushed to the host as a single `mutate` batch per
  microtask. Reads (`$`, `text()`, `attr()`) flush pending writes first,
  so ordering is preserved.
- **Listeners are deduplicated.** Per element+type there is exactly one
  host listener and one proxied dispatch; multiple `on()` callbacks fan
  out locally inside the page worker. `off()` tears the host listener
  down (and releases the Comlink proxy) when the last callback is
  removed.

## Permissions

Every kernel capability a page uses must be declared in the manifest's
`permissions` array. The model is **deny-by-default**: an undeclared call
rejects with `PermissionDeniedError` ("permission denied: \<perm\>").
Static pages that only render `html`/`css` need no permissions at all.

| Permission        | Grants                                                                                                                                    |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `*`               | Everything (wildcard)                                                                                                                     |
| `dom`             | DOM bridge — see note below                                                                                                               |
| `storage`         | `page.store`                                                                                                                              |
| `net`             | `page.fetch` to any URL                                                                                                                   |
| `net:same-origin` | `page.fetch` limited to the worker's origin                                                                                               |
| `net:<prefix>`    | `page.fetch` limited to absolute URLs starting with `<prefix>` (an origin such as `net:https://api.example.com` covers that whole origin) |
| `bus`             | `page.emit`/`on`/`off` on all topics                                                                                                      |
| `bus:<topic>`     | `bus` scoped to one topic                                                                                                                 |
| `sys`             | All `sys` operations                                                                                                                      |
| `sys:list`        | `page.list`                                                                                                                               |
| `sys:launch`      | `page.launch`                                                                                                                             |
| `sys:close`       | `page.close` on other pages                                                                                                               |

`page.exit` never requires a permission — a page may always terminate
itself.

Notes:

- `dom` is enforced as a **capability**, not a check: without it the kernel
  never creates the page's `MessageChannel`, so DOM calls can never reach
  the host. The page still mounts and renders its static HTML/CSS.
- All other services are enforced inside the System Worker per call — the
  check happens kernel-side, so page workers cannot bypass it.
- Declared permissions are visible in each slot's header and on
  `ProcInfo.permissions`.
- Unknown permission strings are ignored by the checker (they grant
  nothing), so manifests stay forward-compatible.

## System Worker

A dedicated **System Worker** (`src/system.worker.ts`) hosts both the
**scheduler** (process table, warm worker pool, spawn/terminate) and the
**kernel** (storage, network, bus routing, navigation). It exposes
`KernelApi` to the host document — `loadUrl` / `loadFile` / `unload` /
`list` — via `Comlink.expose`.

For each loaded page the System Worker:

1. takes a page worker from the standby pool (or spawns one),
2. `expose`s a `PageKernel` bound to that process id on the worker's parent
   channel — this is the only channel kernel↔page RPC uses,
3. sends an `init` message with the page source and, if `dom` is granted, a
   dedicated `MessageChannel` port for the DOM bridge,
4. asks the host (via `UiApi.mount`) to mount the page's shadow DOM.

Inside the page worker the parent channel is `wrap`ped once and surfaced as
the unified `page` object; a small exposed runtime (`deliver`) lets the
kernel push bus events into the page.

Lifecycle: `unload(id)` / `page.close` / `page.exit` all funnel into the
same termination path — process record dropped, bus subscriptions removed,
host asked to unmount, and the page worker terminated and replaced in the
pool.
