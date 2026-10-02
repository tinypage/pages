import './style.css'
import { registerSW } from 'virtual:pwa-register'
import { expose, wrap } from 'comlink'
import type { KernelApi, KernelClient, PageInstance, UiApi } from './api'
import { attachPageBridge } from './bridge'

registerSW({ immediate: true })

const sysWorker = new Worker(new URL('./system.worker.ts', import.meta.url), {
  type: 'module',
})
const kernel = wrap<KernelApi>(sysWorker) as unknown as KernelClient

const slotsEl = document.querySelector<HTMLDivElement>('#slots')!
const slotMap = new Map<number, { el: HTMLElement; port: MessagePort | null }>()

const ui: UiApi = {
  mount(inst: PageInstance) {
    const host = document.createElement('section')
    host.className = 'page'

    const bar = document.createElement('header')
    const title = document.createElement('span')
    title.append(`${inst.id} · ${inst.name} `)
    const perms = document.createElement('span')
    perms.className = 'perms'
    perms.textContent = inst.permissions.join(' ') || '∅'
    title.append(perms)
    const close = document.createElement('button')
    close.textContent = 'unload'
    close.addEventListener('click', () => void kernel.unload(inst.id))
    bar.append(title, close)

    const body = document.createElement('div')
    const shadow = body.attachShadow({ mode: 'open' })
    shadow.innerHTML = `<style>${inst.css}</style>${inst.html}`
    if (inst.port) {
      attachPageBridge(inst.port, shadow, (err) =>
        console.error(`[page:${inst.name}]`, err),
      )
    }

    host.append(bar, body)
    slotsEl.append(host)
    slotMap.set(inst.id, { el: host, port: inst.port })
  },
  unmount(id) {
    const slot = slotMap.get(id)
    if (!slot) return
    slot.port?.close()
    slot.el.remove()
    slotMap.delete(id)
  },
}
expose(ui, sysWorker)

async function load(source: { url: string } | { file: File }) {
  try {
    if ('url' in source) await kernel.loadUrl(source.url)
    else await kernel.loadFile(source.file)
  } catch (err) {
    console.error('[kernel]', err)
  }
}

document.querySelector('#load-demo')!.addEventListener('click', () => {
  void load({ url: '/pages/hello.page' })
})

document.querySelector('#load-clock')!.addEventListener('click', () => {
  void load({ url: '/pages/clock.page' })
})

document.querySelector('#load-denied')!.addEventListener('click', () => {
  void load({ url: '/pages/denied.page' })
})

document.querySelector('#load-settings')!.addEventListener('click', () => {
  void load({ url: '/pages/settings.page' })
})

document.querySelector('#load-files')!.addEventListener('click', () => {
  void load({ url: '/pages/files.page' })
})

document
  .querySelector<HTMLInputElement>('#file')!
  .addEventListener('change', (e) => {
    const file = (e.target as HTMLInputElement).files?.[0]
    if (file) void load({ file })
    ;(e.target as HTMLInputElement).value = ''
  })

void load({ url: '/pages/hello.page' })
