import './style.css'
import * as Comlink from 'comlink'
import { registerSW } from 'virtual:pwa-register'
import type { KernelApi, PageInstance, UiApi } from './api'
import { attachPageBridge } from './bridge'

registerSW({ immediate: true })

const system = new Worker(new URL('./system.worker.ts', import.meta.url), {
  type: 'module',
})
const kernel = Comlink.wrap<KernelApi>(system)
const windowsEl = document.querySelector<HTMLDivElement>('#windows')!

const slotMap = new Map<
  number,
  { el: HTMLElement; port: MessagePort | null; name: string }
>()

// One foreground app at a time, like iOS — showing a window suspends the rest.
function foreground(el: HTMLElement) {
  for (const other of Array.from(windowsEl.children)) {
    ;(other as HTMLElement).hidden = other !== el
  }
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
    })

    el.append(head, body, homebar)
    windowsEl.appendChild(el)
    foreground(el)
    slotMap.set(inst.id, { el, port: inst.port, name: inst.name })
    if (inst.port)
      attachPageBridge(inst.port, shadow, (message) =>
        console.error(`${inst.name}:`, message),
      )
  },
  unmount(id: number) {
    const slot = slotMap.get(id)
    slot?.port?.close()
    slot?.el.remove()
    slotMap.delete(id)
  },
}
Comlink.expose(ui, system)

async function openIcon(btn: HTMLElement) {
  const url = btn.dataset.url!
  const name = btn.dataset.name
  for (const slot of slotMap.values()) {
    if (slot.name === name) {
      slot.el.hidden = false
      windowsEl.appendChild(slot.el) // bring to front
      foreground(slot.el)
      return
    }
  }
  try {
    await kernel.loadUrl(url)
  } catch (err) {
    console.error('load failed:', err)
  }
}

for (const btn of document.querySelectorAll<HTMLElement>('[data-url]')) {
  btn.addEventListener('click', () => void openIcon(btn))
}

const file = document.querySelector<HTMLInputElement>('#file')!
file.addEventListener('change', async () => {
  const f = file.files?.[0]
  if (f) await kernel.loadFile(f)
  file.value = ''
})

const timeEl = document.querySelector<HTMLSpanElement>('#time')!
const tick = () => {
  timeEl.textContent = new Date()
    .toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    .replace(/\s?[AP]M/i, '')
}
tick()
setInterval(tick, 10_000)
