import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { NativeProvider, NativeStatus } from '@craft-agent/shared/agent/native'
import type { LlmConnectionWithStatus } from '../../../shared/types'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useRegisterModal } from '@/context/ModalContext'
import { connectionSavePayload } from '@/lib/connection-save'
import { isStaleNativeSetup } from './native-setup-target'
import { canRefreshNativeStatus, mergeSetupReply, runtimeView, showRuntimeKind, type SetupAction } from './native-runtime-view'
import { googleAuthorizationChallenge, googleRemoteLoginAvailable } from './native-google-auth'
import { nativeSetupArguments } from './native-setup-arguments'

export const nativeAgentNames: Record<NativeProvider, string> = {
  antigravity: 'Google Antigravity',
  muse: 'Meta Muse Code',
}

const providerHelp: Record<NativeProvider, { install: string; terms: string }> = {
  antigravity: { install: 'https://antigravity.google/docs/ide/extensions/acp/', terms: 'https://antigravity.google/terms/' },
  muse: { install: 'https://dev.meta.ai/docs/muse-code', terms: 'https://dev.meta.ai/legal/terms-of-service' },
}

function verificationUrl(value?: string): string | undefined {
  if (!value) return
  try {
    const url = new URL(value)
    if (url.origin === 'https://auth.meta.com' && !url.username && !url.password) return url.href
  } catch { /* A malformed challenge cannot be opened. */ }
}

