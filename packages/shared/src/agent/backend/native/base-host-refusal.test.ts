import { expect, test } from 'bun:test'
import { supportsIsolation, sandboxArgs, UnsupportedHost } from './process.ts'
import { resolve } from 'node:path'

// Run on the actual OS; deliberately do not substitute a mocked platform.
test.skipIf(process.platform === 'linux')('base revision refuses native turns on non-Linux hosts', () => {
  expect(supportsIsolation()).toBe(false)
  expect(() => sandboxArgs('muse', resolve('fixture-executable'), resolve('fixture-project'))).toThrow(UnsupportedHost)
  expect(() => sandboxArgs('antigravity', resolve('fixture-executable'), resolve('fixture-project'))).toThrow(UnsupportedHost)
})
