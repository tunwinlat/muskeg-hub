/** Process-local exclusion for direct Windows turns and managed account mutations. */
let held = false;
let accountBusy = false;

/** True only for a managed Windows account operation, including unconfirmed child retirement. */
export function isWindowsDirectCodexAccountBusy(): boolean { return accountBusy; }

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

declare const accountOperationBrand: unique symbol;
export type WindowsDirectCodexAccountOperation = { readonly [accountOperationBrand]: true };
type OperationState = { release: () => void; ended: boolean; references: number };
const operations = new WeakMap<object, OperationState>();

export function tryBeginWindowsDirectCodexAccountOperation(): WindowsDirectCodexAccountOperation | undefined {
  const release = tryAcquireWindowsDirectCodexLease();
  if (!release) return;
  accountBusy = true;
  const operation = Object.freeze({}) as WindowsDirectCodexAccountOperation;
  operations.set(operation, { release: () => { accountBusy = false; release(); }, ended: false, references: 0 });
  return operation;
}

function finishIfDrained(state: OperationState) {
  if (state.ended && state.references === 0) state.release();
}

export function endWindowsDirectCodexAccountOperation(operation: WindowsDirectCodexAccountOperation): void {
  const state = operations.get(operation);
  if (!state || state.ended) throw new Error('Invalid Windows Codex account operation.');
  state.ended = true;
  finishIfDrained(state);
}

/** A borrower keeps ownership until its own work and any unconfirmed child exit complete. */
export function borrowWindowsDirectCodexAccountOperation(operation: WindowsDirectCodexAccountOperation) {
  const state = operation && operations.get(operation);
  if (!state || state.ended) throw new Error('Invalid Windows Codex account operation.');
  state.references++;
  let ended = false;
  return {
    retainUntilExit(exited: Promise<void>) {
      if (ended) throw new Error('Windows Codex account borrow has ended.');
      state.references++;
      void exited.then(() => { state.references--; finishIfDrained(state); }, () => { /* No retirement evidence. */ });
    },
    end() { if (!ended) { ended = true; state.references--; finishIfDrained(state); } },
  };
}
