import type { LaunchReceipt, LaunchReceiptStore } from './windows-launch-grants.ts'
import type { FixtureDatabase } from './windows-installer-journal.ts'

type Limits = Readonly<{
  unresolvedEntries: number
  unresolvedBytes: number
  completedEntries: number
  completedBytes: number
  completedAgeMs: number
}>

type Outcome = 'completed' | 'quarantined'

export class DurableLaunchReceipts implements LaunchReceiptStore {
  #journal: FixtureDatabase
  #limits: Limits
  #now: () => number

  constructor(journal: FixtureDatabase, limits: Limits, now: () => number) {
    if ([limits.unresolvedEntries, limits.unresolvedBytes, limits.completedEntries,
      limits.completedBytes, limits.completedAgeMs].some(value => !Number.isSafeInteger(value) || value < 1)) {
      throw new TypeError('Receipt budgets must be positive integers')
    }
    this.#journal = journal
    this.#limits = { ...limits }
    this.#now = now
    journal.db.exec(`
      CREATE TABLE IF NOT EXISTS launch_receipts (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, binding TEXT NOT NULL, bytes INTEGER NOT NULL,
        state TEXT NOT NULL, completed_at INTEGER
      );
    `)
  }

  reserve(receipt: LaunchReceipt): boolean {
    if (receipt.state !== 'unresolved' || !/^[a-f0-9]{32}$/.test(receipt.id)) return false
    const binding = JSON.stringify(receipt.binding)
    const bytes = Buffer.byteLength(binding) + 32
    return this.#journal.write(() => {
      this.#rotate()
      const unresolved = this.#journal.db.prepare(`
        SELECT count(*) AS entries, coalesce(sum(bytes), 0) AS bytes
        FROM launch_receipts WHERE state <> 'completed'
      `).get() as { entries: number; bytes: number }
      if (unresolved.entries >= this.#limits.unresolvedEntries ||
          unresolved.bytes + bytes > this.#limits.unresolvedBytes) return false
      return this.#journal.db.prepare('INSERT OR IGNORE INTO launch_receipts (id, binding, bytes, state) VALUES (?, ?, ?, ?)')
        .run(receipt.id, binding, bytes, 'unresolved').changes === 1
    })
  }

  find(id: string): LaunchReceipt | undefined {
    const row = this.#journal.db.prepare('SELECT binding, state FROM launch_receipts WHERE id = ?')
      .get(id) as { binding: string; state: LaunchReceipt['state'] } | undefined
    if (row) return { id, binding: JSON.parse(row.binding), state: row.state }
  }

  settle(id: string, outcome: Outcome): boolean {
    if (outcome !== 'completed' && outcome !== 'quarantined') return false
    return this.#journal.write(() => {
      const now = this.#time()
      const changed = this.#journal.db.prepare(`
        UPDATE launch_receipts SET state = ?, completed_at = ? WHERE id = ? AND state = 'unresolved'
      `).run(outcome, outcome === 'completed' ? now : null, id).changes
      this.#rotate()
      return changed === 1
    })
  }

  rotate(): void { this.#journal.write(() => this.#rotate()) }

  #time(): number {
    const now = this.#now()
    if (!Number.isSafeInteger(now) || now < 0) throw new TypeError('Invalid receipt clock')
    return now
  }

  #rotate(): void {
    const db = this.#journal.db
    db.prepare("DELETE FROM launch_receipts WHERE state = 'completed' AND completed_at <= ?")
      .run(this.#time() - this.#limits.completedAgeMs)
    // Retain a newest-first prefix within both budgets. Unresolved and
    // quarantined rows are excluded from the window and deletion.
    db.prepare(`
      DELETE FROM launch_receipts WHERE seq IN (
        SELECT seq FROM (
          SELECT seq, row_number() OVER latest AS entries, sum(bytes) OVER latest AS retained_bytes
          FROM launch_receipts WHERE state = 'completed'
          WINDOW latest AS (ORDER BY completed_at DESC, seq DESC ROWS UNBOUNDED PRECEDING)
        ) WHERE entries > ? OR retained_bytes > ?
      )
    `).run(this.#limits.completedEntries, this.#limits.completedBytes)
  }
}
