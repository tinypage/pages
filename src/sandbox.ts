import frameSource from './frame.js?raw'
import workerSource from './sandbox.worker.js?raw'
import { pageSrcdoc } from './frame-doc'

interface RpcRequest {
  t: 'rpc'
  id: number
  ns: string
  method?: string
  service?: string
  args?: unknown
}

export interface Sandbox {
  ready: Promise<void>
  deliver(topic: string, data: unknown): void
  pause(): void
  resume(): void
  dispose(): void
}

export function startSandbox(
  parent: HTMLElement,
  options: {
    js: string
    pageId: number
    name: string
    html: string
    css: string
    dom: boolean
    callHost(method: string, args: unknown[]): unknown
    callKernel(
      service: string,
      method: string,
      args: unknown[],
    ): Promise<unknown>
  },
): Sandbox {
  const view = parent.ownerDocument.defaultView
  const iframe = parent.ownerDocument.createElement('iframe')
  iframe.className = 'body'
  iframe.title = options.name
  iframe.setAttribute('sandbox', 'allow-scripts')
  iframe.referrerPolicy = 'no-referrer'

  let settleReady: (() => void) | undefined
  let failReady: ((err: Error) => void) | undefined
  const ready = new Promise<void>((resolve, reject) => {
    settleReady = resolve
    failReady = reject
  })
  const queue: unknown[] = []
  let open = false
  let failed = false

  const timeout = setTimeout(() => fail(new Error('sandbox failed to start')), 5000)

  function post(message: unknown) {
    if (failed) return
    if (!open) {
      queue.push(message)
      return
    }
    iframe.contentWindow?.postMessage(message, '*')
  }

  function fail(err: Error) {
    if (failed || open) return
    failed = true
    clearTimeout(timeout)
    failReady?.(err)
  }

  function onWindowMessage(event: MessageEvent) {
    if (event.source !== iframe.contentWindow || event.origin !== 'null') return
    const message = event.data as { t?: string; message?: string } & RpcRequest
    if (!message || typeof message !== 'object') return
    if (message.t === 'ready') {
      if (open || failed) return
      open = true
      clearTimeout(timeout)
      post({
        t: 'run',
        id: options.pageId,
        name: options.name,
        js: options.js,
      })
      const queued = queue.splice(0)
      for (const item of queued) iframe.contentWindow?.postMessage(item, '*')
      settleReady?.()
      return
    }
    if (message.t === 'fail') {
      fail(new Error(message.message || 'sandbox failed to start'))
      return
    }
    if (message.t === 'log') {
      console.error(`${options.name}:`, String(message.message ?? ''))
      return
    }
    if (message.t === 'rpc' && typeof message.id === 'number') {
      void answer(message)
    }
  }

  async function answer(message: RpcRequest) {
    try {
      const value = await dispatch(message)
      post({ t: 'rpc-result', id: message.id, ok: true, value })
    } catch (err) {
      post({
        t: 'rpc-result',
        id: message.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  function dispatch(message: RpcRequest): unknown {
    const args = Array.isArray(message.args) ? message.args : null
    if (!args) throw new Error('bad call')
    if (message.ns === 'host') {
      if (message.method !== 'reportError') throw new Error('bad call')
      return options.callHost(message.method, args)
    }
    if (message.ns === 'kernel') {
      if (!message.service || !message.method) throw new Error('bad call')
      return options.callKernel(message.service, message.method, args)
    }
    throw new Error('bad call')
  }

  view?.addEventListener('message', onWindowMessage)
  parent.appendChild(iframe)
  iframe.srcdoc = pageSrcdoc({
    html: options.html,
    css: options.css,
    dom: options.dom,
    name: options.name,
    workerSource,
    frameSource,
    nonce: nonce(),
  })

  return {
    ready,
    deliver(topic, data) {
      post({ t: 'bus', topic, data })
    },
    pause() {
      post({ t: 'pause' })
    },
    resume() {
      post({ t: 'resume' })
    },
    dispose() {
      clearTimeout(timeout)
      view?.removeEventListener('message', onWindowMessage)
      iframe.remove()
      if (!open && !failed) fail(new Error('sandbox disposed'))
      failed = true
    },
  }
}

function nonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}
