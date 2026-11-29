import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { mock, test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { transform } from 'esbuild'
import { McpConnectionController } from '../src/client/mcp.ts'
import { en, zh } from '../src/client/locales.ts'

function browser(t, respond, { baseURI = 'https://harness.example/', pageURI = baseURI, transport } = {}) {
  const previous = globalThis.document
  const previousTransport = globalThis.__DSH_TRANSPORT__
  globalThis.document = { baseURI, location: new URL(pageURI) }
  globalThis.__DSH_TRANSPORT__ = transport
  t.after(() => { globalThis.document = previous })
  t.after(() => { globalThis.__DSH_TRANSPORT__ = previousTransport })
  const fetch = mock.method(globalThis, 'fetch', respond)
  t.after(() => fetch.mock.restore())
  const controller = new McpConnectionController()
  t.after(() => controller.dispose())
  return controller
}

test('callback bootstrap scrubs codes and issuer parameters and only sends them to the authenticated host', async t => {
  let sent
  let clean
  const controller = browser(t, async (url, init) => {
    assert.equal(url.origin, 'https://harness.example')
    assert.equal(init.credentials, 'same-origin')
    sent = JSON.parse(init.body)
    return Response.json({ state: 'connected', toolCount: 7, error: null, access_token: 'must-not-enter-store' })
  })
  await controller.completeFromLocation({
    href: 'https://harness.example/?dsh-plugin-academy-oauth=1&code=one-use&state=nonce&iss=https%3A%2F%2Fplugin.academy',
  }, { state: null, replaceState(_state, _title, url) { clean = url } })
  assert.equal(clean, 'https://harness.example/')
  assert.equal(new URLSearchParams(sent.params).get('code'), 'one-use')
  assert.equal(controller.state.getSnapshot().status.state, 'connected')
  assert.doesNotMatch(JSON.stringify(controller.state.getSnapshot()), /must-not-enter-store|access_token/)
})

test('status refresh clears consumed authorization links and malformed status is a visible error', async t => {
  let status = 0
  const controller = browser(t, async () => {
    if (!status) return Response.json({
      status: { state: 'authorization_required', toolCount: 0, error: null },
      authorizationUrl: 'https://plugin.academy/authorize?state=old',
    })
    return Response.json(status === 1 ? { state: 'authorization_required', toolCount: 0, error: null }
      : { state: 'connected', toolCount: -1, error: null })
  })
  await controller.send('connect')
  assert.ok(controller.state.getSnapshot().authorizationUrl)
  status = 1
  await controller.send('status')
  assert.equal(controller.state.getSnapshot().authorizationUrl, null)
  status = 2
  await controller.send('status')
  assert.match(controller.state.getSnapshot().error, /invalid Academy MCP status/)
  assert.equal(controller.state.getSnapshot().pending, null)
})

test('unsafe authorization URLs are rejected instead of exposed as clickable links', async t => {
  const controller = browser(t, async () => Response.json({
    status: { state: 'authorization_required', toolCount: 0, error: null },
    authorizationUrl: 'http://attacker.test/authorize',
  }))
  await controller.send('connect')
  assert.equal(controller.state.getSnapshot().authorizationUrl, null)
  assert.match(controller.state.getSnapshot().error, /HTTPS/)
})

test('Desktop status and connection use the owned fetch carrier, not file-page fetch', async t => {
  const calls = []
  const controller = browser(t, () => { throw new Error('Desktop must not fetch a file API URL') }, {
    baseURI: 'https://harness.example/app/',
    pageURI: 'file:///Applications/Harness.app/Contents/Resources/index.html',
    transport: { fetch: async (path, init) => {
      calls.push({ path, method: init.method, body: init.body })
      return path.endsWith('/status') ? Response.json({ state: 'disconnected', toolCount: 0, error: null })
        : Response.json({
          status: { state: 'authorization_required', toolCount: 0, error: null },
          authorizationUrl: 'http://127.0.0.1:45678/start?ticket=one-use',
        })
    } },
  })
  await controller.send('status')
  assert.equal(controller.state.getSnapshot().status?.state, 'disconnected')
  await controller.send('connect')
  assert.equal(controller.state.getSnapshot().status?.state, 'authorization_required')
  assert.equal(controller.state.getSnapshot().authorizationUrl, 'http://127.0.0.1:45678/start?ticket=one-use')
  assert.deepEqual(calls, [
    { path: 'api/dsh-plugin-academy/mcp/status', method: 'GET', body: undefined },
    { path: 'api/dsh-plugin-academy/mcp/connect', method: 'POST', body: '{"desktop":true}' },
  ])
})

test('the native Desktop custom-protocol proxy still works without a fetch hook', async t => {
  const controller = browser(t, async (url, init) => {
    assert.equal(url.href, 'dsh-app://app/api/dsh-plugin-academy/mcp/connect')
    assert.deepEqual(JSON.parse(init.body), { desktop: true })
    return Response.json({
      status: { state: 'authorization_required', toolCount: 0, error: null },
      authorizationUrl: 'http://127.0.0.1:45678/start?ticket=one-use',
    })
  }, { baseURI: 'dsh-app://app/' })
  await controller.send('connect')
  assert.equal(controller.state.getSnapshot().status?.state, 'authorization_required')
})

test('Web MCP requests retain the application mount instead of escaping to the server root', async t => {
  const controller = browser(t, async url => {
    assert.equal(url.href, 'https://harness.example/app/api/dsh-plugin-academy/mcp/status')
    return Response.json({ state: 'disconnected', toolCount: 0, error: null })
  }, { baseURI: 'https://harness.example/app/' })
  await controller.send('status')
  assert.equal(controller.state.getSnapshot().status?.state, 'disconnected')
})

test('empty and malformed HTTP responses expose the failure without a JSON parser error', async t => {
  for (const [status, body, expected] of [
    [500, null, /HTTP 500/],
    [200, null, /empty.*response/i],
    [200, '<html>not JSON</html>', /invalid JSON/],
    [503, '{', /HTTP 503/],
  ]) await t.test(`${status}: ${body ?? 'empty'}`, async t => {
    const controller = browser(t, async () => new Response(body, {
      status, headers: body === '{' ? { 'Content-Type': 'application/json' } : {},
    }))
    await controller.send('status')
    assert.equal(controller.state.getSnapshot().pending, null)
    assert.match(controller.state.getSnapshot().error, expected)
    assert.doesNotMatch(controller.state.getSnapshot().error, /Unexpected end/)
  })
})

async function loadMcpPanel(writeClipboard = async () => true) {
  const source = await readFile(new URL('../src/client/McpConnectionPanel.tsx', import.meta.url), 'utf8')
  const { code } = await transform(source, { loader: 'tsx', format: 'cjs', jsx: 'automatic' })
  const module = { exports: {} }
  const jsx = (type, props) => ({ type, props })
  const state = []
  let stateIndex = 0
  runInNewContext(code, {
    module, exports: module.exports,
    require(specifier) {
      if (specifier === 'react') return {
        useEffect() {}, useId: () => 'academy-mcp',
        useState(initial) {
          const index = stateIndex++
          if (index >= state.length) state[index] = initial
          return [state[index], value => { state[index] = value }]
        },
      }
      if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx }
      if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return { Button: 'button', writeClipboard }
      throw new Error(`Unexpected panel import: ${specifier}`)
    },
  })
  return props => { stateIndex = 0; return module.exports.McpConnectionPanel(props) }
}

