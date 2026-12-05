// Privileged script for the opaque app document. Page JS does not run here.
// Static HTML and el.html() share parseFragment(); CSP blocks subresource loads.
'use strict'

const DROP_TAGS = new Set([
  'script',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'link',
  'meta',
  'base',
  'form',
  'portal',
  'noscript',
])

const URL_ATTRS = new Set([
  'href',
  'src',
  'xlink:href',
  'action',
  'formaction',
])

function dangerousUrl(value) {
  const v = String(value)
    .replace(/[\u0000-\u001f\s]+/g, '')
    .toLowerCase()
  return (
    v.startsWith('javascript:') ||
    v.startsWith('vbscript:') ||
    v.startsWith('data:')
  )
}

function blockedAttr(name, value) {
  const n = String(name).toLowerCase()
  if (n.startsWith('on') || n === 'srcdoc') return true
  return URL_ATTRS.has(n) && dangerousUrl(value)
}

function sanitize(root) {
  for (const node of root.querySelectorAll('*')) {
    if (DROP_TAGS.has(node.tagName.toLowerCase())) {
      node.remove()
      continue
    }
    for (const attr of [...node.attributes]) {
      if (blockedAttr(attr.name, attr.value)) node.removeAttribute(attr.name)
    }
  }
}

function parseFragment(html, tag) {
  const doc = document.implementation.createHTMLDocument('')
  const ctx = doc.createElement(tag)
  ctx.innerHTML = String(html)
  sanitize(ctx)
  return [...ctx.childNodes]
}

function blockNavigation(event) {
  for (const node of event.composedPath()) {
    if (!(node instanceof Element)) continue
    const tag = node.tagName
    if (tag === 'A' || tag === 'AREA') {
      event.preventDefault()
      return
    }
  }
}

function createBridge(root, onEvent, onPageError) {
  const refs = new Map([[0, root]])
  const listeners = new Map()
  let next = 1
  let nextListener = 1

  const node = (ref) => {
    const found = refs.get(ref)
    if (!found) throw new Error(`unknown element ref ${ref}`)
    return found
  }

  const el = (ref) => {
    const found = node(ref)
    if (!(found instanceof Element)) throw new Error('ref is not an element')
    return found
  }

  const register = (element) => {
    const ref = next++
    refs.set(ref, element)
    return ref
  }

  const applyOp = (op) => {
    switch (op.op) {
      case 'setText':
        el(op.ref).textContent = op.value
        return
      case 'setHTML': {
        const target = el(op.ref)
        target.replaceChildren(...parseFragment(op.value, target.tagName))
        return
      }
      case 'setAttr':
        if (blockedAttr(op.name, op.value)) return
        el(op.ref).setAttribute(op.name, op.value)
        return
      case 'setStyle':
        el(op.ref).style.setProperty(op.prop, op.value)
        return
      case 'release':
        if (op.ref !== 0) refs.delete(op.ref)
        return
      default:
        throw new Error('bad call')
    }
  }

  return {
    query(ref, selector) {
      const found = node(ref).querySelector(selector)
      return found ? register(found) : null
    },
    queryAll(ref, selector) {
      return [...node(ref).querySelectorAll(selector)].map(register)
    },
    getText(ref) {
      return el(ref).textContent
    },
    getAttr(ref, name) {
      return el(ref).getAttribute(name)
    },
    mutate(ops) {
      for (const op of ops) {
        try {
          applyOp(op)
        } catch (err) {
          onPageError(err instanceof Error ? err.message : String(err))
        }
      }
    },
    listen(ref, type) {
      const target = node(ref)
      const id = nextListener++
      const fn = (event) => onEvent(id, pickEventProps(event))
      target.addEventListener(type, fn)
      listeners.set(id, { node: target, type, fn })
      return id
    },
    unlisten(id) {
      const listener = listeners.get(id)
      if (!listener) return
      listener.node.removeEventListener(listener.type, listener.fn)
      listeners.delete(id)
    },
  }
}

function pickEventProps(event) {
  const props = {}
  const src = event
  const target = event.target
  for (const key of ['value', 'checked', 'key', 'code', 'button', 'detail']) {
    const value = src[key] ?? target?.[key]
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      props[key] = value
    }
  }
  return props
}

function startFrame(config) {
  const hostWin = parent
  const post = (data) => hostWin.postMessage(data, '*')
  const mount = document.createElement('div')
  mount.id = 'mount'
  document.body.appendChild(mount)
  const shadow = mount.attachShadow({ mode: 'open' })
  const style = document.createElement('style')
  style.textContent = config.css
  shadow.append(style, ...parseFragment(config.html, 'div'))

  addEventListener('click', blockNavigation, true)
  addEventListener('auxclick', blockNavigation, true)
  addEventListener('submit', (event) => event.preventDefault(), true)

  const url = URL.createObjectURL(
    new Blob([config.worker], { type: 'text/javascript' }),
  )
  const worker = new Worker(url)
  URL.revokeObjectURL(url)
  const bridge = config.dom
    ? createBridge(
        shadow,
        (id, props) =>
          worker.postMessage({ t: 'dom-event', listener: id, props }),
        (message) => post({ t: 'log', message }),
      )
    : null

  const deny = `permission denied: dom (page "${config.name}")`
  const domMethods = new Set([
    'query',
    'queryAll',
    'getText',
    'getAttr',
    'mutate',
    'listen',
    'unlisten',
  ])

  const answerDom = (message) => {
    if (!bridge) {
      worker.postMessage({
        t: 'rpc-result',
        id: message.id,
        ok: false,
        error: deny,
      })
      return
    }
    try {
      const args = Array.isArray(message.args) ? message.args : null
      if (!args || !domMethods.has(message.method)) throw new Error('bad call')
      const value = bridge[message.method](...args)
      worker.postMessage({ t: 'rpc-result', id: message.id, ok: true, value })
    } catch (err) {
      worker.postMessage({
        t: 'rpc-result',
        id: message.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  worker.onmessage = (event) => {
    const message = event.data
    if (!message || message.t !== 'rpc') return
    if (message.ns === 'host' && message.method !== 'reportError') {
      answerDom(message)
      return
    }
    post(message)
  }
  worker.onerror = () => post({ t: 'fail', message: 'sandbox worker error' })

  addEventListener('message', (event) => {
    if (event.source !== hostWin) return
    const message = event.data
    if (!message || typeof message !== 'object') return
    worker.postMessage(message)
  })

  post({ t: 'ready' })
}

try {
  startFrame(JSON.parse(document.currentScript.dataset.config))
} catch (err) {
  parent.postMessage(
    {
      t: 'fail',
      message: err instanceof Error ? err.message : String(err),
    },
    '*',
  )
}
