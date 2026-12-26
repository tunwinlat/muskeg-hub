import { useTranslation } from 'react-i18next'
import { ArrowUp, Square } from 'lucide-react'
import { Button } from '@/components/ui/button'

/**
 * Round send control, the same 28px as the toolbar chips beside it (36px ≤ 768px via the
 * `send-btn` hook, like the chips' `input-toolbar-btn`). Neutral while empty (the primary's
 * disabled fill), solid accent when ready. Stop remains available alongside Send while processing.
 * Press scales to .94 (spec §6.3).
 */
const SEND_BASE = 'send-btn shrink-0 rounded-full enabled:active:[transform:scale(calc(1_-_0.06*var(--motion-scale)))]'

interface SendButtonProps {
  /** Processing: also renders Stop */
  isProcessing: boolean
  /** Send is not possible (no content, disabled input or tutorial gate) */
  disabled: boolean
  onStop: () => void
  onSendBusy: () => void
  supportsQueue?: boolean
  canSendNow?: boolean
  onSendNow?: () => void
}

export function SendButton({ isProcessing, disabled, onStop, onSendBusy, supportsQueue, canSendNow, onSendNow }: SendButtonProps) {
  const { t } = useTranslation()

  return (
    <>
      {isProcessing && (
      <Button
        type="button"
        variant="primary"
        size="icon"
        aria-label={t('chat.stopResponse')}
        data-state="stop"
        className={SEND_BASE}
        onClick={onStop}
      >
        <Square className="size-2.5 fill-current" />
      </Button>
      )}
    {isProcessing && canSendNow && (
      <Button type="button" variant="primary" disabled={disabled} onClick={onSendNow}
        title={t('chat.sendNowHint')} className="shrink-0 rounded-full px-3">
        {t('chat.sendNow')}
      </Button>
    )}
    {isProcessing ? (
      <Button type="button" variant="primary" disabled={disabled} onClick={onSendBusy}
        title={supportsQueue ? t('chat.queueNextTurnHint') : undefined} className="shrink-0 rounded-full px-3">
        {supportsQueue ? t('chat.queueNextTurn') : t('shortcuts.sendMessage')}
      </Button>
    ) : (
    <Button
      type="submit"
      variant="primary"
      size="icon"
      aria-label={t('shortcuts.sendMessage')}
      data-state={disabled ? 'idle' : 'ready'}
      className={SEND_BASE}
      disabled={disabled}
      data-tutorial="send-button"
    >
      <ArrowUp className="size-4" />
    </Button>
    )}
    </>
  )
}
