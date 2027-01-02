import { expect, test } from 'bun:test'
import { nativeSetupArguments } from '../native-setup-arguments'

test('direct account selection accompanies every operation and never management', () => {
  expect(nativeSetupArguments('status', undefined, undefined, true)).toEqual(['direct'])
  expect(nativeSetupArguments('login', undefined, undefined, true)).toEqual(['direct'])
  expect(nativeSetupArguments('poll', 'login-1', undefined, true)).toEqual(['login-1', 'direct'])
  expect(nativeSetupArguments('cancel', 'login-1', undefined, true)).toEqual(['login-1', 'direct'])
  expect(nativeSetupArguments('submitLoginCode', 'login-1', 'code', true)).toEqual(['login-1', 'code', 'direct'])
  expect(() => nativeSetupArguments('poll', undefined, undefined, true)).toThrow()
  expect(() => nativeSetupArguments('update', undefined, undefined, true)).toThrow()
  expect(nativeSetupArguments('status', undefined, undefined, false)).toEqual([])
  expect(nativeSetupArguments('poll', 'login-1', undefined, false)).toEqual(['login-1'])
  expect(nativeSetupArguments('update', undefined, undefined, false)).toEqual([])
})
