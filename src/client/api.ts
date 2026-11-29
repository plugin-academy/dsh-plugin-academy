import type { ClientTransportHooks } from '@deepseek-ai/dsh-client-connection/client'

declare global {
  var __DSH_TRANSPORT__: ClientTransportHooks | undefined
}

export function fetchHost(path: string, init: RequestInit): Promise<Response> {
  const transport = globalThis.__DSH_TRANSPORT__?.fetch
  return transport ? transport(path, init) : fetch(new URL(path, document.baseURI), init)
}
