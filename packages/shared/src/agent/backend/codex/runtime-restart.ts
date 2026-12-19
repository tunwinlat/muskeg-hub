/**
 * When the Codex app-server of a session is out of date. Its env profile, working directory, Private
 * deny list and whether Codex's built-in `image_generation` is off (it is off while media models are set
 * up, #42) are all fixed when it starts, so a change needs a fresh app-server.
 */
export interface CodexRuntimeShape {
  profile: string;
  cwd: string;
  /** Media models are set up: the built-in image_generation is disabled. */
  mediaOn: boolean;
}

/** The running app-server no longer matches what a new one would start with. */
export function codexRuntimeStale(running: CodexRuntimeShape | undefined, wanted: CodexRuntimeShape, privateFoldersMatch: boolean): boolean {
  return !running
    || running.profile !== wanted.profile
    || running.cwd !== wanted.cwd
    || running.mediaOn !== wanted.mediaOn
    || !privateFoldersMatch;
}

/** Restart only between turns: a turn in flight keeps its app-server and the change applies at the next one. */
export function shouldRestartCodexRuntime(
  running: CodexRuntimeShape | undefined, wanted: CodexRuntimeShape, privateFoldersMatch: boolean, turnInFlight: boolean,
): boolean {
  return !turnInFlight && codexRuntimeStale(running, wanted, privateFoldersMatch);
}
