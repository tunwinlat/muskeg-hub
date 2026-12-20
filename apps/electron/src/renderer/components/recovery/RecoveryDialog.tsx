import * as React from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { recoveryError } from './recovery-error'

/** Copy is supplied by the entry point so all visible text can be localized. */
export interface RecoveryCopy {
  title: string
  loading: string
  preview: (count: number, lastActivity: number | null) => string
  incompleteTail: string
  explanation: string
  recover: string
  retry: string
  cancel: string
  error: string
  unsupportedLineage: string
  success: string
  adoptionTitle: string
  adoptionDescription: string
  adopt: string
  decline: string
  adoptionError: string
}

interface Props {
  sourceId: string
  project?: { slug: string; canAdopt: boolean }
  copy: RecoveryCopy
  onClose: () => void
  onRecovered: (sessionId: string) => void
}

/** Mounted only while open; cancelling before confirmation performs no writes. */
export function RecoveryDialog({ sourceId, project, copy, onClose, onRecovered }: Props) {
  const [preview, setPreview] = React.useState<Awaited<ReturnType<typeof window.electronAPI.previewSdkRecovery>>>()
  const [error, setError] = React.useState<false | 'generic' | 'lineage'>(false)
  const [busy, setBusy] = React.useState(false)
  const [recoveredId, setRecoveredId] = React.useState<string>()
  const [attempt, setAttempt] = React.useState(0)
  const mountedRef = React.useRef(true)
  React.useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])
  const busyRef = React.useRef(false)
  const cancelRef = React.useRef<HTMLButtonElement>(null)

  React.useEffect(() => { if (recoveredId) cancelRef.current?.focus() }, [recoveredId])

  React.useEffect(() => {
    let active = true
    Promise.resolve().then(() => window.electronAPI.previewSdkRecovery(sourceId)).then(result => {
      if (active) setPreview(result)
    }).catch(error => { if (active) setError(recoveryError(error)) })
    return () => { active = false }
  }, [sourceId, attempt])

  const close = () => {
    if (busyRef.current) return
    if (recoveredId) { toast.success(copy.success); onRecovered(recoveredId) }
    else onClose()
  }
  const recover = async () => {
    if (busyRef.current || !preview) return
    busyRef.current = true
    setBusy(true)
    setError(false)
    try {
      const result = await window.electronAPI.recoverSdkSession(sourceId)
      if (!mountedRef.current) return
      if (project?.canAdopt && result.canAdopt) setRecoveredId(result.sessionId)
      else { toast.success(copy.success); onRecovered(result.sessionId) }
    } catch (error) {
      setError(recoveryError(error))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  const adopt = async () => {
    if (busyRef.current || !project || !recoveredId) return
    busyRef.current = true
    setBusy(true)
    setError(false)
    try {
      await window.electronAPI.adoptRecoveredProjectOrchestrator(project.slug, sourceId, recoveredId)
      if (mountedRef.current) { toast.success(copy.success); onRecovered(recoveredId) }
    } catch {
      setError('generic')
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open) close() }}>
      <DialogContent aria-describedby={undefined} showCloseButton={false} onOpenAutoFocus={event => { event.preventDefault(); cancelRef.current?.focus() }}>
        <DialogHeader><DialogTitle>{recoveredId ? copy.adoptionTitle : copy.title}</DialogTitle></DialogHeader>
        {recoveredId ? <p>{copy.adoptionDescription}</p> : (
          <div className="space-y-3 text-label text-secondary">
            <p aria-live="polite">{preview ? copy.preview(preview.messageCount, preview.lastActivity) : !error ? copy.loading : null}</p>
            {preview?.incompleteTail && <p>{copy.incompleteTail}</p>}
            <p>{copy.explanation}</p>
          </div>
        )}
        <p role="alert">{error ? recoveredId ? copy.adoptionError : error === 'lineage' ? copy.unsupportedLineage : copy.error : null}</p>
        <DialogFooter>
          <Button ref={cancelRef} variant="secondary" disabled={busy} onClick={close}>{recoveredId ? copy.decline : copy.cancel}</Button>
          <Button variant="primary" disabled={busy || (!recoveredId && !preview && !error)} onClick={() => {
            if (!recoveredId && !preview && error) { setError(false); setAttempt(value => value + 1); return }
            void (recoveredId ? adopt() : recover())
          }}>
            {recoveredId ? copy.adopt : !preview && error ? copy.retry : copy.recover}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
