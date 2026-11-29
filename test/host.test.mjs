import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { after, before, mock, test } from 'node:test'
import { build } from 'esbuild'
import { apply, Config, name } from '../src/index.ts'
import { DEFAULT_CATALOG_URL, parseCatalog } from '../src/catalog.ts'
import { parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'
import { startCatalogServer } from './catalog-server.mjs'
import { connectorFixture, resource } from './mcp-fixture.mjs'
import { McpConnectionController } from '../src/client/mcp.ts'

let fixture
let bridge
let bridgeDirectory
before(async () => {
  fixture = await startCatalogServer()
  bridgeDirectory = await mkdtemp(join(tmpdir(), 'academy-harness-bridge-'))
  const output = join(bridgeDirectory, 'bridge.mjs')
  await build({
    entryPoints: [createRequire(import.meta.url).resolve('@deepseek-ai/dsh-client-connection/src/http-bridge.ts')],
    outfile: output, bundle: true, platform: 'node', format: 'esm',
  })
  ;({ bridge } = await import(pathToFileURL(output).href))
})
after(async () => {
  await fixture.close()
  await rm(bridgeDirectory, { recursive: true, force: true })
})

function host(url, options = {}) {
  const routes = new Map()
  const disposers = []
  let market
  const config = {
    catalogUrl: { get: () => url },
    mcpUrl: { get: () => undefined },
    fetchTimeoutMs: 15000, maxBytes: 1048576, ...options,
  }
  const ctx = {
    connection: { fetch: { register(value) {
      routes.set(value.path, value)
      return async () => { routes.delete(value.path) }
    } } },
    get(name) {
      assert.ok(name === 'pluginMarket' || name === 'webServer')
      if (name === 'webServer') return options.webServer
      return market
    },
    inject(names, callback) {
      if (names.includes('credentials') && options.mcpContext) {
        callback({ ...options.mcpContext, effect: ctx.effect })
      }
    },
    effect(callback) { disposers.push(callback()) },
  }
  apply(ctx, config)
  return {
    config,
    paths: () => [...routes.keys()].sort(),
    route: routes.get('/api/dsh-plugin-academy/catalog'),
    routeAt: path => routes.get(path),
    read: (signal) => routes.get('/api/dsh-plugin-academy/catalog').fetch(new Request('http://harness.example/api/dsh-plugin-academy/catalog', { signal })),
    readStatus: () => routes.get('/api/dsh-plugin-academy/status').fetch(new Request('http://harness.example/api/dsh-plugin-academy/status')),
    setAvailable: value => { market = value ? {} : undefined },
    dispose: async () => { for (const dispose of disposers.toReversed()) await dispose() },
    removed: () => routes.size === 0,
  }
}

async function startBridge(t, plugin) {
  const handler = {
    requestBodyMode: ({ url }) => plugin.routeAt(url.pathname).requestBody,
    fetch: request => plugin.routeAt(new URL(request.url).pathname).fetch(request),
  }
  const failures = []
  const server = createServer((request, response) => {
    bridge(request, response, handler, { principal: { kind: 'owner' } }).catch(error => {
      failures.push(error)
      response.writeHead(500)
      response.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  return { origin: `http://127.0.0.1:${server.address().port}`, failures }
}

test('declares defaults, limits and a volatile catalog endpoint', () => {
  assert.equal(name, 'dsh-plugin-academy')
  assert.equal(Config.dict.fetchTimeoutMs.meta.default, 15000)
  assert.equal(Config.dict.maxBytes.meta.default, 1048576)
  assert.equal(Config.dict.catalogUrl.meta.volatile, true)
})

test('registers only the consolidated plugin API namespace', async t => {
  const plugin = host('')
  t.after(() => plugin.dispose())
  assert.deepEqual(plugin.paths(), [
    '/api/dsh-plugin-academy/catalog',
    '/api/dsh-plugin-academy/mcp/callback',
    '/api/dsh-plugin-academy/mcp/connect',
    '/api/dsh-plugin-academy/mcp/disconnect',
    '/api/dsh-plugin-academy/mcp/status',
    '/api/dsh-plugin-academy/status',
  ])
})

test('fixture sources publish valid Harness indexes matching catalog highlights', async () => {
  for (const source of fixture.catalog().sources) {
    const response = await fetch(source.url)
    assert.equal(response.status, 200)
    const index = parseMarketIndex(await response.json(), source.url)
    assert.equal(index.title, source.title)
    assert.equal(index.plugins.length, source.pluginCount)
    assert.deepEqual(index.plugins.map(plugin => plugin.name), source.topPlugins.map(plugin => plugin.name))
  }
})

test('reports live registry availability without needing or fetching a catalog', async t => {
  const plugin = host('')
  t.after(() => plugin.dispose())
  const fetchMock = mock.method(globalThis, 'fetch', () => { throw new Error('must not fetch') })
  t.after(() => fetchMock.mock.restore())
  let response = await plugin.readStatus()
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { available: false })
  plugin.setAvailable(true)
  response = await plugin.readStatus()
  assert.deepEqual(await response.json(), { available: true })
  plugin.setAvailable(false)
  response = await plugin.readStatus()
  assert.deepEqual(await response.json(), { available: false })
  assert.equal(fetchMock.mock.calls.length, 0)
})

test('the real Harness bridge serves a bodyless MCP GET and checks POST Origin against Host', async t => {
  const plugin = host('', { webServer: { protocol: 'http:', host: '127.0.0.1' } })
  t.after(() => plugin.dispose())
  const { origin, failures } = await startBridge(t, plugin)
  const status = await fetch(`${origin}/api/dsh-plugin-academy/mcp/status`)
  assert.equal(status.status, 200)
  assert.deepEqual(await status.json(), { state: 'unavailable', toolCount: 0, error: null })
  const connect = source => fetch(`${origin}/api/dsh-plugin-academy/mcp/connect`, {
    method: 'POST', headers: { ...source === undefined ? {} : { Origin: source }, 'Content-Type': 'application/json' }, body: '{}',
  })
  assert.equal((await connect(origin)).status, 503, 'A same-Host request must reach the service-availability check')
  assert.equal((await connect(undefined)).status, 503, 'An admitted native request without Origin must reach the service')
  assert.equal((await connect('https://attacker.example')).status, 403)
  assert.equal((await connect('null')).status, 403, 'An opaque browser Origin is not an absent native Origin')
  assert.equal((await fetch(`${origin}/api/dsh-plugin-academy/mcp/connect`, {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}',
  })).status, 415, 'Native admission must not permit a simple cross-site form content type')
  assert.deepEqual(failures, [])
})

test('native bridge OAuth keeps Web cookie binding and Desktop loopback callbacks end to end', async t => {
  const f = connectorFixture(t)
  const nativeFetch = globalThis.fetch
  let origin
  const fetchMock = mock.method(globalThis, 'fetch', (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.protocol === 'dsh-app:') {
      const request = new Request(input, init)
      const headers = new Headers(request.headers)
      for (const name of ['host', 'origin', 'cookie', 'sec-fetch-site']) headers.delete(name)
      return nativeFetch(new URL(url.pathname + url.search, origin), {
        method: request.method, headers, body: request.body, signal: request.signal,
        duplex: 'half', redirect: 'manual',
      })
    }
    if (url.hostname.endsWith('academy.example')) return f.fetch(input, init)
    return nativeFetch(input, init)
  })
  t.after(() => fetchMock.mock.restore())
  const plugin = host('', {
    webServer: { protocol: 'http:', host: '127.0.0.1' },
    mcpContext: f.context, mcpUrl: { get: () => resource },
  })
  t.after(() => plugin.dispose())
  const transport = await startBridge(t, plugin)
  origin = transport.origin
  const post = (action, body, cookie) => nativeFetch(`${origin}/api/dsh-plugin-academy/mcp/${action}`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  })
  const web = await post('connect', {})
  assert.equal(web.status, 200)
  const webStart = await web.json()
  const callback = f.authorize(webStart.authorizationUrl)
  const params = callback.searchParams.toString()
  assert.equal((await post('callback', { params })).status, 400)
  const cookie = web.headers.get('Set-Cookie').split(';')[0]
  const completed = await post('callback', { params }, cookie)
  assert.equal(completed.status, 200)
  assert.equal((await completed.json()).state, 'connected')
  assert.equal((await post('disconnect', {})).status, 200)
  assert.equal((await post('connect', { desktop: 'true' })).status, 400)

  const previousDocument = globalThis.document
  const previousTransport = globalThis.__DSH_TRANSPORT__
  globalThis.document = { baseURI: 'dsh-app://app/', location: new URL('dsh-app://app/') }
  globalThis.__DSH_TRANSPORT__ = undefined
  t.after(() => { globalThis.document = previousDocument; globalThis.__DSH_TRANSPORT__ = previousTransport })
  const controller = new McpConnectionController()
  t.after(() => controller.dispose())
  await controller.send('status')
  assert.equal(controller.state.getSnapshot().status.state, 'disconnected')
  await controller.send('connect')
  assert.equal(controller.state.getSnapshot().error, null)
  assert.equal(controller.state.getSnapshot().status.state, 'authorization_required')
  const launchUrl = controller.state.getSnapshot().authorizationUrl
  assert.equal(new URL(launchUrl).hostname, '127.0.0.1')
  assert.notEqual(new URL(launchUrl).origin, origin, 'Desktop must not reuse the Host Web callback')
  const launch = await nativeFetch(launchUrl, { redirect: 'manual' })
  assert.equal(launch.status, 303)
  const desktopCallback = f.authorize(launch.headers.get('Location'))
  const desktopCookie = launch.headers.get('Set-Cookie').split(';')[0]
  assert.equal((await nativeFetch(desktopCallback, { headers: { Cookie: desktopCookie } })).status, 200)
  await controller.send('status')
  assert.equal(controller.state.getSnapshot().status.state, 'connected')
  assert.equal(controller.state.getSnapshot().status.toolCount, 2)
  assert.doesNotMatch(JSON.stringify(controller.state.getSnapshot()), /access-|refresh-|verifier/)
  await controller.send('disconnect')
  assert.equal(controller.state.getSnapshot().status.state, 'disconnected')
  assert.equal(f.registrations.size, 0)
  assert.deepEqual(transport.failures, [])
})

test('fetches and validates the actual remote HTTP catalog', async t => {
  const plugin = host(`${fixture.url}/catalog.json`)
  t.after(() => plugin.dispose())
  assert.equal(plugin.route.path, '/api/dsh-plugin-academy/catalog')
  assert.deepEqual(plugin.route.methods, ['GET'])
  const response = await plugin.read()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), parseCatalog(fixture.catalog()))
})

