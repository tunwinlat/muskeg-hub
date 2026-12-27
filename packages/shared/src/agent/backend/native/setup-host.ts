// Production host bindings for the native service. Installed QA may replace this
// module at build time; production has no runtime selector or fixture import.
export { findExternalRuntime, MissingRuntime, probeManagedNative, remoteAntigravityRuntime,
  UnsupportedHost, retire, startManagedProbe, startNative, startRemoteAntigravityLogin,
  supportsIsolation } from './process.ts'
export { nativeArtifact } from './artifact-catalog.ts'

import { supportsIsolation } from './process.ts'

export function supportsManagedIsolation(): boolean {
  return process.platform === 'linux' && supportsIsolation()
}
