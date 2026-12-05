import type { EventProps, HostApi, MutateOp } from './api'

const EVENT_PROPS = [
  'value',
  'checked',
  'key',
  'code',
  'button',
  'detail',
] as const

export interface DomBridge {
  api: HostApi
  dispose(): void
}

export function createDomBridge(
  root: ShadowRoot,
  onEvent: (id: number, props: EventProps) => void,
  onPageError: (message: string) => void,
): DomBridge {
  // ref 0 is the page root (shadow root); other refs are elements
  const refs = new Map<number, Element | ShadowRoot>([[0, root]])
  const listeners = new Map<
    number,
    { node: EventTarget; type: string; fn: (ev: Event) => void }
  >()
  let next = 1
  let nextListener = 1

  const node = (ref: number) => {
    const n = refs.get(ref)
    if (!n) throw new Error(`unknown element ref ${ref}`)
    return n
  }

  const el = (ref: number) => {
    const n = node(ref)
    if (!(n instanceof Element)) throw new Error('ref is not an element')
    return n
  }

  const register = (element: Element) => {
    const ref = next++
    refs.set(ref, element)
    return ref
  }

  const applyOp = (op: MutateOp) => {
    switch (op.op) {
      case 'setText':
        el(op.ref).textContent = op.value
        return
      case 'setHTML':
        el(op.ref).innerHTML = op.value
        return
      case 'setAttr':
        el(op.ref).setAttribute(op.name, op.value)
        return
      case 'setStyle':
        ;(el(op.ref) as HTMLElement).style.setProperty(op.prop, op.value)
        return
      case 'release':
        if (op.ref !== 0) refs.delete(op.ref)
        return
    }
  }

  const api: HostApi = {
    query: (ref, selector) => {
      const found = node(ref).querySelector(selector)
      return found ? register(found) : null
    },
    queryAll: (ref, selector) =>
      [...node(ref).querySelectorAll(selector)].map(register),
    getText: (ref) => el(ref).textContent,
    getAttr: (ref, name) => el(ref).getAttribute(name),
    mutate: (ops) => {
      for (const op of ops) {
        try {
          applyOp(op)
        } catch (err) {
          onPageError(err instanceof Error ? err.message : String(err))
        }
      }
    },
    listen: (ref, type) => {
      const target = node(ref)
      const id = nextListener++
      const fn = (ev: Event) => onEvent(id, pickEventProps(ev))
      target.addEventListener(type, fn)
      listeners.set(id, { node: target, type, fn })
      return id
    },
    unlisten: (id) => {
      const listener = listeners.get(id)
      if (!listener) return
      listener.node.removeEventListener(listener.type, listener.fn)
      listeners.delete(id)
    },
  }

  return {
    api,
    dispose() {
      for (const listener of listeners.values()) {
        listener.node.removeEventListener(listener.type, listener.fn)
      }
      listeners.clear()
      refs.clear()
    },
  }
}

function pickEventProps(ev: Event): EventProps {
  const props: EventProps = {}
  const src = ev as unknown as Record<string, unknown>
  const target = ev.target as Record<string, unknown> | null
  for (const key of EVENT_PROPS) {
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
