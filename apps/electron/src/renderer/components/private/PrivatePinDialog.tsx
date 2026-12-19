import * as React from 'react'
import { useSetAtom } from 'jotai'
import { useTranslation } from 'react-i18next'
import { Lock } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useRegisterModal } from '@/context/ModalContext'
import { cn } from '@/lib/utils'
import { setPrivateUnlockAttemptAtom } from '@/atoms/private-sessions'
import { isLockout, lockoutRemainingMs, pinErrorMessage, type PinFailure } from '@/lib/private-pin-errors'

export type PrivatePinMode = 'unlock' | 'set' | 'change' | 'disable'

interface PrivatePinDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  workspaceId: string
  mode: PrivatePinMode
  /** Called after the server accepted the PIN(s); close the dialog here. */
  onSuccess: (result: { moved?: number; lockGrantId?: string }) => void
}

type Step = 'current' | 'new' | 'confirm'

const STEPS: Record<PrivatePinMode, Step[]> = {
  unlock: ['current'],
  disable: ['current'],
  set: ['new', 'confirm'],
  change: ['current', 'new', 'confirm'],
}

/** What the dialog shows under the dots: a translated message, or a server failure translated at render. */
type ShownError = { kind: 'text'; text: string } | { kind: 'failure'; failure: PinFailure; receivedAt: number }

