import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-plugin-market'
import type {} from '@deepseek-ai/dsh-host-webserver'
import Schema from '@deepseek-ai/schemastery'
import { CatalogError, DEFAULT_CATALOG_URL, PLUGIN_ID, errorMessage, normalizeCatalogUrl, parseCatalog, type Catalog } from './catalog.ts'
import { AcademyMcpConnector, McpError } from './mcp.ts'
import { DEFAULT_MCP_URL, MCP_API, MCP_CALLBACK_FLAG, MCP_LANDING_PATH } from './mcp-types.ts'

export const name = PLUGIN_ID
export const inject = ['connection']

export const Config = Schema.object({
  catalogUrl: Schema.string().volatile().description('Public catalog JSON endpoint. HTTPS is required except for loopback development. Defaults to DSH_PLUGIN_ACADEMY_CATALOG_URL, then Plugin Academy. An empty string disables discovery.'),
  mcpUrl: Schema.string().volatile().description('Academy MCP endpoint. HTTPS is required except for loopback development. Defaults to DSH_PLUGIN_ACADEMY_MCP_URL, then https://mcp.plugin.academy/mcp. This is independent of the catalog URL.'),
  fetchTimeoutMs: Schema.natural().min(100).max(120000).default(15000).description('Deadline for fetching the catalog, including its body.'),
  maxBytes: Schema.natural().min(1).max(10485760).default(1048576).description('Maximum decoded catalog body size in bytes.'),
})

export type Config = ReturnType<typeof Config>

const PATH = '/api/dsh-plugin-academy/catalog'
const HEADERS = { 'Cache-Control': 'no-store' }
const STATUS: Record<CatalogError['code'], number> = {
  'not-configured': 503, 'invalid-catalog': 502, 'fetch-failed': 502,
  'too-large': 502, timeout: 504, cancelled: 503,
}

async function boundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const length = response.headers.get('content-length')
  if (length !== null && Number(length) > maxBytes) {
    await response.body?.cancel()
    throw new CatalogError('too-large', `Catalog exceeds the ${maxBytes}-byte limit.`)
  }
  if (response.body === null) throw new CatalogError('invalid-catalog', 'Catalog endpoint returned an empty body.')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new CatalogError('too-large', `Catalog exceeds the ${maxBytes}-byte limit.`)
      }
      chunks.push(chunk.value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

async function fetchCatalog(url: string, config: Config, signal: AbortSignal): Promise<Catalog> {
  const timeout = new AbortController()
  const combined = AbortSignal.any([signal, timeout.signal])
  const timer = setTimeout(() => timeout.abort(new Error('Catalog request timed out.')), config.fetchTimeoutMs)
  let body: Uint8Array
  try {
    const response = await fetch(url, { signal: combined, redirect: 'manual', credentials: 'omit' })
    if (!response.ok) {
      await response.body?.cancel()
      const redirect = response.status >= 300 && response.status < 400 ? ' Redirects are not allowed.' : ''
      throw new CatalogError('fetch-failed', `Catalog endpoint returned HTTP ${response.status}.${redirect}`)
    }
    body = await boundedBody(response, config.maxBytes)
  } catch (error) {
    if (error instanceof CatalogError) throw error
    if (timeout.signal.aborted) throw new CatalogError('timeout', `Catalog request exceeded ${config.fetchTimeoutMs} ms.`, { cause: error })
    if (signal.aborted) throw new CatalogError('cancelled', 'Catalog request was cancelled.', { cause: error })
    throw new CatalogError('fetch-failed', `Could not fetch catalog: ${errorMessage(error)}`, { cause: error })
  } finally {
    clearTimeout(timer)
  }
  let decoded: string
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(body)
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    throw new CatalogError('invalid-catalog', 'Catalog must be valid UTF-8.', { cause: error })
  }
  let json: unknown
  try {
    json = JSON.parse(decoded)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new CatalogError('invalid-catalog', `Catalog is not valid JSON: ${error.message}`, { cause: error })
  }
  return parseCatalog(json)
}

