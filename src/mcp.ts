import type { Context } from '@deepseek-ai/cordis'
import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { credentialKey, type CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { createMcpToolDefinition } from '@deepseek-ai/dsh-mcp-client'
import {
  Client, StreamableHTTPClientTransport, UnauthorizedError, InsufficientScopeError, auth,
  discoverOAuthServerInfo, IssuerMismatchError, type OAuthClientProvider, type OAuthDiscoveryState,
  type StoredOAuthClientInformation, type StoredOAuthTokens,
} from '@modelcontextprotocol/client'
import {
  OAuthClientInformationSchema, OAuthMetadataSchema, OAuthProtectedResourceMetadataSchema, OAuthTokensSchema,
} from '@modelcontextprotocol/core'
import { z } from 'zod'
import { normalizeCatalogUrl } from './catalog.ts'
import { MCP_LANDING_PATH, type McpConnectResult, type McpStatus } from './mcp-types.ts'

const key = credentialKey('dsh-plugin-academy', 'mcp')
const scopes = ['academy:read', 'progress:read', 'progress:write', 'offline_access']
const discoverySchema = z.object({
  authorizationServerUrl: z.string().url(),
  authorizationServerMetadata: OAuthMetadataSchema.extend({
    authorization_response_iss_parameter_supported: z.boolean().optional(),
  }).optional(),
  resourceMetadata: OAuthProtectedResourceMetadataSchema.optional(),
  resourceMetadataUrl: z.string().url().optional(),
})
const grantSchema = z.object({
  version: z.literal(1),
  serverUrl: z.string().url(),
  redirectUrl: z.string().url(),
  client: OAuthClientInformationSchema.extend({ issuer: z.string().url() }).optional(),
  tokens: OAuthTokensSchema.extend({ issuer: z.string().url(), token_type: z.string().regex(/^bearer$/i) }).optional(),
  discovery: discoverySchema.optional(),
  pending: z.object({
    state: z.string().uuid(), expiresAt: z.number(),
    verifier: z.string().optional(), authorizationUrl: z.string().url().optional(),
  }).optional(),
})
type Grant = z.infer<typeof grantSchema>
type Tool = Awaited<ReturnType<Client['listTools']>>['tools'][number]

function equalState(actual: string | null | undefined, expected: string): boolean {
  if (!actual) return false
  const value = Buffer.from(actual)
  const saved = Buffer.from(expected)
  return value.length === saved.length && timingSafeEqual(value, saved)
}

interface LoopbackAuthorization {
  origin: string
  closed: boolean
  authorize: (url: string, state: string) => string
  close: () => void
}

async function createLoopbackAuthorization(
  finish: (origin: string, params: URLSearchParams, state: string | undefined) => Promise<McpStatus>,
  signal: AbortSignal,
): Promise<LoopbackAuthorization> {
  signal.throwIfAborted()
  let origin = ''
  let closed = false
  let authorization: { url: string; state: string; ticket: string; used: boolean } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const server = createServer({ maxHeaderSize: 16 * 1024, headersTimeout: 5000, requestTimeout: 15000 }, (request, response) => {
    const reply = (status: number, message: string) => {
      response.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      })
      response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Plugin Academy</title><h1>Plugin Academy</h1><p>${message}</p></html>`)
    }
    void (async () => {
      if (!origin || request.headers.host !== new URL(origin).host) throw new McpError(403, 'Invalid callback host.')
      if (request.method !== 'GET') throw new McpError(405, 'Use the browser sign-in link.')
      if (Buffer.byteLength(request.url ?? '') > 16 * 1024) throw new McpError(413, 'The sign-in response is too large.')
      const url = new URL(request.url ?? '/', origin)
      const cookieName = `dsh-plugin-academy-oauth-${new URL(origin).port}`
      if (url.pathname === '/start') {
        if (!authorization || authorization.used || url.searchParams.getAll('ticket').length !== 1 ||
          !equalState(url.searchParams.get('ticket'), authorization.ticket)) {
          throw new McpError(400, 'The browser sign-in link has expired.')
        }
        authorization.used = true
        response.writeHead(303, {
          Location: authorization.url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
          'Set-Cookie': `${cookieName}=${authorization.state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600`,
        })
        response.end()
        return
      }
      if (url.pathname !== MCP_LANDING_PATH) throw new McpError(404, 'Unknown callback path.')
      const cookies = (request.headers.cookie ?? '').split(';').map(value => value.trim())
        .filter(value => value.startsWith(`${cookieName}=`))
      const state = cookies.length === 1 ? cookies[0]?.slice(cookieName.length + 1) : undefined
      if (!authorization?.used || !equalState(state, authorization.state)) throw new McpError(400, 'The sign-in response is not browser-bound.')
      await finish(origin, url.searchParams, state)
      response.setHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`)
      reply(200, 'Connected. Return to Harness; your Academy tools are ready.')
      close()
    })().catch(error => {
      console.warn(JSON.stringify({ event: 'academy_mcp_loopback_rejected', type: error instanceof Error ? error.name : 'unknown' }))
      if (!response.headersSent) reply(error instanceof McpError ? error.status : 502, 'Sign-in could not finish. Return to Harness and connect again.')
      else response.end()
    })
  })
  const close = () => {
    closed = true
    if (timer) clearTimeout(timer)
    signal.removeEventListener('abort', abort)
    server.close()
  }
  const abort = () => { close(); server.closeAllConnections() }
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve() })
    })
    const address = server.address()
    if (!address || typeof address === 'string') throw new McpError(502, 'Harness could not open a browser callback.')
    origin = `http://127.0.0.1:${address.port}`
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) { abort(); signal.throwIfAborted() }
    server.on('error', error => {
      console.warn(JSON.stringify({ event: 'academy_mcp_loopback_failed', type: error.name }))
      abort()
    })
    timer = setTimeout(abort, 10 * 60 * 1000)
    timer.unref()
    return {
      origin, get closed() { return closed }, close: abort,
      authorize(url, state) {
        if (closed) throw new McpError(400, 'The browser sign-in link has expired. Connect again.')
        if (!authorization || authorization.state !== state || authorization.used) {
          authorization = { url, state, ticket: crypto.randomUUID(), used: false }
        }
        return new URL(`/start?ticket=${authorization.ticket}`, origin).href
      },
    }
  } catch (error) {
    abort()
    throw error
  }
}

