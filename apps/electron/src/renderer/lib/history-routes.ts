/**
 * Remembers which route each browser history entry shows, so the compact back button can tell
 * whether the entry before the current one is the list it wants to return to (#41). The browser
 * doesn't expose the URL of other entries.
 *
 * NavigationContext records every push and replace. The entries live in memory only: after a
 * reload the previous entry is unknown, and the back button falls back to replacing the current
 * entry, which never creates a back-and-forth loop.
 */

import { buildRouteFromNavigationState, parseRouteToNavigationState } from '../../shared/route-parser'

interface HistoryEntry {
  seq: number
  /** The focused panel's route, when known */
  route: string | undefined
}

let entries: HistoryEntry[] = []

/** The entry for `seq` was replaced (or first seen) with `route`. */
export function recordHistoryReplace(seq: number, route: string | undefined): void {
  const index = entries.findIndex(entry => entry.seq === seq)
  if (index >= 0) entries[index] = { seq, route }
  else entries.push({ seq, route })
}

/** A new entry was pushed after the one at `fromSeq`; forward entries are gone. */
export function recordHistoryPush(fromSeq: number, seq: number, route: string | undefined): void {
  const index = entries.findIndex(entry => entry.seq === fromSeq)
  entries = index >= 0 ? entries.slice(0, index + 1) : []
  entries.push({ seq, route })
}

/** The route of the entry before `seq`, or undefined when it is not known. */
export function previousHistoryRoute(seq: number): string | undefined {
  const index = entries.findIndex(entry => entry.seq === seq)
  return index > 0 ? entries[index - 1]!.route : undefined
}

/** Test helper. */
export function resetHistoryRoutes(): void {
  entries = []
}

export type CompactBackAction = 'history-back' | 'replace'

/**
 * How the compact back button returns to `listRoute` from an open session: `history.back()` when
 * the previous entry is that list (so back/forward don't pile up and the system back gesture
 * doesn't reopen the session just left), otherwise replace the current entry with the list.
 */
export function decideCompactBack(listRoute: string, previousRoute: string | undefined): CompactBackAction {
  if (!previousRoute) return 'replace'
  const previous = parseRouteToNavigationState(previousRoute)
  if (!previous || ('details' in previous && previous.details)) return 'replace'
  return buildRouteFromNavigationState(previous) === listRoute ? 'history-back' : 'replace'
}
