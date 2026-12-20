/**
 * Prepares agent-written HTML for a `srcDoc` preview iframe (html-preview blocks and the HTML preview
 * overlay).
 *
 * A `srcdoc` document inherits the embedding page's CSP. The renderer's own policy is meant for the app,
 * not for untrusted HTML: `img-src 'self'` matches the packaged renderer's `file://` origin, so an
 * `<img src="file:///…">` in a preview could show any image on disk, including a private session's
 * while Private is locked (#176). Each preview therefore gets its own, stricter policy in a
 * `<meta http-equiv="Content-Security-Policy">`. Both policies apply, so a load must pass both.
 *
 * The meta must be the first element the parser sees: a CSP meta only governs what comes after it,
 * and one that ends up in `<body>` is ignored. It is placed right after a leading doctype (so the
 * document stays in standards mode) or at the very start of the string. The HTML parser puts a leading
 * `<meta>` into an implicit `<head>`; a later `<html>` merges its attributes into that element and a
 * later `<head>` is ignored, so this holds however the agent's HTML is shaped.
 *
 * `<base target="_top">` follows the meta so link clicks navigate the top frame, which Electron's
 * `will-navigate` handler intercepts and opens in the system browser (with
 * `allow-top-navigation-by-user-activation` in the iframe sandbox). Being the first `<base>` with a
 * target, it wins over one in the agent's HTML; an agent `<base href>` still sets the base URL.
 */

/**
 * Content-Security-Policy for preview documents. Images, media and fonts may only be inline (`data:`) or
 * remote over `https:`. No `'self'` (the packaged renderer's origin is `file://`), no `file:`, no
 * `blob:`, no scripts, plugins, frames, form posts or fetches. `base-uri` stays unset so the injected
 * target-only `<base>` keeps working.
 */
export const HTML_PREVIEW_CSP = [
  "default-src 'none'",
  'img-src data: https:',
  'media-src data: https:',
  'font-src data: https:',
  "style-src 'unsafe-inline' https:",
  "script-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "form-action 'none'",
  "connect-src 'none'",
].join('; ')

const PREAMBLE = `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}"><base target="_top">`

const HTML_WHITESPACE = new Set(['\t', '\n', '\f', '\r', ' '])

/**
 * Index just past a doctype that only whitespace, comments and processing instructions (an XML
 * declaration) precede, or -1. None of those make the tree builder leave its initial mode, so such a
 * doctype still sets standards mode, and the meta can follow it.
 *
 * This follows the tokenizer rather than a regex, because a mistake would let content before the
 * doctype (an `<img>`) precede the meta, and a regex that backtracks into a later `-->` does exactly
 * that. Whitespace is the HTML set only (`\s` would also match U+00A0, which opens `<body>`). A comment
 * ends at its first `-->` or `--!>`, and `<!-->` / `<!--->` are complete comments. `<?…>` is a bogus
 * comment ending at the first `>`; a doctype token also ends at its first `>`.
 */
function leadingDoctypeEnd(html: string): number {
  let i = 0
  while (i < html.length) {
    if (HTML_WHITESPACE.has(html[i]!)) {
      i += 1
    } else if (html.startsWith('<!--', i)) {
      const body = i + 4
      if (html[body] === '>') {
        i = body + 1
      } else if (html.startsWith('->', body)) {
        i = body + 2
      } else {
        const dashes = html.indexOf('-->', body)
        const bang = html.indexOf('--!>', body)
        if (dashes < 0 && bang < 0) return -1 // the comment runs to the end: there is no doctype
        i = bang < 0 || (dashes >= 0 && dashes < bang) ? dashes + 3 : bang + 4
      }
    } else if (html.startsWith('<?', i)) {
      const end = html.indexOf('>', i)
      if (end < 0) return -1
      i = end + 1
    } else if (/^<!doctype[\t\n\f\r >]/i.test(html.slice(i, i + 10))) {
      const end = html.indexOf('>', i)
      return end < 0 ? -1 : end + 1
    } else {
      return -1
    }
  }
  return -1
}

/** Returns `html` with the preview CSP `<meta>` and `<base target="_top">` as the first elements of its head. */
export function prepareHtmlPreviewDocument(html: string): string {
  // A leading BOM is text to the tree builder: before a doctype it forces quirks mode, and before the
  // meta it would open <body> first. It carries no meaning in a string, so drop it.
  const source = html.charCodeAt(0) === 0xfeff ? html.slice(1) : html
  const at = leadingDoctypeEnd(source)
  return at < 0 ? PREAMBLE + source : source.slice(0, at) + PREAMBLE + source.slice(at)
}
