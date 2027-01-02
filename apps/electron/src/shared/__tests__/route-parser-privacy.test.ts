import { expect, test } from 'bun:test'
import { buildRouteFromNavigationState, parseRouteToNavigationState } from '../route-parser'
import { routes } from '../routes'

test('Privacy settings deep link survives a navigation round trip', () => {
  const state = parseRouteToNavigationState('settings/privacy')
  expect(state).toEqual({ navigator: 'settings', subpage: 'privacy' })
  expect(buildRouteFromNavigationState(state!)).toBe('settings/privacy')
})

test('an explicit privacy mode is carried only on a requested new session route', () => {
  const route = routes.action.newSession({ private: true, privacyMode: 'strict' })
  expect(route).toContain('private=true')
  expect(route).toContain('privacyMode=strict')
  expect(routes.action.newSession()).not.toContain('private=')
})
