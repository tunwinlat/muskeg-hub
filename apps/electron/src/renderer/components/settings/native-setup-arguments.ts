import type { SetupAction } from './native-runtime-view'

/** Direct is an explicit account operation choice, never a management action. */
export function nativeSetupArguments(action: SetupAction | 'submitLoginCode', loginId: string | undefined, code: string | undefined, direct: boolean): string[] {
  const account = action === 'status' || action === 'login' || action === 'poll' || action === 'cancel' || action === 'submitLoginCode'
  if (direct && !account) throw new Error('Direct provider management is unavailable')
  const args: string[] = []
  if (action === 'poll' || action === 'cancel' || action === 'submitLoginCode') {
    if (!loginId) throw new Error('Missing login ID')
    args.push(loginId)
  }
  if (action === 'submitLoginCode') args.push(code ?? '')
  if (direct) args.push('direct')
  return args
}