test('reports unconfigured and invalid endpoints without fetching anything', async t => {
  const plugin = host('')
  t.after(() => plugin.dispose())
  const fetchMock = mock.method(globalThis, 'fetch', () => { throw new Error('must not fetch') })
  t.after(() => fetchMock.mock.restore())
  const response = await plugin.read()
  assert.equal(response.status, 503)
  assert.equal((await response.json()).code, 'not-configured')
  plugin.config.catalogUrl = { get: () => 'http://publisher.example/catalog.json' }
  assert.equal((await (await plugin.read()).json()).code, 'invalid-catalog')
  assert.equal(fetchMock.mock.calls.length, 0)
})

test('resolves environment fallback only for an absent endpoint', async t => {
  const previous = process.env.DSH_PLUGIN_ACADEMY_CATALOG_URL
  process.env.DSH_PLUGIN_ACADEMY_CATALOG_URL = `${fixture.url}/empty.json`
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_PLUGIN_ACADEMY_CATALOG_URL
    else process.env.DSH_PLUGIN_ACADEMY_CATALOG_URL = previous
  })

  const plugin = host(undefined)
  t.after(() => plugin.dispose())
  assert.deepEqual(await (await plugin.read()).json(), { format: 1, sources: [] })
  plugin.config.catalogUrl = { get: () => '' }
  assert.equal((await plugin.read()).status, 503)
})

