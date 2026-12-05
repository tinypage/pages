// Builds the opaque iframe document. Page HTML stays inside the JSON payload,
// so the host parser never sees it as markup.

export function pageSrcdoc(input: {
  html: string
  css: string
  dom: boolean
  name: string
  workerSource: string
  frameSource: string
  nonce: string
}): string {
  if (/<\/script/i.test(input.frameSource)) {
    throw new Error('frame source breaks out of the sandbox script')
  }
  const csp = [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "navigate-to 'none'",
    "style-src 'unsafe-inline'",
    `script-src 'nonce-${input.nonce}' 'unsafe-eval'`,
    "script-src-attr 'none'",
    'worker-src blob:',
  ].join('; ')
  const payload = htmlAttr(
    JSON.stringify({
      html: input.html,
      css: input.css,
      dom: input.dom,
      name: input.name,
      worker: input.workerSource,
    }).replaceAll('<', '\\u003c'),
  )
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${csp}"><style>html,body{margin:0;height:100%;background:transparent}#mount{height:100%;overflow:auto}</style></head><body><script nonce="${input.nonce}" data-config="${payload}">${input.frameSource}</script></body></html>`
}

function htmlAttr(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
}
