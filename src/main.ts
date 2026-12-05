import './style.css'
import * as Comlink from 'comlink'
import { registerSW } from 'virtual:pwa-register'
import type { AppInfo, HostApi, KernelApi, PageInstance, UiApi } from './api'
import { createDomBridge, type DomBridge } from './bridge'
import { startSandbox, type Sandbox } from './sandbox'

registerSW({ immediate: true })

const system = new Worker(new URL('./system.worker.ts', import.meta.url), {
  type: 'module',
})
const kernel = Comlink.wrap<KernelApi>(system)
const windowsEl = document.querySelector<HTMLDivElement>('#windows')!

const HOST_METHODS = new Set([
  'query',
  'queryAll',
  'getText',
  'getAttr',
  'mutate',
  'listen',
  'unlisten',
])

const slotMap = new Map<
  number,
  { el: HTMLElement; name: string; sandbox: Sandbox; bridge: DomBridge | null }
>()

// One foreground process. The others stay mounted, with timers paused.
function foreground(el: HTMLElement) {
  let shown: number | null = null
  for (const [id, slot] of slotMap) {
    const show = slot.el === el
    slot.el.hidden = !show
    if (show) {
      slot.sandbox.resume()
      shown = id
    } else {
      slot.sandbox.pause()
    }
  }
  if (shown !== null) void kernel.noteState(shown, 'running')
}

const ui: UiApi = {
  mount(inst: PageInstance) {
    const el = document.createElement('section')
    el.className = 'window'
    el.dataset.id = String(inst.id)

    const close = () => {
      void kernel.unload(inst.id)
    }

    const head = document.createElement('header')
    const name = document.createElement('span')
    name.className = 'name'
    name.textContent = `${inst.id} · ${inst.name}`
    const perms = document.createElement('span')
    perms.className = 'perms'
    perms.textContent = inst.permissions.join(' ')
    const x = document.createElement('button')
    x.textContent = '×'
    x.setAttribute('aria-label', `Close ${inst.name}`)
    x.addEventListener('click', close)
    head.append(name, perms, x)

    const body = document.createElement('div')
    const shadow = body.attachShadow({ mode: 'open' })
    const style = document.createElement('style')
    style.textContent = inst.css
    shadow.appendChild(style)
    const doc = new DOMParser().parseFromString(inst.html, 'text/html')
    shadow.append(...Array.from(doc.body.childNodes))

    const homebar = document.createElement('button')
    homebar.className = 'homebar'
    homebar.setAttribute('aria-label', `Minimize ${inst.name}`)
    homebar.addEventListener('click', () => {
      el.hidden = true
      slotMap.get(inst.id)?.sandbox.pause()
      void kernel.noteState(inst.id, 'paused')
    })

    el.append(head, body, homebar)

    const bridge = inst.dom
      ? createDomBridge(
          shadow,
          (id, props) => slotMap.get(inst.id)?.sandbox.emitDom(id, props),
          (message) => console.error(`${inst.name}:`, message),
        )
      : null

    const sandbox = startSandbox(document, {
      js: inst.js,
      pageId: inst.id,
      name: inst.name,
      callHost(method, args) {
        if (method === 'reportError') {
          console.error(`${inst.name}:`, String(args[0] ?? ''))
          return
        }
        if (!bridge || !HOST_METHODS.has(method)) {
          throw new Error(`permission denied: dom (page "${inst.name}")`)
        }
        const fn = bridge.api[method as keyof HostApi] as (
          ...input: unknown[]
        ) => unknown
        return fn(...args)
      },
      callKernel: (service, method, args) =>
        kernel.invoke(inst.id, service, method, args),
    })
    slotMap.set(inst.id, { el, name: inst.name, sandbox, bridge })
    windowsEl.appendChild(el)
    foreground(el)
    return sandbox.ready
  },
  focus(id: number) {
    const slot = slotMap.get(id)
    if (!slot) return
    slot.el.hidden = false
    foreground(slot.el)
  },
  uninstalled(name: string) {
    document
      .querySelector(`#grid button.app[data-name="${CSS.escape(name)}"]:not([data-url])`)
      ?.remove()
  },
  unmount(id: number) {
    const slot = slotMap.get(id)
    slot?.sandbox.dispose()
    slot?.bridge?.dispose()
    slot?.el.remove()
    slotMap.delete(id)
  },
  deliver(id, topic, data) {
    slotMap.get(id)?.sandbox.deliver(topic, data)
  },
}
Comlink.expose(ui, system)

const INSTALLED_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/></svg>`

function installedButton(name: string): HTMLButtonElement {
  const btn = document.createElement('button')
  btn.className = 'app'
  btn.dataset.name = name
  const tile = document.createElement('span')
  tile.className = 'tile'
  tile.innerHTML = INSTALLED_ICON
  const label = document.createElement('span')
  label.className = 'label'
  label.textContent = name
  btn.append(tile, label)
  btn.addEventListener('click', () => void openNamed(name))
  return btn
}

function placeInstalled(app: AppInfo) {
  if (document.querySelector(`#grid [data-name="${CSS.escape(app.name)}"]`)) return
  const anchor = document.querySelector('#grid label.app')
  const btn = installedButton(app.name)
  if (anchor) anchor.before(btn)
  else document.querySelector('#grid')?.append(btn)
}

async function openNamed(name: string, url?: string) {
  try {
    await kernel.open(name, url)
  } catch (err) {
    console.error('load failed:', err)
  }
}

for (const btn of document.querySelectorAll<HTMLElement>('[data-url]')) {
  btn.addEventListener('click', () => void openNamed(btn.dataset.name ?? '', btn.dataset.url))
}

void kernel.installed().then((apps) => {
  for (const app of apps) placeInstalled(app)
})

const file = document.querySelector<HTMLInputElement>('#file')!
file.addEventListener('change', async () => {
  const picked = file.files?.[0]
  file.value = ''
  if (!picked) return
  try {
    const info = await kernel.install(await picked.text())
    placeInstalled(info)
    await kernel.open(info.name)
  } catch (err) {
    console.error('install failed:', err)
  }
})

const timeEl = document.querySelector<HTMLSpanElement>('#time')!
const tick = () => {
  timeEl.textContent = new Date()
    .toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    .replace(/\s?[AP]M/i, '')
}
tick()
setInterval(tick, 10_000)
