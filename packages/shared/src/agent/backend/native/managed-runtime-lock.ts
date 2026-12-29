import type { NativeProvider } from './types.ts'

/** Synchronous admission keeps a runtime switch and new processes mutually exclusive. */
export class NativeRuntimeAdmission {
  private readonly running = new Map<NativeProvider, number>()
  private readonly updating = new Set<NativeProvider>()

  enterProcess(provider: NativeProvider): (() => void) | undefined {
    if (this.updating.has(provider)) return undefined
    this.running.set(provider, (this.running.get(provider) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const count = this.running.get(provider) ?? 0
      if (count <= 1) this.running.delete(provider)
      else this.running.set(provider, count - 1)
    }
  }

  enterUpdate(provider: NativeProvider): (() => void) | undefined {
    if (this.updating.has(provider) || this.running.has(provider)) return undefined
    this.updating.add(provider)
    let released = false
    return () => {
      if (released) return
      released = true
      this.updating.delete(provider)
    }
  }
}

export const nativeRuntimeAdmission = new NativeRuntimeAdmission()
