import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import type { CodexContinuationPreview } from '@craft-agent/shared/protocol'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { navigate, routes } from '@/lib/navigate'

export function CodexContinuationAction({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState<CodexContinuationPreview>()
  const [selected, setSelected] = useState<number[]>([])
  const [prompt, setPrompt] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [failed, setFailed] = useState(false)
  const generation = useRef(0)
  const dispatching = useRef(false)
  useEffect(() => () => { generation.current++ }, [])

  function changeOpen(next: boolean) {
    if (dispatching.current) return
    const request = ++generation.current
    setOpen(next)
    setPreview(undefined)
    setSelected([])
    setPrompt('')
    setFailed(false)
    if (!next) return
    void window.electronAPI.sessionCommand(sessionId, { type: 'previewCodexContinuation' }).then(
      result => { if (request === generation.current) setPreview(result) },
      () => { if (request === generation.current) setFailed(true) },
    )
  }

  async function confirm() {
    if (!preview || !selected.length || !prompt.trim() || dispatching.current) return
    dispatching.current = true
    setSubmitting(true)
    const request = generation.current
    try {
      const result = await window.electronAPI.sessionCommand(sessionId, {
        type: 'confirmCodexContinuation', offerId: preview.offerId, selected, prompt,
      })
      if (request !== generation.current) return
      if (!result.accepted) toast.error(t('chat.codexContinuation.messageFailed'))
      setOpen(false)
      navigate(routes.view.allSessions(result.sessionId))
    } catch {
      if (request === generation.current) setFailed(true)
    } finally {
      dispatching.current = false
      if (request === generation.current) setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button variant="secondary" size="sm">{t('chat.codexContinuation.title')}</Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('chat.codexContinuation.title')}</DialogTitle>
          <DialogDescription>{t('chat.codexContinuation.description')}</DialogDescription>
        </DialogHeader>
        {failed ? <p role="alert">{t('chat.codexContinuation.unavailable')}</p>
          : !preview ? <p role="status">{t('common.loading')}</p>
          : <>
              <div className="max-h-60 overflow-y-auto space-y-2">
                {preview.excerpts.map((excerpt, index) => (
                  <label key={index} className="flex items-start gap-2 rounded-md border border-subtle p-2 text-sm">
                    <input type="checkbox" checked={selected.includes(index)} disabled={submitting}
                      onChange={event => {
                        const checked = event.currentTarget.checked
                        setSelected(previous => checked ? [...previous, index] : previous.filter(item => item !== index))
                      }} />
                    <span className="min-w-0 whitespace-pre-wrap break-words">
                      <strong className="block text-xs">{t(excerpt.role === 'user' ? 'chat.codexContinuation.user' : 'chat.codexContinuation.assistant')}</strong>
                      {excerpt.text}
                    </span>
                  </label>
                ))}
              </div>
              <label className="grid gap-1 text-sm">
                {t('chat.codexContinuation.newMessage')}
                <textarea className="min-h-24 rounded-md border border-subtle bg-background p-2"
                  value={prompt} onChange={event => setPrompt(event.currentTarget.value)} disabled={submitting} maxLength={4000} />
              </label>
            </>}
        <DialogFooter>
          <Button variant="secondary" disabled={submitting} onClick={() => changeOpen(false)}>{t('common.cancel')}</Button>
          <Button disabled={failed || !preview || !selected.length || !prompt.trim() || submitting} onClick={() => void confirm()}>
            {t('chat.codexContinuation.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
