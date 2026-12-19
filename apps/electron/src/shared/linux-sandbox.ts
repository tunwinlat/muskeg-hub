/**
 * Types for the Linux sandbox status shown in App settings (#117). Shared by main (which produces them in
 * `main/linux-sandbox.ts`) and the renderer, so it has no runtime code.
 */

/**
 * Why the process is (not) sandboxed, as a code the settings page turns into words in the user's language.
 * The English `reason` on a decision is for the log only.
 */
export type SandboxStatusCode =
  | 'not-applicable'
  | 'sandbox-enabled'
  | 'env-disabled'
  | 'always-saved'
  | 'flag-allowed-host'
  | 'chose-this-time'
  | 'chose-always'

/** How this process started, recorded once by the startup preflight. */
export interface StartupSandboxRecord {
  /** False off Linux and in an unpackaged run: the preflight didn't apply, and Settings shows nothing. */
  applicable: boolean
  sandboxed: boolean
  code: SandboxStatusCode
}

/** What the settings page gets. Fixed shape: no paths, no environment. */
export interface LinuxSandboxStatus extends StartupSandboxRecord {
  /** The "always continue without the sandbox" choice is saved right now (read live, so a revoke shows). */
  alwaysSaved: boolean
}

export interface RevokeResult {
  /** False when the platform doesn't apply or the saved choice couldn't be removed. */
  ok: boolean
  /** A saved choice existed and is gone. False for a no-op (none saved). */
  removed: boolean
}
