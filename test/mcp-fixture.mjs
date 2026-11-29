import assert from 'node:assert/strict'
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { AcademyMcpConnector } from '../src/mcp.ts'

export const issuer = 'https://academy.example'
export const resource = 'https://mcp.academy.example/mcp'
const scopes = 'academy:read progress:read progress:write offline_access'

export function connectorFixture(t) {
  let record
  let queue = Promise.resolve()
  const registrations = new Map()
  const codes = new Map()
  const requests = []
  let generation = 0
  let accepted = null
  let refresh = null
  let revocationFails = false
  let registerFails = false
  let refreshCount = 0
  let activeRefreshes = 0
  let maxRefreshes = 0
  const ctx = {
    credentials: {
      readRecord: async () => structuredClone(record),
      modifyRecord(_key, operation) {
        const run = async () => {
          const next = await operation(structuredClone(record))
          if (next !== undefined) {
            const saved = JSON.parse(JSON.stringify(next))
            assert.deepEqual(next, saved, 'Protected credential records must survive a JSON round trip unchanged')
            record = saved
          }
        }
        const result = queue.then(run, run)
        queue = result
        return result
      },
      deleteRecord: async () => { record = undefined },
    },
    tools: { register(definition) {
      if (registerFails && registrations.size === 1) throw new Error('fixture registration failure')
      registrations.set(definition.name, definition)
      return () => { registrations.delete(definition.name) }
    } },
  }
  function tokens() {
    generation++
    accepted = `access-${generation}`
    refresh = `refresh-${generation}`
    return { access_token: accepted, refresh_token: refresh, token_type: 'Bearer', expires_in: 900, scope: scopes }
  }
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'Mock Academy', version: '1' })
    for (const name of ['academy_list_paths', 'academy_get_progress']) server.registerTool(name, {
      inputSchema: z.object({}), outputSchema: z.object({ userId: z.string(), value: z.string() }),
    }, () => {
      const output = { userId: 'reader-a', value: name }
      return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output }
    })
    return server
  })
  const fetchFn = async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    requests.push({ url: request.url, method: request.method })
    if (url.href === `${new URL(resource).origin}/.well-known/oauth-protected-resource/mcp`) {
      return Response.json({ resource, authorization_servers: [issuer], scopes_supported: scopes.split(' ') })
    }
    if (url.href === `${issuer}/.well-known/oauth-authorization-server`) return Response.json({
      issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/oauth/token`,
      revocation_endpoint: `${issuer}/oauth/token`, registration_endpoint: `${issuer}/oauth/register`,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
      scopes_supported: scopes.split(' '), authorization_response_iss_parameter_supported: true,
    })
    if (url.href === `${issuer}/oauth/register`) {
      return Response.json({ ...await request.json(), client_id: 'client-1' }, { status: 201 })
    }
    if (url.href === `${issuer}/oauth/token`) {
      const form = new URLSearchParams(await request.text())
      if (form.has('token')) {
        if (revocationFails) return Response.json({ error: 'temporarily_unavailable' }, { status: 503 })
        accepted = null
        refresh = null
        return new Response(null, { status: 200 })
      }
      if (form.get('grant_type') === 'refresh_token') {
        activeRefreshes++
        maxRefreshes = Math.max(maxRefreshes, activeRefreshes)
        try {
          await new Promise(resolve => setTimeout(resolve, 10))
          assert.equal(form.get('refresh_token'), refresh, 'refreshes must read the latest locked credential')
          refreshCount++
          return Response.json(tokens())
        } finally { activeRefreshes-- }
      }
      const code = codes.get(form.get('code'))
      assert.ok(code, 'a one-use authorization code is required')
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(form.get('code_verifier')))
      assert.equal(Buffer.from(digest).toString('base64url'), code.get('code_challenge'))
      assert.equal(form.get('redirect_uri'), code.get('redirect_uri'))
      assert.equal(form.get('resource'), resource)
      codes.delete(form.get('code'))
      return Response.json(tokens())
    }
    if (url.href === resource) {
      if (!accepted || request.headers.get('Authorization') !== `Bearer ${accepted}`) return Response.json({ error: 'invalid_token' }, {
        status: 401, headers: { 'WWW-Authenticate': `Bearer resource_metadata="https://mcp.academy.example/.well-known/oauth-protected-resource/mcp"` },
      })
      return handler.fetch(request, { authInfo: {
        token: accepted, clientId: 'client-1', scopes: scopes.split(' '), resource: new URL(resource),
      } })
    }
    throw new Error(`Unexpected fixture endpoint: ${url.href}`)
  }
  const connectors = []
  function connector() {
    const value = new AcademyMcpConnector(ctx, () => resource, fetchFn)
    connectors.push(value)
    return value
  }
  t.after(() => { for (const value of connectors) value.dispose() })
  function authorize(authorizationUrl) {
    const request = new URL(authorizationUrl)
    const code = crypto.randomUUID()
    codes.set(code, request.searchParams)
    const callback = new URL(request.searchParams.get('redirect_uri'))
    callback.searchParams.set('code', code)
    callback.searchParams.set('state', request.searchParams.get('state'))
    callback.searchParams.set('iss', issuer)
    return callback
  }
  return {
    context: ctx, fetch: fetchFn,
    connector, authorize, requests, registrations, get record() { return structuredClone(record) },
    setRedirect(url) { record.payload.redirectUrl = url },
    expire() { accepted = 'expired' }, failRevocation() { revocationFails = true }, failRegistration() { registerFails = true },
    get refreshCount() { return refreshCount }, get maxRefreshes() { return maxRefreshes },
  }
}