export class McpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'McpError'
    this.status = status
  }
}

function parseGrant(record: CredentialRecord | undefined): Grant | undefined {
  if (!record) return undefined
  const parsed = record.kind === 'grant' ? grantSchema.safeParse(record.payload) : undefined
  if (!parsed?.success) throw new McpError(409, 'Stored Academy credentials are invalid. Disconnect to reset them.')
  normalizeCatalogUrl(parsed.data.serverUrl)
  normalizeCatalogUrl(parsed.data.redirectUrl)
  if (parsed.data.client && parsed.data.tokens && parsed.data.client.issuer !== parsed.data.tokens.issuer) {
    throw new McpError(409, 'Stored Academy credentials have different issuers. Disconnect before reconnecting.')
  }
  return parsed.data
}

export class AcademyOAuthProvider implements OAuthClientProvider {
  readonly grant: Grant

  constructor(grant: Grant) {
    this.grant = grant
  }

  get redirectUrl() { return this.grant.redirectUrl }
  get clientMetadata() {
    return {
      client_name: 'Plugin Academy for DeepSeek Harness',
      client_uri: 'https://plugin.academy',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: scopes.join(' '),
    }
  }

  private assertIssuer(issuer?: string) {
    const saved = this.grant.client?.issuer ?? this.grant.tokens?.issuer
    if (issuer && saved && issuer !== saved) throw new McpError(409, 'Academy changed authorization servers. Disconnect before reconnecting.')
  }

