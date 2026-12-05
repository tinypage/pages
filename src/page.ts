export const PAGE_FORMAT_VERSION = '0.1'

export interface PageFile {
  name: string
  html: string
  css: string
  js: string
  permissions: string[]
}

export function parsePage(text: string): PageFile {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error('invalid .page file: not valid JSON')
  }

  const p = data as Record<string, unknown>
  if (p.$page !== PAGE_FORMAT_VERSION) {
    throw new Error(`unsupported page format version: ${String(p.$page)}`)
  }
  for (const key of ['name', 'html', 'css', 'js'] as const) {
    if (typeof p[key] !== 'string') {
      throw new Error(`invalid .page file: "${key}" must be a string`)
    }
  }
  if ((p.name as string) === '' || p.name === '.' || p.name === '..') {
    throw new Error('invalid .page file: "name" must not be empty, "." or ".."')
  }
  if (!(p.html as string).trim()) {
    throw new Error('invalid .page file: "html" must not be empty')
  }
  const perms = p.permissions ?? []
  if (!Array.isArray(perms) || perms.some((perm) => typeof perm !== 'string')) {
    throw new Error('invalid .page file: "permissions" must be a string array')
  }
  return {
    name: p.name as string,
    html: p.html as string,
    css: p.css as string,
    js: p.js as string,
    permissions: perms as string[],
  }
}
