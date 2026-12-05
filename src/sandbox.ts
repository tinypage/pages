import workerSource from './sandbox.worker.js?raw'

const CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:"

const HOST_METHODS = new Set([
  'query',
  'queryAll',
  'getText',
  'getAttr',
  'mutate',
  'listen',
  'unlisten',
  'reportError',
])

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
  emitDom(listener: number, props: unknown): void
  pause(): void
  resume(): void
  dispose(): void
}

export function startSandbox(
  doc: Document,
  options: {
    js: string
    pageId: number
    name: string
    callHost(method: string, args: unknown[]): unknown
    callKernel(
      service: string,
      method: string,
      args: unknown[],
    ): Promise<unknown>
  },
): Sandbox {
  const iframe = doc.createElement('iframe')
  iframe.hidden = true
  iframe.setAttribute('sandbox', 'allow-scripts')
  iframe.referrerPolicy = 'no-referrer'
  iframe.setAttribute('aria-hidden', 'true')
  iframe.srcdoc = srcdoc()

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
      if (!message.method || !HOST_METHODS.has(message.method)) {
        throw new Error('bad call')
      }
      return options.callHost(message.method, args)
    }
    if (message.ns === 'kernel') {
      if (!message.service || !message.method) throw new Error('bad call')
      return options.callKernel(message.service, message.method, args)
    }
    throw new Error('bad call')
  }

  doc.defaultView?.addEventListener('message', onWindowMessage)
  doc.body.appendChild(iframe)

  return {
    ready,
    deliver(topic, data) {
      post({ t: 'bus', topic, data })
    },
    emitDom(listener, props) {
      post({ t: 'dom-event', listener, props })
    },
    pause() {
      post({ t: 'pause' })
    },
    resume() {
      post({ t: 'resume' })
    },
    dispose() {
      clearTimeout(timeout)
      doc.defaultView?.removeEventListener('message', onWindowMessage)
      iframe.remove()
      if (!open && !failed) fail(new Error('sandbox disposed'))
      failed = true
    },
  }
}

function srcdoc(): string {
  const source = JSON.stringify(workerSource).replaceAll('<', '\\u003c')
  return `<!doctype html><head><meta http-equiv="Content-Security-Policy" content="${CSP}"></head><body><script>
const host = parent
const post = (data) => host.postMessage(data, '*')
const url = URL.createObjectURL(new Blob([${source}], { type: 'text/javascript' }))
const worker = new Worker(url)
URL.revokeObjectURL(url)
worker.onmessage = (event) => {
  const message = event.data
  if (message && message.t === 'rpc') post(message)
}
worker.onerror = () => post({ t: 'fail', message: 'sandbox worker error' })
addEventListener('message', (event) => {
  if (event.source !== host) return
  worker.postMessage(event.data)
})
post({ t: 'ready' })
</script>`
}
