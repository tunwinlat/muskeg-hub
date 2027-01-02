/** Process-local exclusion for direct Windows turns and managed account mutations. */
let held = false;

export function tryAcquireWindowsDirectCodexLease(): (() => void) | undefined {
  if (held) return;
  held = true;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held = false;
  };
}
