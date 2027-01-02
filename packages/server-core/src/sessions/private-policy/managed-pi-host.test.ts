import { expect, test } from 'bun:test'
import { managedPiHostReadiness, managedPiHostSupport } from './managed-pi'

test('managed Pi distinguishes host support from installed release qualification', () => {
  expect(managedPiHostSupport('linux')).toBe('supported')
  expect(managedPiHostSupport('win32')).toBe('unsupported')
  expect(managedPiHostSupport('darwin')).toBe('unsupported')
  expect(managedPiHostReadiness()).toMatchObject({ releaseQualified: false, ready: false })
})