/** Six-digit PIN entry for Private sessions (unlock, set, change, turn off). */
export function PrivatePinDialog({ open, onOpenChange, workspaceId, mode, onSuccess }: PrivatePinDialogProps) {
  const setUnlockAttempt = useSetAtom(setPrivateUnlockAttemptAtom)
  const { t } = useTranslation()
  const steps = STEPS[mode]
  const [stepIndex, setStepIndex] = React.useState(0)
  const [value, setValue] = React.useState('')
  const [entries, setEntries] = React.useState<Partial<Record<Step, string>>>({})
  const [error, setError] = React.useState<ShownError | null>(null)
  // Ticks once a second while a lockout counts down
  const [now, setNow] = React.useState(() => Date.now())
  const [busy, setBusy] = React.useState(false)
  const inputRef = React.useRef<HTMLInputElement>(null)
  const step = steps[stepIndex]!

  useRegisterModal(open, () => onOpenChange(false))

  React.useEffect(() => {
    if (!open) return
    setStepIndex(0)
    setValue('')
    setEntries({})
    setError(null)
    setBusy(false)
  }, [open, mode])

  React.useEffect(() => {
    if (!open) return
    const timer = setTimeout(() => inputRef.current?.focus(), 0)
    return () => clearTimeout(timer)
  }, [open, stepIndex])

  // After an attempt the input must still have focus, or a phone's keyboard closes after every wrong
  // PIN. The input is read-only while busy (not disabled, which would blur it); this covers a
  // blur from anything else that happened meanwhile.
  React.useEffect(() => {
    if (open && !busy) inputRef.current?.focus()
  }, [open, busy])

  const lockoutRemaining = error?.kind === 'failure' && isLockout(error.failure)
    ? lockoutRemainingMs(error.failure, error.receivedAt, now)
    : 0
  const lockedOut = lockoutRemaining > 0
  React.useEffect(() => {
    if (!lockedOut) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [lockedOut])
  // The lockout is over: the message goes away
  React.useEffect(() => {
    if (error?.kind === 'failure' && isLockout(error.failure) && !lockedOut && now >= error.receivedAt + (error.failure.retryAfterMs ?? 0)) {
      setError(null)
    }
  }, [error, lockedOut, now])

  const submit = React.useCallback(async (pin: string) => {
    if (pin.length !== 6 || busy) return
    // Still locked out: don't ask the server again, just clear the field
    if (lockedOut) { setValue(''); return }
    const next = { ...entries, [step]: pin }
    if (step === 'confirm' && next.new !== pin) {
      setError({ kind: 'text', text: t('private.pin.mismatch') })
      setEntries({ ...entries, new: undefined })
      setStepIndex(steps.indexOf('new'))
      setValue('')
      return
    }
    if (stepIndex < steps.length - 1) {
      setEntries(next)
      setStepIndex(stepIndex + 1)
      setValue('')
      setError(null)
      return
    }
    setBusy(true)
    setError(null)
    const unlockAttempt = mode === 'unlock' ? {} : null
    if (unlockAttempt) setUnlockAttempt(unlockAttempt, true)
    try {
      const api = window.electronAPI
      const result =
        mode === 'unlock' ? await api.unlockPrivateSessions(workspaceId, pin)
        : mode === 'disable' ? await api.disablePrivateSessions(workspaceId, pin)
        : mode === 'set' ? await api.enablePrivateSessions(workspaceId, next.new!)
        : await api.changePrivateSessionsPin(workspaceId, next.current!, next.new!)
      if (result.ok) {
        // The parent closes the dialog (so its cancel handling doesn't run on success)
        onSuccess({
          moved: (result as { moved?: number }).moved,
          lockGrantId: 'lockGrantId' in result && typeof result.lockGrantId === 'string' ? result.lockGrantId : undefined,
        })
        return
      }
      const receivedAt = Date.now()
      setNow(receivedAt)
      setError({ kind: 'failure', failure: result, receivedAt })
      // A wrong current PIN in the change flow starts over
      setStepIndex(0)
      setEntries({})
      setValue('')
    } catch (err) {
      setError({ kind: 'text', text: err instanceof Error ? err.message : String(err) })
      setValue('')
    } finally {
      if (unlockAttempt) setUnlockAttempt(unlockAttempt, false)
      setBusy(false)
      inputRef.current?.focus()
    }
  }, [busy, lockedOut, entries, step, stepIndex, steps, mode, workspaceId, onSuccess, setUnlockAttempt, t])

  const onChange = (raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, 6)
    setValue(digits)
    if (digits.length === 6) void submit(digits)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[360px]" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Lock className="size-4" />{t(`private.pin.title.${mode}`)}</DialogTitle>
          <DialogDescription>{t(`private.pin.desc.${mode}`)}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col items-center gap-3 py-2">
          <label htmlFor="private-pin" className="text-label text-secondary">{t(`private.pin.step.${step}`)}</label>
          {/* One numeric field, masked; the dots show progress. Submits on the 6th digit. */}
          <div className="relative" onClick={() => inputRef.current?.focus()}>
            <input
              id="private-pin"
              ref={inputRef}
              value={value}
              onChange={(e) => onChange(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void submit(value) }}
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="off"
              maxLength={6}
              readOnly={busy}
              aria-busy={busy}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'private-pin-error' : undefined}
              aria-label={t(`private.pin.step.${step}`)}
              className="absolute inset-0 h-full w-full cursor-text opacity-0"
            />
            <div className="flex gap-2.5" aria-hidden>
              {Array.from({ length: 6 }, (_, i) => (
                <span
                  key={i}
                  className={cn(
                    'flex size-10 items-center justify-center rounded-md border text-lg',
                    i < value.length ? 'border-accent bg-accent-tint' : 'border-border',
                    i === value.length && 'ring-2 ring-accent/40',
                  )}
                >
                  {i < value.length ? '•' : ''}
                </span>
              ))}
            </div>
          </div>
          {error && (
            <p id="private-pin-error" role="alert" className="text-center text-label text-destructive">
              {error.kind === 'text' ? error.text : pinErrorMessage(error.failure, t, lockedOut ? lockoutRemaining : undefined)}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
          <Button variant="primary" onClick={() => void submit(value)} disabled={value.length !== 6 || busy || lockedOut}>
            {stepIndex < steps.length - 1 ? t('private.pin.next') : mode === 'disable' ? t('private.pin.turnOff') : mode === 'unlock' ? t('private.pin.unlock') : t('private.pin.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