export function apply(ctx: Context, config: Config): void {
  const lifetime = new AbortController()
  let mcp: AcademyMcpConnector | undefined
  ctx.inject(['webServer'], scope => {
    scope.effect(() => scope.webServer.register({
      kind: 'exact', path: MCP_LANDING_PATH, resource: async () => {
        // A public, data-free document restores same-site navigation before Harness checks its Strict cookie.
        const nonce = crypto.randomUUID()
        return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Plugin Academy</title>
          <h1>Plugin Academy</h1><p>Returning to Harness...</p><p><a href="/">Return to Harness</a></p>
          <script nonce="${nonce}">
            const source = new URL(location.href);
            const target = new URL('/', location.origin);
            for (const key of ['code', 'state', 'iss', 'error', 'error_description', 'error_uri']) {
              for (const value of source.searchParams.getAll(key)) target.searchParams.append(key, value);
            }
            target.searchParams.set(${JSON.stringify(MCP_CALLBACK_FLAG)}, '1');
            if (target.searchParams.has('code') || target.searchParams.has('error')) location.replace(target.href);
          </script></html>`, { headers: {
          'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
        } })
      },
    }), 'dsh-plugin-academy: public OAuth landing')
  })
  ctx.inject(['credentials', 'tools'], scope => {
    const connector = new AcademyMcpConnector(scope,
      () => config.mcpUrl.get() ?? process.env.DSH_PLUGIN_ACADEMY_MCP_URL ?? DEFAULT_MCP_URL)
    mcp = connector
    scope.effect(() => {
      void connector.restore()
      return () => {
        if (mcp === connector) mcp = undefined
        connector.dispose()
      }
    }, 'dsh-plugin-academy: authorized MCP tools')
  })
  for (const action of ['status', 'connect', 'callback', 'disconnect'] as const) {
    ctx.effect(() => ctx.connection.fetch.register({
      path: `${MCP_API}/${action}`,
      methods: action === 'status' ? ['GET'] : ['POST'],
      requestBody: action === 'status' ? 'buffered' : 'streaming',
      fetch: async request => {
        const headers = new Headers({ ...HEADERS, 'Referrer-Policy': 'no-referrer' })
        const requestUrl = new URL(request.url)
        const source = request.headers.get('Origin')
        const sourceUrl = source && URL.canParse(source) ? new URL(source) : undefined
        const authority = request.headers.get('Host') ?? requestUrl.host
        const browser = ctx.get('webServer') !== undefined && (requestUrl.protocol === 'http:' || requestUrl.protocol === 'https:')
        const origin = browser && source ? source : undefined
        const cookieName = `${origin?.startsWith('https:') ? '__Host-' : ''}dsh-plugin-academy-oauth`
        const setState = (state: string, lifetime: number) => headers.set('Set-Cookie',
          `${cookieName}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${lifetime}${origin?.startsWith('https:') ? '; Secure' : ''}`)
        try {
          if (action === 'status') return Response.json(mcp ? await mcp.status()
            : { state: 'unavailable', toolCount: 0, error: null }, { headers })
          // Desktop's authenticated proxy strips Origin; Connection admits the owner before this handler.
          if (browser && source !== null && (!sourceUrl || sourceUrl.origin !== source ||
            (sourceUrl.protocol !== requestUrl.protocol && sourceUrl.protocol !== 'https:') ||
            !URL.canParse(`${sourceUrl.protocol}//${authority}`) ||
            sourceUrl.host !== new URL(`${sourceUrl.protocol}//${authority}`).host)) {
            throw new McpError(403, 'MCP account actions must originate from Harness.')
          }
          if (!request.headers.get('Content-Type')?.startsWith('application/json')) throw new McpError(415, 'Send JSON for MCP account actions.')
          if (!mcp) throw new McpError(503, 'Harness Tools and Credentials services are required for Academy MCP access.')
          const body = await boundedMcpBody(request)
          if (action !== 'connect' && body.desktop !== undefined) throw new McpError(400, 'Only connect accepts Desktop callback mode.')
          if (action === 'connect') {
            if (body.params !== undefined) throw new McpError(400, 'Connect does not accept callback parameters.')
            const result = await mcp.connect(body.desktop ? undefined : origin)
            if (origin && !body.desktop && result.state) setState(result.state, 600)
            return Response.json({ status: result.status, authorizationUrl: result.authorizationUrl }, { headers })
          }
          if (action === 'disconnect') {
            if (body.params !== undefined) throw new McpError(400, 'Disconnect does not accept callback parameters.')
            setState('', 0)
            return Response.json(await mcp.disconnect(), { headers })
          }
          if (!origin || body.params === undefined) throw new McpError(400, 'The browser sign-in response is missing.')
          const cookies = request.headers.get('Cookie')?.split(';').map(value => value.trim())
            .filter(value => value.startsWith(`${cookieName}=`)) ?? []
          const state = cookies.length === 1 ? cookies[0]?.slice(cookieName.length + 1) : undefined
          const status = await mcp.finish(origin, new URLSearchParams(body.params), state)
          setState('', 0)
          return Response.json(status, { headers })
        } catch (error) {
          console.warn(JSON.stringify({ event: 'academy_mcp_api_failed', type: error instanceof Error ? error.name : 'unknown' }))
          return Response.json({ error: error instanceof McpError ? error.message : 'Academy MCP account action failed.' },
            { status: error instanceof McpError ? error.status : 502, headers })
        }
      },
    }), `dsh-plugin-academy: MCP ${action}`)
  }
  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/dsh-plugin-academy/status',
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async () => Response.json({ available: ctx.get('pluginMarket') !== undefined }, { headers: HEADERS }),
  }), 'dsh-plugin-academy: registry status')
  ctx.effect(() => {
    const unregister = ctx.connection.fetch.register({
      path: PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const input = config.catalogUrl.get() ?? process.env.DSH_PLUGIN_ACADEMY_CATALOG_URL ?? DEFAULT_CATALOG_URL
          if (input.trim() === '') {
            throw new CatalogError('not-configured', 'No catalog endpoint is configured. Set catalogUrl in this plugin\'s configuration.')
          }
          const url = normalizeCatalogUrl(input)
          const catalog = await fetchCatalog(url, config, AbortSignal.any([lifetime.signal, request.signal]))
          return Response.json(catalog, { headers: HEADERS })
        } catch (error) {
          if (!(error instanceof CatalogError)) throw error
          return Response.json({ code: error.code, error: error.message }, { status: STATUS[error.code], headers: HEADERS })
        }
      },
    })
    return async () => {
      lifetime.abort(new Error('Plugin Academy plugin disposed.'))
      await unregister()
    }
  }, 'dsh-plugin-academy: catalog route')
}

async function boundedMcpBody(request: Request): Promise<{ params?: string; desktop?: boolean }> {
  if (!request.body) throw new McpError(400, 'The sign-in response is missing.')
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > 16 * 1024) throw new McpError(413, 'The sign-in response is too large.')
      chunks.push(chunk.value)
    }
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
  let body: unknown
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)))
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof TypeError)) throw error
    throw new McpError(400, 'The sign-in response is not valid JSON.')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
    Object.keys(body).some(key => key !== 'params' && key !== 'desktop') ||
    ('params' in body && typeof body.params !== 'string') || ('desktop' in body && typeof body.desktop !== 'boolean')) {
    throw new McpError(400, 'Send an account action with optional Desktop callback mode or the sign-in response parameters.')
  }
  return {
    ...'params' in body && typeof body.params === 'string' ? { params: body.params } : {},
    ...'desktop' in body && typeof body.desktop === 'boolean' ? { desktop: body.desktop } : {},
  }
}
