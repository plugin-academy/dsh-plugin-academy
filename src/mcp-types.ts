export const MCP_API = '/api/dsh-plugin-academy/mcp'
export const MCP_CALLBACK_FLAG = 'dsh-plugin-academy-oauth'
export const MCP_LANDING_PATH = '/dsh-plugin-academy/oauth/callback'
export const DEFAULT_MCP_URL = 'https://mcp.plugin.academy/mcp'

export interface McpStatus {
  state: 'unavailable' | 'disconnected' | 'connecting' | 'authorization_required' | 'connected' | 'error'
  toolCount: number
  error: string | null
}

export interface McpConnectResult {
  status: McpStatus
  authorizationUrl: string | null
}