  clientInformation(context?: { issuer: string }) {
    this.assertIssuer(context?.issuer)
    return this.grant.client
  }
  saveClientInformation(client: StoredOAuthClientInformation, context?: { issuer: string }) {
    const issuer = client.issuer ?? context?.issuer
    this.assertIssuer(issuer)
    this.grant.client = grantSchema.shape.client.unwrap().parse({ ...client, issuer })
  }
  tokens(context?: { issuer: string }) {
    this.assertIssuer(context?.issuer)
    return this.grant.tokens
  }
  saveTokens(tokens: StoredOAuthTokens, context?: { issuer: string }) {
    const issuer = tokens.issuer ?? context?.issuer
    this.assertIssuer(issuer)
    this.grant.tokens = grantSchema.shape.tokens.unwrap().parse({ ...tokens, issuer })
  }
  saveDiscoveryState(discovery: OAuthDiscoveryState) {
    this.assertIssuer(discovery.authorizationServerUrl)
    // The protected store rejects explicitly undefined values supplied by SDK discovery.
    this.grant.discovery = discoverySchema.parse({
      authorizationServerUrl: discovery.authorizationServerUrl,
      ...discovery.authorizationServerMetadata === undefined ? {} : { authorizationServerMetadata: discovery.authorizationServerMetadata },
      ...discovery.resourceMetadata === undefined ? {} : { resourceMetadata: discovery.resourceMetadata },
      ...discovery.resourceMetadataUrl === undefined ? {} : { resourceMetadataUrl: discovery.resourceMetadataUrl },
    })
  }
  discoveryState(): OAuthDiscoveryState | undefined {
    const state = this.grant.discovery
    if (!state) return undefined
    return {
      authorizationServerUrl: state.authorizationServerUrl,
      ...(state.authorizationServerMetadata ? { authorizationServerMetadata: state.authorizationServerMetadata } : {}),
      ...(state.resourceMetadata ? { resourceMetadata: state.resourceMetadata } : {}),
      ...(state.resourceMetadataUrl ? { resourceMetadataUrl: state.resourceMetadataUrl } : {}),
    }
  }
  state() {
    if (!this.grant.pending || this.grant.pending.expiresAt <= Date.now()) {
      this.grant.pending = { state: crypto.randomUUID(), expiresAt: Date.now() + 10 * 60 * 1000 }
    }
    return this.grant.pending.state
  }
  saveCodeVerifier(verifier: string) {
    this.state()
    if (!this.grant.pending) throw new McpError(500, 'The authorization transaction was not created.')
    this.grant.pending.verifier = verifier
  }
  codeVerifier() {
    if (!this.grant.pending?.verifier || this.grant.pending.expiresAt <= Date.now()) throw new McpError(400, 'Sign-in expired. Connect again.')
    return this.grant.pending.verifier
  }
  redirectToAuthorization(url: URL) {
    if (!this.grant.pending) throw new McpError(500, 'The authorization transaction was not created.')
    this.grant.pending.authorizationUrl = normalizeCatalogUrl(url.href)
  }
  async validateResourceURL(server: string | URL, resource?: string) {
    if (String(server) !== this.grant.serverUrl || (resource && resource !== this.grant.serverUrl)) {
      throw new McpError(502, 'Academy returned a different MCP resource audience.')
    }
    return new URL(this.grant.serverUrl)
  }
  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    if (scope === 'all' || scope === 'client') {
      delete this.grant.client
      delete this.grant.tokens
    }
    if (scope === 'tokens') delete this.grant.tokens
    if (scope === 'all' || scope === 'verifier') delete this.grant.pending
    if (scope === 'all' || scope === 'discovery') delete this.grant.discovery
  }
}

export class AcademyMcpConnector {
  private ctx: Context
  private serverUrl: () => string
  private fetchFn: typeof fetch
  private lifetime = new AbortController()
  private loopback: Promise<LoopbackAuthorization> | undefined
  private disposers: (() => void)[] = []
  private current: McpStatus = { state: 'disconnected', toolCount: 0, error: null }