export function NativeAgentSetupDialog({ provider, attachment, direct = false, host, remote, secureTransport, connection, close, onSaved }: {
  provider: NativeProvider
  attachment: string
  direct?: boolean
  host: string
  remote: boolean
  secureTransport: boolean
  connection?: LlmConnectionWithStatus
  close: () => void
  onSaved: () => void
}) {
  const { t } = useTranslation()
  const [status, setStatus] = useState<NativeStatus>()
  const codeRef = useRef<HTMLInputElement>(null)
  const submitting = useRef(false)
  const [hasCode, setHasCode] = useState(false)
  const [codeError, setCodeError] = useState(false)
  const clearCode = () => { if (codeRef.current) codeRef.current.value = ''; setHasCode(false) }
  const [busy, setBusy] = useState(false)
  const [saveError, setSaveError] = useState(false)
  const [model, setModel] = useState(connection?.defaultModel ?? '')
  const closeRef = useRef(close)
  closeRef.current = close
  const requestId = useRef(0)
  const loginId = useRef<string>()
  const terminalSeen = useRef<string>()
  const request = useCallback(async (action: SetupAction | 'submitLoginCode', value?: string) => {
    const controlsLogin = action === 'poll' || action === 'cancel' || action === 'submitLoginCode'
    const currentLogin = loginId.current
    if (controlsLogin && !currentLogin) return
    const id = ++requestId.current
    if (action === 'install' || action === 'update') terminalSeen.current = undefined
    const polling = action === 'poll' || action === 'operationStatus'
    if (!polling) setBusy(true)
    try {
      const args = nativeSetupArguments(action, currentLogin, value, direct)
      let result = await window.electronAPI.setupNativeAgent(provider, action, attachment, ...args)
      if (action === 'submitLoginCode' && id === requestId.current) setCodeError(result.awaitingCode === true)
      if (id !== requestId.current) return
      if (action === 'login' || controlsLogin) {
        const expectedId = action === 'login' ? result.loginId : currentLogin
        if (result.state === 'pending' && (!expectedId || result.loginId !== expectedId)) result = { state: 'error' }
        loginId.current = result.state === 'pending' ? result.loginId : undefined
      }
      setStatus(previous => mergeSetupReply(previous, result, action === 'submitLoginCode' ? "poll" : action))
      setModel(current => result.models?.some(item => item.id === current)
        ? current
        : result.models?.[0]?.id ?? current)
    } catch (error) {
      if (id === requestId.current && isStaleNativeSetup(error)) { requestId.current++; closeRef.current(); return }
      if (id === requestId.current) setStatus(previous => ({ state: 'error', runtime: previous?.runtime }))
    } finally {
      if (action === 'submitLoginCode') submitting.current = false
      if (id === requestId.current) setBusy(false)
    }
  }, [provider, attachment, direct])

  useLayoutEffect(() => () => { requestId.current++; loginId.current = undefined }, [attachment, provider, direct])

  useEffect(() => {
    void request('status')
    return () => { requestId.current++ }
  }, [request])

  useEffect(() => {
    if (status?.state !== 'pending' || !status.loginId || busy || runtimeView(status.runtime).active) return
    const poll = setTimeout(() => { void request('poll') }, 1500)
    return () => clearTimeout(poll)
  }, [request, status, busy])

  const runtime = runtimeView(status?.runtime)
  useEffect(() => {
    if (direct || !runtime.active || busy) return
    const poll = setTimeout(() => { void request('operationStatus') }, 1500)
    return () => clearTimeout(poll)
  }, [request, runtime.active, busy, status, direct])

  useEffect(() => {
    const operation = status?.runtime?.operation
    if (!operation || runtime.active) { terminalSeen.current = undefined; return }
    const key = `${operation.action}:${operation.phase}`
    if (terminalSeen.current === key) return
    terminalSeen.current = key
    void request('status')
  }, [request, runtime.active, status?.runtime?.operation])

  const dismiss = () => {
    // The workspace route may have switched before React unmounts this dialog.
    clearCode()
    requestId.current++
    close()
  }
  useRegisterModal(true, dismiss)

  const save = async () => {
    if (busy || status?.state !== 'connected' || !status.models?.some(item => item.id === model)) return
    const id = ++requestId.current
    setBusy(true)
    setSaveError(false)
    try {
      const result = await window.electronAPI.saveNativeAgentConnection(connectionSavePayload({
        ...connection,
        slug: connection?.slug ?? provider,
        name: connection?.name ?? nativeAgentNames[provider],
        createdAt: connection?.createdAt ?? Date.now(),
        providerType: provider,
        authType: 'none' as const,
        models: status.models.map(item => item.id),
        defaultModel: model,
      }), attachment)
      if (id !== requestId.current) return
      if (!result.success) setSaveError(true)
      else { onSaved(); close() }
    } catch (error) {
      if (id === requestId.current && isStaleNativeSetup(error)) { requestId.current++; closeRef.current(); return }
      if (id === requestId.current) setSaveError(true)
    } finally {
      if (id === requestId.current) setBusy(false)
    }
  }

  const challenge = provider === 'muse' && status?.state === 'pending' && verificationUrl(status.url)
  const googleChallenge = googleAuthorizationChallenge(provider, remote, secureTransport, status)
  useLayoutEffect(() => { clearCode(); setCodeError(false); return () => { if (codeRef.current) codeRef.current.value = '' } }, [googleChallenge, attachment])
  const submitCode = () => {
    if (submitting.current || busy || !googleChallenge || !loginId.current || !codeRef.current) return
    const value = codeRef.current.value.trim()
    if (!value) return
    submitting.current = true
    clearCode()
    setCodeError(false)
    void request('submitLoginCode', value)
  }
  const needsLogin = status?.state === 'signed-out' || status?.state === 'expired'
  const terminalLogin = needsLogin && (remote && provider === 'antigravity' ? !googleRemoteLoginAvailable(provider, remote, secureTransport, status) : status?.terminalLogin)
  const canLogin = needsLogin && !terminalLogin && !runtime.active && status?.runtime?.blockedReason !== 'host-policy'
  return (
    <Dialog open onOpenChange={open => { if (!open) dismiss() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{nativeAgentNames[provider]}</DialogTitle>
          <DialogDescription>{t('nativeAgent.host', { host })}</DialogDescription>
        </DialogHeader>
        {direct && <p className="text-sm text-muted-foreground">{t('windowsDirectTrust.title')}: {t('windowsDirectTrust.description')}</p>}
        <p className="text-sm text-muted-foreground">{t('nativeAgent.accountScope')}</p>
        <p className="text-sm text-muted-foreground">{t('nativeAgent.modeRequirement')}</p>
        <div className="grid gap-1 text-sm" aria-live="polite">
          {showRuntimeKind(status) && <p>{t(`nativeAgent.runtime.${runtime.kind}`)}</p>}
          {status?.runtime?.installedVersion && <p>{t('nativeAgent.runtime.installedVersion', { version: status.runtime.installedVersion })}</p>}
          {status?.runtime?.availableVersion && <p>{t('nativeAgent.runtime.availableVersion', { version: status.runtime.availableVersion })}</p>}
          {runtime.phase && <p>{t(`nativeAgent.runtime.phase.${runtime.phase}`)}</p>}
          {status && runtime.blocked && (runtime.kind !== 'external' || status.runtime?.blockedReason === 'host-policy') && (
            <p>{t(status?.runtime?.blockedReason === 'host-policy'
              ? 'nativeAgent.runtime.hostPolicy' : 'nativeAgent.runtime.unavailable')}</p>
          )}
        </div>
        <p role="status" className="text-sm">{t(`nativeAgent.status.${status?.state ?? 'checking'}`)}</p>
        {!status?.runtime && (status?.state === 'missing' || status?.state === 'outdated') && (
          <Button asChild variant="secondary">
            <a href={providerHelp[provider].install} target="_blank" rel="noreferrer">{t('nativeAgent.install')}</a>
          </Button>
        )}
        {!direct && runtime.action && (
          <p className="text-sm">
            <a className="underline" href={providerHelp[provider].terms} target="_blank" rel="noreferrer">
              {t('nativeAgent.runtime.terms')}
            </a>
          </p>
        )}
        {terminalLogin && status?.state !== 'pending' && (
          <p className="text-sm">{t(remote && provider === 'antigravity'
            ? 'nativeAgent.runtime.remoteLoginUnavailable' : 'nativeAgent.terminalLogin')}</p>
        )}
        {challenge && (
          <div className="flex flex-wrap items-center gap-2">
            <Button asChild variant="secondary">
              <a href={challenge} target="_blank" rel="noreferrer">{t('nativeAgent.openVerification')}</a>
            </Button>
            {status.code && <code className="select-all text-sm">{status.code}</code>}
          </div>
        )}
        {googleChallenge && (
          <div className="grid gap-2">
            <Button asChild variant="secondary">
              <a href={googleChallenge} target="_blank" rel="noreferrer">{t('nativeAgent.openVerification')}</a>
            </Button>
            <label className="grid gap-1 text-sm">
              {t('nativeAgent.authorizationCode')}
              <input
                ref={codeRef}
                type="password"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={8192}
                className="rounded-md border bg-background p-2"
                onChange={event => setHasCode(!!event.currentTarget.value.trim())}
                onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submitCode() } }}
              />
            </label>
            {codeError && <p role="alert" className="text-sm text-destructive">{t('nativeAgent.authorizationCodeInvalid')}</p>}
            <Button disabled={busy || !hasCode} onClick={submitCode}>{t('nativeAgent.submitAuthorizationCode')}</Button>
          </div>
        )}
        {status?.state === 'connected' && (status.models?.length ? (
          <label className="grid gap-1 text-sm">
            {t('settings.ai.model')}
            <select value={model} onChange={event => setModel(event.target.value)} className="rounded-md border bg-background p-2">
              {status.models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
        ) : <p role="status" className="text-sm">{t('nativeAgent.noModels')}</p>)}
        {saveError && <p role="alert" className="text-sm text-destructive">{t('nativeAgent.saveFailed')}</p>}
        <DialogFooter>
          <Button variant="ghost" onClick={dismiss}>{t('common.close')}</Button>
          {!direct && (runtime.active ? (
            <Button variant="secondary" disabled={busy} onClick={() => { void request('cancelOperation') }}>{t('common.cancel')}</Button>
          ) : runtime.action && (
            <Button disabled={busy || status?.state === 'pending'} onClick={() => { void request(runtime.action!) }}>{t(`nativeAgent.runtime.${runtime.action}`)}</Button>
          ))}
          {status?.state === 'pending' && !runtime.active ? (
            <Button variant="secondary" disabled={busy} onClick={() => { clearCode(); setCodeError(false); void request('cancel') }}>{t('common.cancel')}</Button>
          ) : canRefreshNativeStatus(status) && (
            <Button variant="secondary" disabled={busy || runtime.active} onClick={() => { void request('status') }}>{t('nativeAgent.checkAgain')}</Button>
          )}
          {canLogin && (
            <Button disabled={busy} onClick={() => { void request('login') }}>
              {t(provider === 'antigravity' ? 'nativeAgent.signInGoogle' : 'nativeAgent.signIn')}
            </Button>
          )}
          {status?.state === 'connected' && (
            <Button disabled={busy || runtime.active || !status.models?.some(item => item.id === model)} onClick={() => { void save() }}>
              {t('common.save')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
