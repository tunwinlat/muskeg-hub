import { atom } from 'jotai'
import { atomFamily } from 'jotai/utils'
import * as storage from '@/lib/local-storage'

// The Map and any chat panels in this window share the persisted per-project expansion.
export const mappedWorkersShownAtom = atomFamily((projectId: string | undefined) => {
  const value = atom<readonly string[]>(projectId ? storage.get<string[]>(storage.KEYS.mappedViewWorkersShown, [], projectId) : [])
  return atom(
    get => get(value),
    (_get, set, ids: string[]) => {
      set(value, ids)
      if (projectId) storage.set(storage.KEYS.mappedViewWorkersShown, ids, projectId)
    },
  )
})
