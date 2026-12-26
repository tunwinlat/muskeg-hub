import { describe, expect, it } from 'bun:test'
import { NativeRuntimeAdmission } from './managed-runtime-lock.ts'

describe('native runtime admission', () => {
  it('excludes updates until all provider processes exit and blocks new processes during update', () => {
    const admission = new NativeRuntimeAdmission()
    const first = admission.enterProcess('muse')!
    const second = admission.enterProcess('muse')!
    expect(admission.enterUpdate('muse')).toBeUndefined()
    first(); first()
    expect(admission.enterUpdate('muse')).toBeUndefined()
    second()
    const update = admission.enterUpdate('muse')!
    expect(admission.enterProcess('muse')).toBeUndefined()
    expect(admission.enterUpdate('muse')).toBeUndefined()
    expect(admission.enterProcess('antigravity')).toBeDefined()
    update(); update()
    expect(admission.enterProcess('muse')).toBeDefined()
  })
})