function panelElements(node) {
  if (Array.isArray(node)) return Array.from(node).flatMap(panelElements)
  if (!node || typeof node !== 'object') return []
  return [node, ...panelElements(node.props.children)]
}

test('an initial connection failure stops the panel loading indicator and leaves retry enabled', async () => {
  const render = await loadMcpPanel()
  let view = { status: null, pending: null, authorizationUrl: null, error: null }
  const props = { useAcademyMcp: select => select(view), t: key => key, loadMcp() {} }
  assert.match(JSON.stringify(render(props)), /mcpLoading/)
  view = { ...view, error: 'Academy MCP request failed: HTTP 500.' }
  const rendered = JSON.stringify(render(props))
  assert.doesNotMatch(rendered, /mcpLoading/)
  assert.match(rendered, /HTTP 500/)
  assert.match(rendered, /"disabled":false,"children":"mcpRefresh"/)
})

test('the MCP panel shows one account action while preserving sign-in continuation and recovery', async () => {
  const render = await loadMcpPanel()
  const connectMcp = () => {}
  const disconnectMcp = () => {}
  for (const [state, authorizationUrl, expected] of [
    ['disconnected', null, 'mcpConnect'],
    ['connecting', null, 'mcpDisconnect'],
    ['authorization_required', 'https://plugin.academy/authorize?state=pending', 'mcpDisconnect'],
    ['authorization_required', null, 'mcpConnect'],
    ['error', null, 'mcpDisconnect'],
    ['connected', null, 'mcpDisconnect'],
  ]) {
    const view = {
      status: { state, toolCount: state === 'connected' ? 7 : 0, error: null },
      pending: null, authorizationUrl, error: null,
    }
    const tree = render({ useAcademyMcp: select => select(view), t: key => key, loadMcp() {}, connectMcp, disconnectMcp })
    const actions = panelElements(tree).filter(node => node.type === 'button').map(node => node.props)
      .filter(button => button.children === 'mcpConnect' || button.children === 'mcpDisconnect')
    assert.deepEqual(Array.from(actions, button => button.children), [expected], `${state} must expose only one account action`)
    assert.equal(actions[0].onClick, expected === 'mcpConnect' ? connectMcp : disconnectMcp)
    assert.equal(actions[0].disabled, state === 'connecting')
    if (authorizationUrl) assert.match(JSON.stringify(tree), /"children":"mcpContinue"/)
  }
})

