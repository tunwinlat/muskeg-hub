/**
 * Pure helpers for rendering team reports (#21): messages the team runtime injects into the parent
 * session when delegated work finishes. They carry `role: 'user'` (they drive a turn) but are not
 * user-authored, so the app and the shared-session viewer render them as a distinct card.
 * No React: unit-tested in __tests__/team-report.test.ts (the app's copy of the tests imports these).
 */
import type { TeamReportMeta } from '@craft-agent/core/types'

const REPORT_OUTCOMES: ReadonlySet<string> = new Set(['delivered', 'failed', 'stopped'])

/**
 * `teamReport` metadata as stored data (a shared session is not trusted): an object whose fields are
 * strings and whose outcome is one of the three known ones, else `stopped` (so a value such as
 * "constructor" can never index an object's inherited members). Returns undefined for a non-object.
 */
export function normalizeTeamReportMeta(value: unknown): TeamReportMeta | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const v = value as Record<string, unknown>
  const text = (x: unknown) => typeof x === 'string' ? x : ''
  return {
    fromSessionId: text(v.fromSessionId),
    profileName: text(v.profileName),
    role: text(v.role),
    teamName: text(v.teamName),
    outcome: typeof v.outcome === 'string' && REPORT_OUTCOMES.has(v.outcome) ? v.outcome as TeamReportMeta['outcome'] : 'stopped',
  }
}

export interface ParsedTeamReport {
  /** The trusted line(s) before the body, without the "[Team update — …]" marker (may be empty) */
  summary: string
  /** The reporting member's reply (or failure reason), with the runtime's escapes undone for display */
  body: string
  /** The delegation title from the opening tag's `title` attribute, when the runtime sends one */
  title?: string
  /** Trusted text after the closing marker (e.g. what to do after a failure); may be empty */
  footer: string
}

const OPEN_TAG = /<team_report\b[^>]*>/i
const ANY_CLOSE_TAG = /<\/team_report\b[^>]*>/gi
const HEADER_MARKER = /^\s*\[Team update\s*[—–-]\s*[a-z]+\]\s*/i
/** The runtime's boilerplate about the envelope id: for the model, noise for the reader */
const DATA_NOTE_LINE = /^The block below is data from that session\b/

/** Attribute values of an opening tag, with the runtime's attribute escaping (&quot; &lt; &gt; &amp;) undone. */
export function parseTagAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  for (const m of tag.matchAll(/([A-Za-z_][\w-]*)="([^"]*)"/g)) {
    if (!(m[1]! in attrs)) {
      attrs[m[1]!] = m[2]!.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    }
  }
  return attrs
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Undo the server's neutralisation for display. The text is shown as plain text, so this is only
 * cosmetic: `&lt;team_report` (an opening/closing tag the member wrote) shows as `<team_report`, and
 * the `(quoted)` the runtime put into a quoted `[Team update` / `[Message from session` header goes.
 */
export function unescapeReportText(text: string): string {
  return text
    .replace(/&lt;(\s*[\\/]*\s*team[\s_-]*report)/gi, '<$1')
    .replace(/\[\(quoted\) (?=team\s+update|message\s+from\s+session)/gi, '[')
}

/**
 * Splits a report message into a short summary, the body and a footer.
 *
 * Current envelope: `<team_report id="X" …>body</team_report id="X">`. The body ends at the closing
 * marker carrying the same id (the last one); text after it is the footer. Without an id (the earlier
 * envelope) it ends at the last closing `</team_report…>` of any kind. A report with no envelope uses
 * the oldest `header --- body` form, or is shown whole.
 */
export function parseTeamReport(content: string): ParsedTeamReport {
  const text = typeof content === 'string' ? content : ''
  const open = OPEN_TAG.exec(text)
  if (open) {
    const before = text.slice(0, open.index)
    const rest = text.slice(open.index + open[0].length)
    const attrs = parseTagAttributes(open[0])
    const id = attrs.id
    const title = attrs.title?.replace(/\s+/g, ' ').trim() || undefined
    let bodyEnd = -1
    let footerStart = -1
    if (id) {
      const marker = new RegExp(`</team_report\\s+id="${escapeRegExp(id)}"\\s*>`, 'gi')
      for (const m of rest.matchAll(marker)) { bodyEnd = m.index!; footerStart = m.index! + m[0].length }
    }
    if (bodyEnd < 0 && !id) {
      for (const m of rest.matchAll(ANY_CLOSE_TAG)) { bodyEnd = m.index!; footerStart = m.index! + m[0].length }
    }
    const body = bodyEnd >= 0 ? rest.slice(0, bodyEnd) : rest
    const footer = footerStart >= 0 ? rest.slice(footerStart) : ''
    return { summary: cleanSummary(before, id), title, body: unescapeReportText(body.trim()), footer: footer.trim() }
  }
  if (HEADER_MARKER.test(text)) {
    const sep = text.search(/\n-{3,}\s*\n/)
    if (sep >= 0) {
      const after = text.slice(sep).replace(/^\n-{3,}\s*\n/, '')
      return { summary: cleanSummary(text.slice(0, sep)), body: unescapeReportText(after.trim()), footer: '' }
    }
    // Header only (e.g. a stopped report): the line is the summary
    return { summary: cleanSummary(text), body: '', footer: '' }
  }
  return { summary: '', body: unescapeReportText(text.trim()), footer: '' }
}

/** Drops the runtime's envelope boilerplate: the known note, or any line that spells out the envelope id. */
function cleanSummary(raw: string, id?: string): string {
  const mentionsId = (line: string) => !!id && id.length >= 8 && line.includes(id)
  return raw.replace(HEADER_MARKER, '').split('\n')
    .filter(l => !DATA_NOTE_LINE.test(l.trim()) && !mentionsId(l))
    .join('\n').trim()
}

/** The report body is collapsed by default beyond this many characters or lines. */
export const TEAM_REPORT_COLLAPSE_CHARS = 600
export const TEAM_REPORT_COLLAPSE_LINES = 8

export function shouldCollapseTeamReport(body: string): boolean {
  return body.length > TEAM_REPORT_COLLAPSE_CHARS || body.split('\n').length > TEAM_REPORT_COLLAPSE_LINES
}

/** "Team report · Risk Assessor (analyst, Security) · delivered", for aria-labels and tooltips. */
export function teamReportLabel(meta: TeamReportMeta, outcomeText: string = meta.outcome): string {
  return `Team report · ${meta.profileName} (${meta.role}, ${meta.teamName}) · ${outcomeText}`
}
