import { useEffect, useId, useState } from 'react'
import { Button, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { McpFace } from './mcp.ts'

type Props = PropsLocale<'dshPluginAcademy'> & InjectFace<McpFace>

const learningCards = [
  {
    id: 'paths', title: 'mcpPathsTitle', description: 'mcpPathsDescription', prompt: 'mcpPathsPrompt',
    tools: ['academy_list_paths', 'academy_get_lesson'],
  },
  {
    id: 'progress', title: 'mcpProgressTitle', description: 'mcpProgressDescription', prompt: 'mcpProgressPrompt',
    tools: ['academy_get_progress', 'academy_update_progress'],
  },
  {
    id: 'updates', title: 'mcpUpdatesTitle', description: 'mcpUpdatesDescription', prompt: 'mcpUpdatesPrompt',
    tools: ['academy_list_releases', 'academy_compare_versions'],
  },
] as const
const connectionLabels = {
  unavailable: 'mcpStatusUnavailable',
  disconnected: 'mcpStatusDisconnected',
  connecting: 'mcpStatusConnecting',
  authorization_required: 'mcpStatusAuthorization',
  connected: 'mcpStatusConnected',
  error: 'mcpStatusError',
} as const

export function McpConnectionPanel(props: Props) {
  const view = props.useAcademyMcp(value => value)
  const id = useId()
  const { t, loadMcp } = props
  const [copied, setCopied] = useState<(typeof learningCards)[number]['prompt'] | null>(null)
  const [copyError, setCopyError] = useState<string | null>(null)
  useEffect(() => {
    loadMcp()
    window.addEventListener('focus', loadMcp)
    return () => window.removeEventListener('focus', loadMcp)
  }, [loadMcp])
  const unavailable = view.status?.state === 'unavailable'
  const connected = view.status?.state === 'connected'
  const busy = view.pending !== null || view.status?.state === 'connecting'
  const canDisconnect = connected || view.status?.state === 'connecting' || view.status?.state === 'error' ||
    (view.status?.state === 'authorization_required' && view.authorizationUrl !== null)
  const statusLabel = view.status ? connectionLabels[view.status.state] : view.error ? 'mcpStatusError' : 'mcpLoading'
  const copyPrompt = async (prompt: (typeof learningCards)[number]['prompt']) => {
    setCopied(null)
    setCopyError(null)
    if (await writeClipboard(t(prompt))) setCopied(prompt)
    else setCopyError(t('mcpCopyFailed'))
  }
  return <section className="dsh-plugin-academy-learning" aria-labelledby={`${id}-mcp`}>
    <div className="dsh-plugin-academy-section-head">
      <div className="dsh-plugin-academy-main">
        <p className="dsh-plugin-academy-eyebrow">{t('mcpEyebrow')}</p>
        <h3 id={`${id}-mcp`}>{t('mcpTitle')}</h3>
        <p className="dsh-plugin-academy-muted">{t(connected ? 'mcpDescriptionConnected' : 'mcpDescription')}</p>
      </div>
      <span className="dsh-plugin-academy-connection-badge" data-state={view.status?.state ?? 'unknown'}>{t(statusLabel)}</span>
    </div>
    <div className="dsh-plugin-academy-connection-bar">
      <div className="dsh-plugin-academy-main" role="status" aria-live="polite">
        {busy || (view.status === null && view.error === null) ? <p>{t('mcpLoading')}</p> : null}
        {unavailable ? <p className="dsh-plugin-academy-notice">{t('mcpUnavailable')}</p> : null}
        {connected ? <p>{t('mcpConnected', { count: String(view.status?.toolCount ?? 0) })}</p> : null}
        {view.status?.state === 'authorization_required' ? <p>{t('mcpAuthorization')}</p> : null}
        {view.authorizationUrl ? <p><a className="dsh-plugin-academy-sign-in" href={view.authorizationUrl}
          target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t('mcpContinue')}</a></p> : null}
        {view.error ? <p className="dsh-plugin-academy-error">{view.error}</p> : null}
        {view.status?.state === 'disconnected' ? <p className="dsh-plugin-academy-muted">{t('mcpConnectHint')}</p> : null}
      </div>
      <div className="dsh-plugin-academy-actions">
        {!unavailable ? <Button variant={canDisconnect ? 'outline' : 'primary'} disabled={busy || view.status === null}
          onClick={canDisconnect ? props.disconnectMcp : props.connectMcp}>{t(canDisconnect ? 'mcpDisconnect' : 'mcpConnect')}</Button> : null}
        <Button variant="outline" disabled={busy} onClick={loadMcp}>{t('mcpRefresh')}</Button>
      </div>
    </div>
    <div className="dsh-plugin-academy-group">
      <h4>{t('mcpPromptsTitle')}</h4>
      <p className="dsh-plugin-academy-muted">{t(connected ? 'mcpPromptsReady' : 'mcpPromptsHint')}</p>
      <ul className="dsh-plugin-academy-learning-cards" role="list">
        {learningCards.map(card => <li key={card.id} className="dsh-plugin-academy-learning-card">
          <h5>{t(card.title)}</h5>
          <p className="dsh-plugin-academy-muted">{t(card.description)}</p>
          <p className="dsh-plugin-academy-prompt">{t(card.prompt)}</p>
          <Button variant="outline" size="sm" aria-label={t('mcpCopyPromptNamed', { name: t(card.title) })}
            onClick={() => copyPrompt(card.prompt)}>{t(copied === card.prompt ? 'mcpPromptCopied' : 'mcpCopyPrompt')}</Button>
        </li>)}
      </ul>
      <p className={copyError ? 'dsh-plugin-academy-error' : 'dsh-plugin-academy-muted'} role="status" aria-live="polite">
        {copyError ?? (copied ? t('mcpPromptCopied') : null)}
      </p>
    </div>
    <div className="dsh-plugin-academy-learning-footer">
      <details className="dsh-plugin-academy-details">
        <summary>{t('mcpToolDetails')}</summary>
        <ul className="dsh-plugin-academy-tool-list" role="list">
          {learningCards.map(card => <li key={card.id}>
            <strong>{t(card.title)}</strong>
            {card.tools.map(tool => <code key={tool} translate="no">{tool}</code>)}
          </li>)}
        </ul>
      </details>
      <p className="dsh-plugin-academy-muted">{t('mcpCredentials')} <a href="https://plugin.academy/oauth/connections"
        target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t('mcpManage')}</a></p>
    </div>
  </section>
}