test('the learning overview explains MCP capabilities without claiming an anonymous connection is ready', async () => {
  for (const locale of [en, zh]) {
    const render = await loadMcpPanel()
    const props = { t: key => locale[key], loadMcp() {} }
    let view = {
      status: { state: 'disconnected', toolCount: 0, error: null },
      pending: null, authorizationUrl: null, error: null,
    }
    const panelProps = { ...props, useAcademyMcp: select => select(view) }
    const tree = render(panelProps)
    const cards = panelElements(tree).filter(node => node.props.className === 'dsh-plugin-academy-learning-card')
    assert.equal(cards.length, 3)
    const prompts = panelElements(tree).filter(node => node.props.className === 'dsh-plugin-academy-prompt')
    assert.deepEqual(prompts.map(node => node.props.children), [locale.mcpPathsPrompt, locale.mcpProgressPrompt, locale.mcpUpdatesPrompt])
    const text = JSON.stringify(tree)
    assert.ok(text.includes(locale.mcpPromptsHint))
    assert.ok(!text.includes(locale.mcpPromptsReady))
    for (const tool of ['academy_list_paths', 'academy_get_lesson', 'academy_get_progress', 'academy_update_progress',
      'academy_list_releases', 'academy_compare_versions']) assert.ok(text.includes(tool))
    view = { ...view, status: { state: 'connected', toolCount: 7, error: null } }
    const ready = JSON.stringify(render(panelProps))
    assert.ok(ready.includes(locale.mcpPromptsReady))
    assert.ok(ready.includes(locale.mcpDescriptionConnected))
  }
})

test('copying a learning prompt confirms success and visibly reports clipboard failure', async () => {
  const copied = []
  let fails = false
  const render = await loadMcpPanel(async value => {
    if (fails) return false
    copied.push(value)
    return true
  })
  const props = {
    t: key => en[key], loadMcp() {},
    useAcademyMcp: select => select({
      status: { state: 'connected', toolCount: 7, error: null },
      pending: null, authorizationUrl: null, error: null,
    }),
  }
  const copyButtons = () => panelElements(render(props)).filter(node => node.type === 'button' && node.props.children === en.mcpCopyPrompt)
  await copyButtons()[0].props.onClick()
  assert.deepEqual(copied, [en.mcpPathsPrompt])
  assert.ok(JSON.stringify(render(props)).includes(en.mcpPromptCopied))
  fails = true
  await copyButtons()[0].props.onClick()
  const failure = JSON.stringify(render(props))
  assert.ok(failure.includes(en.mcpCopyFailed))
  assert.ok(!failure.includes(en.mcpPromptCopied))
  assert.equal(copied.length, 1)
})
