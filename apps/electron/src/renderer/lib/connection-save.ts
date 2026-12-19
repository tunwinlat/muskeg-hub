/**
 * Payload for a full-object `saveLlmConnection`: the connection without its runtime status fields and
 * without its media configuration. Media models and API style are owned by the media RPCs
 * (`setConnectionMedia`); a window with a stale connection cache must not write old values back.
 */
export function connectionSavePayload<T extends object>(connection: T): Omit<T, 'isAuthenticated' | 'authError' | 'isDefault' | 'mediaModels' | 'mediaApi'> {
  const {
    isAuthenticated: _a, authError: _b, isDefault: _c, mediaModels: _d, mediaApi: _e,
    ...rest
  } = connection as T & Record<string, unknown>
  return rest as Omit<T, 'isAuthenticated' | 'authError' | 'isDefault' | 'mediaModels' | 'mediaApi'>
}
