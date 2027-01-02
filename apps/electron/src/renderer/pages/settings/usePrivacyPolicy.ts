import { useEffect, useRef, useState } from 'react'
import type { PrivateMode, WorkspacePrivacyPolicy } from '../../../shared/privacy-policy'
import { nativeSetupAttachment } from '@/components/settings/native-setup-target'
import { parsePrivacyPolicy } from './privacy-policy-client'

type View = { policy?: WorkspacePrivacyPolicy; loading: boolean; busy: boolean; error: boolean }
const initial: View = { loading: true, busy: false, error: false }

/** Each request is bound to one physical attachment. A retired reply is never published. */
export function usePrivacyPolicy(workspaceId: string | null | undefined, unlocked = false) {
  const [view, setView] = useState<View>(initial)
  const current = useRef<{ workspaceId: string; attachment: string; serial: number; busy: boolean } | null>(null)
  const serial = useRef(0)
  const policySerial = useRef<number | null>(null)
  const currentUnlock = useRef(unlocked)
  currentUnlock.current = unlocked
  useEffect(() => {
    let stopped = false
    let sawEvent = false
    const api = window.electronAPI
    if (!api?.onTransportConnectionStateChanged || !api?.getTransportConnectionState || !api?.getWorkspacePrivacyPolicy) {
      current.current = null
      policySerial.current = null
      setView({ loading: false, busy: false, error: true })
      return
    }
    const update = (state: Awaited<ReturnType<typeof api.getTransportConnectionState>> | null) => {
      const attachment = nativeSetupAttachment(workspaceId, state)
      if (attachment && current.current?.attachment === attachment && current.current.workspaceId === workspaceId) return
      const id = ++serial.current
      policySerial.current = null
      current.current = attachment && workspaceId ? { workspaceId, attachment, serial: id, busy: false } : null
      setView({ ...initial, loading: !!attachment, error: !attachment })
      if (!attachment || !workspaceId) return
      void api.getWorkspacePrivacyPolicy(attachment, workspaceId).then(raw => {
        if (stopped || current.current?.serial !== id) return
        const policy = parsePrivacyPolicy(raw)
        policySerial.current = policy ? id : null
        setView({ policy, loading: false, busy: false, error: !policy })
      }, () => { if (!stopped && current.current?.serial === id) setView({ loading: false, busy: false, error: true }) })
    }
    const unsubscribe = api.onTransportConnectionStateChanged(state => { sawEvent = true; update(state) })
    void api.getTransportConnectionState().then(state => { if (!stopped && !sawEvent) update(state) }, () => { if (!stopped && !sawEvent) update(null) })
    return () => { stopped = true; current.current = null; policySerial.current = null; serial.current++; unsubscribe() }
  }, [workspaceId, unlocked])

  const run = async (action: (target: NonNullable<typeof current.current>) => Promise<unknown>) => {
    const target = current.current
    if (!target || target.workspaceId !== workspaceId || target.serial !== policySerial.current || target.busy) return
    target.busy = true
    setView(old => ({ ...old, busy: true, error: false }))
    try {
      await action(target)
      if (current.current !== target) return
      const policy = parsePrivacyPolicy(await window.electronAPI.getWorkspacePrivacyPolicy(target.attachment, target.workspaceId))
      if (current.current !== target) return
      policySerial.current = policy ? target.serial : null
      setView({ policy, loading: false, busy: false, error: !policy })
    } catch {
      if (current.current === target) {
        policySerial.current = null
        setView({ loading: true, busy: true, error: true })
        try {
          const policy = parsePrivacyPolicy(await window.electronAPI.getWorkspacePrivacyPolicy(target.attachment, target.workspaceId))
          if (current.current === target) {
            policySerial.current = policy ? target.serial : null
            setView({ policy, loading: false, busy: false, error: true })
          }
        } catch { if (current.current === target) setView({ loading: false, busy: false, error: true }) }
      }
    } finally { target.busy = false }
  }
  const target = current.current
  return {
    ...(target === null ? { ...initial, loading: false, error: true } : target.workspaceId === workspaceId && (view.policy === undefined || target.serial === policySerial.current) ? view : initial),
    attachment: target && target.workspaceId === workspaceId && target.serial === policySerial.current ? target.attachment : undefined,
    setDefault: (mode: PrivateMode) => run(target => window.electronAPI.setDefaultPrivateMode(target.attachment, target.workspaceId, mode)),
    acknowledge: (connectionSlug: string) => {
      const policy = view.policy
      const provider = policy?.providers.find(p => p.connectionSlug === connectionSlug)
      if (!unlocked || !policy?.admissionAvailable || !provider || provider.availability !== 'limited' || provider.acknowledged || !provider.acknowledgementToken) return
      return run(target => window.electronAPI.acknowledgePrivateProvider(target.attachment, target.workspaceId, connectionSlug, policy.policyVersion, provider.acknowledgementToken!))
    },
    acknowledgeDirect: (connectionSlug: string, model: string) => {
      const policy = view.policy
      const provider = policy?.windowsDirect?.find(p => p.connectionSlug === connectionSlug && p.model === model && p.provider === 'muse')
      if (!unlocked || !policy?.policyVersion || !provider || provider.availability !== 'limited' || provider.acknowledged !== false || !provider.acknowledgementToken) return
      return run(async target => {
        const state = await window.electronAPI.getTransportConnectionState()
        if (!currentUnlock.current || current.current !== target || state.mode !== 'local' || nativeSetupAttachment(target.workspaceId, state) !== target.attachment) throw new Error('Desktop consent unavailable')
        return window.electronAPI.acknowledgePrivateProvider(target.attachment, target.workspaceId, connectionSlug, policy.policyVersion, provider.acknowledgementToken!)
      })
    },
  }
}