test('recommends Plugin Academy only when config and environment are absent', async t => {
  const previous = process.env.DSH_PLUGIN_ACADEMY_CATALOG_URL
  delete process.env.DSH_PLUGIN_ACADEMY_CATALOG_URL
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_PLUGIN_ACADEMY_CATALOG_URL
    else process.env.DSH_PLUGIN_ACADEMY_CATALOG_URL = previous
  })
  const fetchMock = mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, DEFAULT_CATALOG_URL)
    return Response.json({ format: 1, sources: [] })
  })
  t.after(() => fetchMock.mock.restore())
  const plugin = host(undefined)
  t.after(() => plugin.dispose())
  assert.equal((await plugin.read()).status, 200)
  assert.equal(fetchMock.mock.calls.length, 1)
  plugin.config.catalogUrl = { get: () => '' }
  assert.equal((await plugin.read()).status, 503)
  assert.equal(fetchMock.mock.calls.length, 1)
})

test('reads updated volatile configuration without re-registering the route', async t => {
  const plugin = host(`${fixture.url}/catalog.json`)
  t.after(() => plugin.dispose())
  assert.equal((await (await plugin.read()).json()).sources.length, 2)
  plugin.config.catalogUrl = { get: () => `${fixture.url}/empty.json` }
  assert.deepEqual(await (await plugin.read()).json(), { format: 1, sources: [] })
})

