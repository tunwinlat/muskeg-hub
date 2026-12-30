/**
 * Token row of the Server settings page.
 *
 * The server token never reaches the renderer: this row shows a fixed mask (plus an optional short hint
 * supplied by the main process) and a Copy button that asks the main process to put the token on the
 * clipboard (`copyServerToken`). There is deliberately no reveal toggle.
 */
import { Copy } from 'lucide-react'
import type { ReactNode } from 'react'
import { IconButton } from '@/components/ui/button'
import { SettingsRow } from '@/components/settings'
import type { ElectronAPI } from '../../../shared/types'

export const TOKEN_MASK = '••••••••••••••••'

export type CopyServerTokenApi = Pick<ElectronAPI, 'copyServerToken'>

/** Ask main to copy the token. Resolves true only when main reports it was copied. Never throws. */
export async function copyServerTokenToClipboard(api: CopyServerTokenApi): Promise<boolean> {
  try {
    return (await api.copyServerToken()) === true
  } catch {
    return false
  }
}

export function tokenDisplay(tokenHint?: string): string {
  return tokenHint ? `${TOKEN_MASK}${tokenHint}` : TOKEN_MASK
}

interface ServerTokenRowProps {
  label: string
  copyLabel: string
  tokenHint?: string
  onCopy: () => void
  action?: ReactNode
}

export function ServerTokenRow({ label, copyLabel, tokenHint, onCopy, action }: ServerTokenRowProps) {
  return (
    <SettingsRow label={label}>
      <div className="flex items-center gap-1">
        <code
          className="max-w-[180px] truncate rounded-xs bg-fill-hover px-1.5 py-0.5 font-mono text-mono-ui text-secondary"
          data-testid="server-token-mask"
        >
          {tokenDisplay(tokenHint)}
        </code>
        <IconButton
          size="sm"
          aria-label={copyLabel}
          icon={<Copy className="size-3.5" />}
          onClick={onCopy}
        />
        {action}
      </div>
    </SettingsRow>
  )
}