  constructor(ctx: Context, serverUrl: () => string, fetchFn: typeof fetch = fetch) {
    this.ctx = ctx
    this.serverUrl = serverUrl
    this.fetchFn = async (input, init) => {
      normalizeCatalogUrl(input instanceof Request ? input.url : String(input))
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
      const response = await fetchFn(input, {
        ...init, credentials: 'omit', redirect: 'manual',
        signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(15000), ...(signal ? [signal] : [])]),
      })
      if (!response.body) return response
      let bytes = 0
      return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength
          if (bytes > 4 * 1024 * 1024) throw new McpError(502, 'Academy returned a response larger than 4 MiB.')
          controller.enqueue(chunk)
        },
      })), { status: response.status, statusText: response.statusText, headers: response.headers })
    }
  }

  private unregister() {
    for (const dispose of this.disposers.splice(0)) dispose()
    this.current.toolCount = 0
  }

  private failure(error: unknown): McpError {
    const authorization = error instanceof UnauthorizedError || error instanceof InsufficientScopeError ||
      (error instanceof McpError && error.status === 401)
    const failure = error instanceof McpError ? error : new McpError(authorization ? 401 : 502,
      authorization ? 'Sign in again to authorize the Academy tools.' : 'Academy could not finish this request. Try connecting again.')
    if (authorization) this.unregister()
    this.current = { state: authorization ? 'authorization_required' : 'error', toolCount: this.disposers.length, error: failure.message }
    console.warn(JSON.stringify({ event: 'academy_mcp_failed', type: error instanceof Error ? error.name : 'unknown', status: failure.status }))
    return failure
  }

  private async withGrant<T>(operation: (provider: AcademyOAuthProvider) => Promise<T>, redirectUrl?: string, whenMissing?: () => T): Promise<T> {
    let outcome: { ok: true; value: T } | { ok: false; error: unknown } | undefined
    await this.ctx.credentials.modifyRecord(key, async record => {
      if (this.lifetime.signal.aborted) throw new McpError(503, 'The Plugin Academy plugin was disabled.')
      let grant = parseGrant(record)
      const serverUrl = grant && whenMissing ? grant.serverUrl : normalizeCatalogUrl(this.serverUrl())
      if (grant && (grant.serverUrl !== serverUrl || (redirectUrl && grant.redirectUrl !== redirectUrl))) {
        if (redirectUrl && (!grant.tokens || grant.pending)) grant = { version: 1, serverUrl, redirectUrl }
        else throw new McpError(409, 'The Academy endpoint or Harness address changed. Disconnect before reconnecting.')
      }
      if (!grant) {
        if (!redirectUrl && whenMissing) {
          outcome = { ok: true, value: whenMissing() }
          return undefined
        }
        if (!redirectUrl) throw new McpError(401, 'Academy is not connected. Connect your Google account first.')
        grant = { version: 1, serverUrl, redirectUrl }
      }
      const provider = new AcademyOAuthProvider(grant)
      try {
        outcome = { ok: true, value: await operation(provider) }
      } catch (error) {
        outcome = { ok: false, error }
      }
      // Commit rotated tokens and pending PKCE state even when the SDK requests browser authorization.
      return { kind: 'grant', payload: provider.grant }
    })
    if (!outcome) throw new McpError(500, 'Credential storage did not execute the authorization transaction.')
    if (!outcome.ok) throw outcome.error
    return outcome.value
  }

  private async withClient<T>(provider: AcademyOAuthProvider, operation: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client({ name: 'Plugin Academy for DeepSeek Harness', version: '0.1.0' }, {
      versionNegotiation: { mode: 'auto' }, listMaxPages: 4,
    })
    const transport = new StreamableHTTPClientTransport(new URL(provider.grant.serverUrl), {
      authProvider: provider, fetch: this.fetchFn, redirectPolicy: 'same-origin',
    })
    try {
      await client.connect(transport, { timeout: 15000 })
      return await operation(client)
    } finally {
      await client.close()
    }
  }

  private register(tools: Tool[]) {
    if (this.lifetime.signal.aborted) throw new McpError(503, 'The Plugin Academy plugin was disabled.')
    if (!tools.length || tools.length > 64 || new Set(tools.map(tool => tool.name)).size !== tools.length ||
      tools.some(tool => !/^[A-Za-z0-9_-]{1,43}$/.test(tool.name))) {
      throw new McpError(502, 'Academy returned an invalid or unsupported tool list.')
    }
    const definitions = tools.map(tool => createMcpToolDefinition(this.ctx, {
      name: `mcp__plugin_academy__${tool.name}`,
      rawName: tool.name,
      description: tool.description ?? tool.name,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      taskRequired: tool.execution?.taskSupport === 'required',
      call: (args, execution) => this.callTool(tool.name, args, execution.signal),
    }))
    this.unregister()
    try {
      for (const definition of definitions) this.disposers.push(this.ctx.tools.register(definition))
    } catch (error) {
      this.unregister()
      throw error
    }
    this.current = { state: 'connected', toolCount: this.disposers.length, error: null }
  }

  async restore(): Promise<void> {
    try {
      const grant = parseGrant(await this.ctx.credentials.readRecord(key))
      if (!grant?.tokens || grant.pending) {
        this.current = { state: grant?.pending ? 'authorization_required' : 'disconnected', toolCount: 0, error: null }
        return
      }
      const tools = await this.withGrant(provider => this.withClient(provider, async client => (await client.listTools()).tools))
      this.register(tools)
    } catch (error) {
      this.failure(error)
    }
  }

  async status(): Promise<McpStatus> {
    const grant = parseGrant(await this.ctx.credentials.readRecord(key))
    if (!grant?.tokens && this.current.state === 'connected') {
      this.unregister()
      this.current = { state: grant?.pending ? 'authorization_required' : 'disconnected', toolCount: 0, error: null }
    }
    return { ...this.current }
  }

  async connect(origin?: string): Promise<McpConnectResult & { state?: string }> {
    this.current = { state: 'connecting', toolCount: this.disposers.length, error: null }
    try {
      let callback: LoopbackAuthorization | undefined
      if (!origin) {
        const saved = parseGrant(await this.ctx.credentials.readRecord(key))
        if (saved?.tokens && !saved.pending && scopes.every(scope => saved.tokens?.scope?.split(/\s+/).includes(scope))) {
          origin = new URL(saved.redirectUrl).origin
        } else {
          this.loopback ??= createLoopbackAuthorization((base, params, state) => this.finish(base, params, state), this.lifetime.signal)
          const pendingCallback = this.loopback
          callback = await pendingCallback
          if (callback.closed) {
            if (this.loopback === pendingCallback) {
              this.loopback = createLoopbackAuthorization((base, params, state) => this.finish(base, params, state), this.lifetime.signal)
            }
            callback = await this.loopback
          }
          origin = callback.origin
        }
      }
      const result = await this.withGrant(async provider => {
        if (provider.grant.pending && provider.grant.pending.expiresAt <= Date.now()) delete provider.grant.pending
        if (provider.grant.pending?.authorizationUrl) {
          const requested = new URL(provider.grant.pending.authorizationUrl).searchParams.get('scope')?.split(/\s+/) ?? []
          if (scopes.every(scope => requested.includes(scope))) {
            return { authorizationUrl: provider.grant.pending.authorizationUrl, state: provider.grant.pending.state }
          }
          delete provider.grant.pending
        }
        const granted = provider.grant.tokens?.scope?.split(/\s+/) ?? []
        if (!provider.grant.tokens || !scopes.every(scope => granted.includes(scope))) {
          const result = await auth(provider, {
            serverUrl: provider.grant.serverUrl, scope: scopes.join(' '), fetchFn: this.fetchFn,
            forceReauthorization: Boolean(provider.grant.tokens),
          })
          if (result === 'REDIRECT') {
            if (!provider.grant.pending?.authorizationUrl) throw new McpError(502, 'Academy did not provide an authorization link.')
            return { authorizationUrl: provider.grant.pending.authorizationUrl, state: provider.grant.pending.state }
          }
        }
        const tools = await this.withClient(provider, async client => (await client.listTools()).tools)
        return { authorizationUrl: null, tools }
      }, new URL(MCP_LANDING_PATH, origin).href)
      if ('tools' in result && result.tools) this.register(result.tools)
      else {
        this.unregister()
        this.current = { state: 'authorization_required', toolCount: 0, error: null }
      }
      const authorizationUrl = callback && result.authorizationUrl && 'state' in result && result.state
        ? callback.authorize(result.authorizationUrl, result.state) : result.authorizationUrl
      if (callback && !authorizationUrl) callback.close()
      return { status: await this.status(), authorizationUrl, ...('state' in result ? { state: result.state } : {}) }
    } catch (error) {
      if (this.loopback) {
        void this.loopback.then(callback => callback.close(), () => undefined)
        this.loopback = undefined
      }
      throw this.failure(error)
    }
  }

  async finish(origin: string, params: URLSearchParams, cookieState: string | undefined): Promise<McpStatus> {
    try {
      const tools = await this.withGrant(async provider => {
        if (provider.grant.redirectUrl !== new URL(MCP_LANDING_PATH, origin).href ||
          provider.grant.serverUrl !== normalizeCatalogUrl(this.serverUrl())) {
          throw new McpError(400, 'The sign-in response does not match this Harness connection.')
        }
        const pending = provider.grant.pending
        const states = params.getAll('state')
        if (!pending || pending.expiresAt <= Date.now() || states.length !== 1 ||
          !equalState(states[0], pending.state) || !equalState(cookieState, pending.state) ||
          params.getAll('iss').length > 1 || params.getAll('code').length > 1) {
          throw new McpError(400, 'Sign-in is unbound, expired, or already used. Connect again.')
        }
        // Consume the saved state under the credential lock before any token exchange.
        delete pending.authorizationUrl
        pending.state = crypto.randomUUID()
        const transport = new StreamableHTTPClientTransport(new URL(provider.grant.serverUrl), { authProvider: provider, fetch: this.fetchFn })
        try {
          await transport.finishAuth(params)
        } finally {
          delete provider.grant.pending
          await transport.close()
        }
        return this.withClient(provider, async client => (await client.listTools()).tools)
      }, undefined, () => { throw new McpError(400, 'Sign-in is expired or already used. Connect again.') })
      this.register(tools)
      return await this.status()
    } catch (error) {
      if (error instanceof McpError && (error.status === 400 || error.status === 409)) {
        console.warn(JSON.stringify({ event: 'academy_mcp_callback_rejected' }))
        throw error
      }
      if (error instanceof IssuerMismatchError) throw this.failure(new McpError(400, 'The sign-in response has an invalid issuer. Connect again.'))
      throw this.failure(error)
    }
  }

  async callTool(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    try {
      return await this.withGrant(provider => {
        if (!provider.grant.tokens) throw new McpError(401, 'Academy is not connected. Connect your Google account first.')
        return this.withClient(provider, async client => {
          await client.listTools()
          return client.callTool({ name, arguments: args }, { signal, timeout: 15000 })
        })
      })
    } catch (error) {
      throw this.failure(error)
    }
  }

  async disconnect(): Promise<McpStatus> {
    this.unregister()
    if (this.loopback) {
      void this.loopback.then(callback => callback.close(), () => undefined)
      this.loopback = undefined
    }
    let revoked = false
    try {
      revoked = await this.withGrant(async provider => {
        try {
          const tokens = provider.grant.tokens
          if (!tokens) return true
          const discovery = provider.grant.discovery ?? await discoverOAuthServerInfo(provider.grant.serverUrl, { fetchFn: this.fetchFn })
          const metadata = discovery.authorizationServerMetadata
          const endpoint = metadata && 'revocation_endpoint' in metadata ? metadata.revocation_endpoint : undefined
          if (typeof endpoint !== 'string' || discovery.authorizationServerUrl !== tokens.issuer ||
            new URL(endpoint).origin !== new URL(tokens.issuer).origin) {
            throw new McpError(502, 'Academy did not publish a matching revocation endpoint.')
          }
          const response = await this.fetchFn(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              token: tokens.refresh_token ?? tokens.access_token,
              token_type_hint: tokens.refresh_token ? 'refresh_token' : 'access_token',
              ...(provider.grant.client ? { client_id: provider.grant.client.client_id } : {}),
            }),
          })
          await response.body?.cancel()
          if (!response.ok) throw new McpError(502, 'Academy could not revoke the server grant.')
          return true
        } catch (error) {
          console.warn(JSON.stringify({ event: 'academy_mcp_revocation_failed', type: error instanceof Error ? error.name : 'unknown' }))
          return false
        } finally {
          provider.invalidateCredentials('all')
        }
      }, undefined, () => true)
    } catch (error) {
      if (!(error instanceof McpError) || error.status !== 409) {
        throw this.failure(new McpError(503, 'Harness could not clear its protected Academy credentials. Try disconnecting again.'))
      }
      await this.ctx.credentials.deleteRecord(key)
      console.warn(JSON.stringify({ event: 'academy_mcp_invalid_grant_removed' }))
    }
    this.unregister()
    this.current = { state: 'disconnected', toolCount: 0, error: null }
    if (!revoked) {
      throw new McpError(502, 'Disconnected locally, but server revocation failed. Revoke access at plugin.academy/oauth/connections.')
    }
    return { ...this.current }
  }

  dispose(): void {
    this.lifetime.abort(new Error('Plugin Academy plugin disposed.'))
    this.unregister()
  }
}