test('reports HTTP failures, redirects, malformed JSON, invalid metadata and invalid UTF-8', async t => {
  for (const [path, code, reason] of [
    ['/error.json', 'fetch-failed', /503/],
    ['/redirect.json', 'fetch-failed', /Redirects/],
    ['/malformed.json', 'invalid-catalog', /JSON/],
    ['/invalid.json', 'invalid-catalog', /sources\[0\]/],
    ['/utf8.json', 'invalid-catalog', /UTF-8/],
  ]) {
    await t.test(path, async t => {
      const plugin = host(`${fixture.url}${path}`)
      t.after(() => plugin.dispose())
      const response = await plugin.read()
      const payload = await response.json()
      assert.equal(response.status, 502)
      assert.equal(payload.code, code)
      assert.match(payload.error, reason)
    })
  }
})

test('accepts the exact byte limit and rejects one byte over, including chunked bodies', async t => {
  const length = Buffer.byteLength(JSON.stringify(fixture.catalog()))
  for (const path of ['/catalog.json', '/chunked.json']) {
    const plugin = host(`${fixture.url}${path}`, { maxBytes: length })
    t.after(() => plugin.dispose())
    assert.equal((await plugin.read()).status, 200)
    plugin.config.maxBytes = length - 1
    const response = await plugin.read()
    assert.equal(response.status, 502)
    assert.equal((await response.json()).code, 'too-large')
  }
})

test('times out while reading the body, not just the response headers', async t => {
  const plugin = host(`${fixture.url}/slow.json`, { fetchTimeoutMs: 100 })
  t.after(() => plugin.dispose())
  const start = performance.now()
  const response = await plugin.read()
  assert.equal(response.status, 504)
  assert.equal((await response.json()).code, 'timeout')
  assert.ok(performance.now() - start < 700)
})

test('cancels pending reads and removes its route on disposal', async () => {
  const plugin = host(`${fixture.url}/slow.json`)
  const pending = plugin.read()
  await plugin.dispose()
  assert.equal(plugin.removed(), true)
  const response = await pending
  assert.equal(response.status, 503)
  assert.equal((await response.json()).code, 'cancelled')
})
