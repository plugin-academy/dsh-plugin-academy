import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { errorMessage, normalizeCatalogUrl } from '../catalog.ts'
import { MCP_API, MCP_CALLBACK_FLAG, type McpStatus } from '../mcp-types.ts'
import { fetchHost } from './api.ts'

interface McpView {
  status: McpStatus | null
  pending: 'status' | 'connect' | 'disconnect' | 'callback' | null
  authorizationUrl: string | null
  error: string | null
}
export interface McpFace {
  hooks: { academyMcp: SnapshotStore<McpView> }
  loadMcp: () => void
  connectMcp: () => void
  disconnectMcp: () => void
}

function parseStatus(value: unknown): McpStatus {
  if (!value || typeof value !== 'object' || !('state' in value) || !('toolCount' in value) ||
    typeof value.toolCount !== 'number' || !Number.isSafeInteger(value.toolCount) || value.toolCount < 0 ||
    !('error' in value) || (value.error !== null && typeof value.error !== 'string')) {
    throw new Error('Harness returned an invalid Academy MCP status.')
  }
  const state = value.state
  if (state !== 'unavailable' && state !== 'disconnected' && state !== 'connecting' &&
    state !== 'authorization_required' && state !== 'connected' && state !== 'error') {
    throw new Error('Harness returned an invalid Academy MCP connection state.')
  }
  return { state, toolCount: value.toolCount, error: value.error }
}

export class McpConnectionController {
  readonly state = createSnapshotStore<McpView>({ status: null, pending: null, authorizationUrl: null, error: null })
  private request: AbortController | undefined
  private disposed = false

  readonly face: McpFace = {
    hooks: { academyMcp: this.state },
    loadMcp: () => { void this.send('status') },
    connectMcp: () => { void this.send('connect') },
    disconnectMcp: () => { void this.send('disconnect') },
  }

  private publish(patch: Partial<McpView>) {
    if (!this.disposed) this.state.set({ ...this.state.getSnapshot(), ...patch })
  }

  async send(action: NonNullable<McpView['pending']>, params?: string): Promise<void> {
    if (this.disposed || this.state.getSnapshot().pending) return
    const request = new AbortController()
    this.request = request
    this.publish({ pending: action, error: null, ...(action !== 'status' ? { authorizationUrl: null } : {}) })
    try {
      const protocol = document.location?.protocol ?? new URL(document.baseURI).protocol
      const desktop = protocol !== 'http:' && protocol !== 'https:'
      const response = await fetchHost(`${MCP_API.slice(1)}/${action}`, {
        method: action === 'status' ? 'GET' : 'POST',
        ...(action === 'status' ? {} : {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...params === undefined ? {} : { params },
            ...action === 'connect' && desktop ? { desktop: true } : {},
          }),
        }),
        credentials: 'same-origin', cache: 'no-store',
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(30000)]),
      })
      const failure = `Academy MCP request failed: HTTP ${response.status}.`
      if (!response.ok && !response.headers.get('Content-Type')?.includes('application/json')) {
        await response.body?.cancel()
        throw new Error(failure)
      }
      const body = await response.text()
      if (!body.trim()) throw new Error(response.ok ? 'Harness returned an empty Academy MCP response.' : failure)
      let value: unknown
      try {
        value = JSON.parse(body)
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        throw new Error(response.ok ? 'Harness returned an invalid JSON Academy MCP response.' : failure, { cause: error })
      }
      if (!response.ok) {
        throw new Error(value && typeof value === 'object' && 'error' in value && typeof value.error === 'string'
          ? value.error : failure)
      }
      let status: McpStatus
      let authorizationUrl: string | null = null
      if (action === 'connect') {
        if (!value || typeof value !== 'object' || !('status' in value) || !('authorizationUrl' in value) ||
          (value.authorizationUrl !== null && typeof value.authorizationUrl !== 'string')) {
          throw new Error('Harness returned an invalid Academy authorization link.')
        }
        status = parseStatus(value.status)
        authorizationUrl = value.authorizationUrl === null ? null : normalizeCatalogUrl(value.authorizationUrl)
      } else status = parseStatus(value)
      if (!request.signal.aborted) this.publish({
        status, error: status.error,
        authorizationUrl,
      })
    } catch (error) {
      if (!request.signal.aborted) this.publish({ error: errorMessage(error) })
    } finally {
      this.publish({ pending: null })
    }
  }

  async completeFromLocation(location = window.location, history = window.history): Promise<void> {
    const url = new URL(location.href)
    if (url.searchParams.get(MCP_CALLBACK_FLAG) !== '1') return
    const params = new URLSearchParams()
    for (const key of ['code', 'state', 'iss', 'error', 'error_description', 'error_uri']) {
      for (const value of url.searchParams.getAll(key)) params.append(key, value)
      url.searchParams.delete(key)
    }
    url.searchParams.delete(MCP_CALLBACK_FLAG)
    history.replaceState(history.state, '', url.href)
    await this.send('callback', params.toString())
  }

  dispose(): void {
    this.disposed = true
    this.request?.abort()
  }
}
