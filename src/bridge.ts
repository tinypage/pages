import { expose, releaseProxy } from 'comlink'
import type { EventCallback, EventProps, HostApi, MutateOp } from './api'

const EVENT_PROPS = [
  'value',
  'checked',
  'key',
  'code',
  'button',
  'detail',
] as const

export function attachPageBridge(
  port: MessagePort,
  root: ShadowRoot,
  onPageError: (message: string) => void,
) {
  // ref 0 is the page root (shadow root); other refs are elements
  const refs = new Map<number, Element | ShadowRoot>([[0, root]])
  const listeners = new Map<
    number,
    {
      node: EventTarget
      type: string
      fn: (ev: Event) => void
      cb: EventCallback
    }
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

  const register = (e: Element) => {
    const ref = next++
    refs.set(ref, e)
    return ref
  }

  const applyOp = (o: MutateOp) => {
    switch (o.op) {
      case 'setText':
        el(o.ref).textContent = o.value
        return
      case 'setHTML':
        el(o.ref).innerHTML = o.value
        return
      case 'setAttr':
        el(o.ref).setAttribute(o.name, o.value)
        return
      case 'setStyle':
        ;(el(o.ref) as HTMLElement).style.setProperty(o.prop, o.value)
        return
      case 'release':
        if (o.ref !== 0) refs.delete(o.ref)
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
      for (const o of ops) {
        try {
          applyOp(o)
        } catch (err) {
          onPageError(err instanceof Error ? err.message : String(err))
        }
      }
    },
    listen: (ref, type, cb) => {
      const target = node(ref)
      const fn = (ev: Event) => void cb(pickEventProps(ev))
      target.addEventListener(type, fn)
      const id = nextListener++
      listeners.set(id, { node: target, type, fn, cb })
      return id
    },
    unlisten: (id) => {
      const l = listeners.get(id)
      if (!l) return
      l.node.removeEventListener(l.type, l.fn)
      ;(l.cb as unknown as Partial<Record<symbol, () => void>>)[
        releaseProxy
      ]?.()
      listeners.delete(id)
    },
    reportError: (message) => onPageError(message),
  }

  expose(api, port)
}

function pickEventProps(ev: Event): EventProps {
  const props: EventProps = {}
  const src = ev as unknown as Record<string, unknown>
  const t = ev.target as Record<string, unknown> | null
  for (const k of EVENT_PROPS) {
    const v = src[k] ?? t?.[k]
    if (
      typeof v === 'string' ||
      typeof v === 'number' ||
      typeof v === 'boolean'
    ) {
      props[k] = v
    }
  }
  return props
}
