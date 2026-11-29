import assert from 'node:assert/strict'
import { test } from 'node:test'
import { connectorFixture, issuer } from './mcp-fixture.mjs'

const harness = 'https://harness.example'

async function connect(f) {
  const connector = f.connector()
  const start = await connector.connect(harness)
  assert.equal(start.status.state, 'authorization_required')
  const callback = f.authorize(start.authorizationUrl)
  const status = await connector.finish(harness, callback.searchParams, start.state)
  assert.equal(status.state, 'connected')
  return connector
}

test('persists issuer-bound credentials, restores native tools, and rejects replay without changing the connection', async t => {
  const f = connectorFixture(t)
  const connector = await connect(f)
  assert.equal(f.registrations.size, 2)
  assert.ok([...f.registrations.keys()].every(name => name.startsWith('mcp__plugin_academy__academy_')))
  assert.equal(f.record.payload.tokens.issuer, issuer)
  assert.equal(f.record.payload.pending, undefined)
  assert.doesNotMatch(JSON.stringify(await connector.status()), /access-|refresh-|verifier/)
  await assert.rejects(connector.finish(harness, new URLSearchParams({ state: crypto.randomUUID(), code: 'replay', iss: issuer }), 'wrong'), /already used/)
  assert.equal((await connector.status()).state, 'connected')
  assert.equal(f.registrations.size, 2)
  connector.dispose()
  assert.equal(f.registrations.size, 0)
  const restored = f.connector()
  await restored.restore()
  assert.equal((await restored.status()).state, 'connected')
  assert.equal(f.registrations.size, 2)
  const result = await restored.callTool('academy_get_progress', {}, new AbortController().signal)
  assert.equal(result.structuredContent.userId, 'reader-a')
})

test('callback state and cookie are required and issuer validation precedes token exchange', async t => {
  const f = connectorFixture(t)
  const connector = f.connector()
  const start = await connector.connect(harness)
  const callback = f.authorize(start.authorizationUrl)
  await assert.rejects(connector.finish(harness, callback.searchParams, undefined), /unbound/)
  assert.equal(f.record.payload.pending.state, start.state)
  callback.searchParams.set('iss', 'https://attacker.test')
  callback.searchParams.set('error_description', '<script>not reflected</script>')
  await assert.rejects(connector.finish(harness, callback.searchParams, start.state), /invalid issuer/)
  assert.equal(f.record.payload.pending, undefined)
  assert.equal(f.requests.filter(request => request.url.endsWith('/oauth/token')).length, 0)
})

test('concurrent calls serialize refresh rotation under the protected credential transaction', async t => {
  const f = connectorFixture(t)
  const connector = await connect(f)
  f.expire()
  const results = await Promise.all([
    connector.callTool('academy_list_paths', {}, new AbortController().signal),
    connector.callTool('academy_get_progress', {}, new AbortController().signal),
  ])
  assert.equal(results.length, 2)
  assert.equal(f.refreshCount, 1)
  assert.equal(f.maxRefreshes, 1)
  assert.equal(f.record.payload.tokens.refresh_token, 'refresh-2')
})

test('disconnect is idempotent, unregisters tools, and explicitly reports remote revocation failure after local cleanup', async t => {
  const f = connectorFixture(t)
  const empty = f.connector()
  assert.equal((await empty.disconnect()).state, 'disconnected')
  const connector = await connect(f)
  f.failRevocation()
  await assert.rejects(connector.disconnect(), /Disconnected locally, but server revocation failed/)
  assert.equal(f.registrations.size, 0)
  assert.equal(f.record.payload.tokens, undefined)
  assert.equal(f.record.payload.client, undefined)
  assert.equal(f.record.payload.pending, undefined)
  assert.equal((await connector.status()).state, 'disconnected')
  assert.equal((await connector.disconnect()).state, 'disconnected')
})

test('partial native tool registration rolls back its owned generation', async t => {
  const f = connectorFixture(t)
  const connector = f.connector()
  const start = await connector.connect(harness)
  f.failRegistration()
  await assert.rejects(connector.finish(harness, f.authorize(start.authorizationUrl).searchParams, start.state))
  assert.equal(f.registrations.size, 0)
  assert.ok(f.record.payload.tokens, 'tokens remain committed before registration failure')
})

test('Desktop loopback admission binds the browser, consumes the launch ticket, and can reconnect on a new port', async t => {
  const f = connectorFixture(t)
  const connector = f.connector()
  const start = await connector.connect()
  const landing = await fetch(start.authorizationUrl, { redirect: 'manual' })
  assert.equal(landing.status, 303)
  assert.match(landing.headers.get('Set-Cookie'), /HttpOnly; SameSite=Lax/)
  const authorizationUrl = landing.headers.get('Location')
  const callback = f.authorize(authorizationUrl)
  const cookie = landing.headers.get('Set-Cookie').split(';')[0]
  assert.equal((await fetch(start.authorizationUrl, { redirect: 'manual' })).status, 400)
  assert.equal((await fetch(callback)).status, 400)
  const completed = await fetch(callback, { headers: { Cookie: cookie } })
  assert.equal(completed.status, 200)
  assert.match(await completed.text(), /Connected/)
  assert.equal((await connector.status()).state, 'connected')
  await connector.disconnect()
  f.setRedirect('http://127.0.0.1:1/dsh-plugin-academy/oauth/callback')
  const again = await connector.connect()
  assert.notEqual(new URL(again.authorizationUrl).port, '1')
  assert.equal((await fetch(again.authorizationUrl, { redirect: 'manual' })).status, 303)
})
