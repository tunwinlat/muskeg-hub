// Production host bindings for the native service. Installed QA may replace this
// module at build time; production has no runtime selector or fixture import.
export { findExternalRuntime, MissingRuntime, probeManagedNative, remoteAntigravityRuntime,
  UnsupportedHost, retire, startConfinedSetup, startManagedProbe, startNative, startRemoteAntigravityLogin,
  supportsIsolation } from './process.ts'
export { nativeArtifact } from './artifact-catalog.ts'

import { supportsIsolation } from './process.ts'
import type { NativePayloadFetch } from './native-payload.ts'
import type { WindowsNativeLaunchCapability } from './windows-lifecycle.ts'

// No verified production Windows broker is currently installed or bound.
export function windowsNativeCapability(): WindowsNativeLaunchCapability | undefined { return undefined }

// Undefined uses the normal network fetch. A QA build can bind fixture bytes.
export const nativePayloadFetch: NativePayloadFetch | undefined = undefined

export function supportsManagedIsolation(): boolean {
  return process.platform === 'linux' && supportsIsolation()
}
