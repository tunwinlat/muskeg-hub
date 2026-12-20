/**
 * #176: html-preview documents carry their own CSP, which must be the first element of <head> however
 * the agent's HTML is shaped, so no image (`file:`, `thumbnail:`, the app's own origin) loads before it
 * applies. There is no DOM in this test setup, so the output is parsed with parse5, the spec-compliant
 * HTML parser rehype-raw already uses: its tree is what a browser builds from the same string.
 */
import { describe, expect, it } from 'bun:test'
import { parse } from 'parse5'
import { HTML_PREVIEW_CSP, prepareHtmlPreviewDocument } from '../html-preview-document'

interface Node {
  nodeName: string
  tagName?: string
  attrs?: Array<{ name: string; value: string }>
  childNodes?: Node[]
  content?: Node
}

function elements(node: Node, out: Node[] = []): Node[] {
  for (const child of node.childNodes ?? []) {
    if (child.tagName) out.push(child)
    elements(child, out)
  }
  return out
}

const attr = (node: Node, name: string) => node.attrs?.find(a => a.name === name)?.value

function analyse(input: string) {
  const output = prepareHtmlPreviewDocument(input)
  const doc = parse(output) as unknown as Node & { mode: string }
  const html = doc.childNodes!.find(n => n.tagName === 'html')!
  const head = html.childNodes!.find(n => n.tagName === 'head')!
  const headElements = head.childNodes!.filter(n => n.tagName)
  const all = elements(doc)
  const isCsp = (n: Node) => n.tagName === 'meta' && attr(n, 'http-equiv')?.toLowerCase() === 'content-security-policy'
  const metaIndex = all.findIndex(isCsp)
  const imgIndexes = all.flatMap((n, i) => (n.tagName === 'img' ? [i] : []))
  return { output, doc, html, head, headElements, all, metaIndex, imgIndexes, isCsp }
}

function directive(policy: string, name: string): string[] {
  const part = policy.split(';').map(p => p.trim()).find(p => p.split(/\s+/)[0] === name)
  return part ? part.split(/\s+/).slice(1) : []
}

const LOCAL = '<img src="file:///workspace/sessions/private-1/secret.png"><img src="thumbnail://thumb/%2Fsecret.png">'

const CASES: Array<[string, string, 'no-quirks' | 'quirks']> = [
  ['a full document', `<!DOCTYPE html><html lang="en"><head><title>R</title></head><body>${LOCAL}</body></html>`, 'no-quirks'],
  ['an img before <head>', `<!doctype html><html>${LOCAL}<head><title>R</title></head><body></body></html>`, 'no-quirks'],
  ['no <head>', `<!DOCTYPE html><html><body>${LOCAL}</body></html>`, 'no-quirks'],
  ['no <html> or <head>', `<p>Report</p>${LOCAL}`, 'quirks'],
  ['a bare fragment starting with an img', LOCAL, 'quirks'],
  ['uppercase tags', `<!DOCTYPE HTML><HTML><HEAD><TITLE>R</TITLE></HEAD><BODY>${LOCAL.toUpperCase()}</BODY></HTML>`, 'no-quirks'],
  ['a leading comment before the doctype', `<!-- generated --><!DOCTYPE html><html><head></head><body>${LOCAL}</body></html>`, 'no-quirks'],
  ['a leading comment and no doctype', `<!-- generated --><html><head></head><body>${LOCAL}</body></html>`, 'quirks'],
  ['a BOM and whitespace before the doctype', `﻿ \n\t<!DOCTYPE html>\n<html><head></head><body>${LOCAL}</body></html>`, 'no-quirks'],
  ['an XML declaration before the doctype', `<?xml version="1.0"?><!DOCTYPE html><html><body>${LOCAL}</body></html>`, 'no-quirks'],
  ['an agent <base> and CSP of its own', `<!DOCTYPE html><html><head><base href="file:///"><meta http-equiv="Content-Security-Policy" content="img-src *"></head><body>${LOCAL}</body></html>`, 'no-quirks'],
  ['an img inside a leading comment', `<!-- <img src="file:///x.png"> --><!DOCTYPE html>${LOCAL}`, 'no-quirks'],
  ['an empty abrupt comment hiding an img', `<!--><img src="file:///a.png"><!-- x --><!DOCTYPE html>${LOCAL}`, 'quirks'],
  ['a <!---> comment hiding an img', `<!---><img src="file:///a.png"><!-- y --><!DOCTYPE html><p>x</p>`, 'quirks'],
  ['a --!> comment end', `<!-- a --!><img src="file:///a.png"><!-- b --><!DOCTYPE html>`, 'quirks'],
  ['a non-breaking space before the doctype', ` <!DOCTYPE html><html><body>${LOCAL}</body></html>`, 'quirks'],
  ['an unterminated leading comment', `<!-- never closed <!DOCTYPE html>${LOCAL}`, 'quirks'],
  ['an empty string', '', 'quirks'],
]

describe('prepareHtmlPreviewDocument', () => {
  for (const [name, input, mode] of CASES) {
    describe(name, () => {
      const r = analyse(input)

      it('puts the CSP meta first in <head>, followed by <base target="_top">', () => {
        expect(r.headElements.length).toBeGreaterThanOrEqual(2)
        expect(r.isCsp(r.headElements[0]!)).toBe(true)
        expect(attr(r.headElements[0]!, 'content')).toBe(HTML_PREVIEW_CSP)
        expect(r.headElements[1]!.tagName).toBe('base')
        expect(attr(r.headElements[1]!, 'target')).toBe('_top')
        expect(attr(r.headElements[1]!, 'href')).toBeUndefined()
      })

      it('the CSP meta precedes every element, so every img', () => {
        // html and head are the only elements before it in tree order
        expect(r.all.slice(0, r.metaIndex).map(n => n.tagName)).toEqual(['html', 'head'])
        for (const i of r.imgIndexes) expect(i).toBeGreaterThan(r.metaIndex)
      })

      it(`keeps the document mode a doctype gives it (${mode})`, () => {
        expect(r.doc.mode).toBe(mode)
      })
    })
  }

  it('keeps the agent\'s <html> attributes and head content', () => {
    const r = analyse('<!DOCTYPE html><html lang="fr" dir="rtl"><head><title>T</title><style>p{}</style></head><body><p>x</p></body></html>')
    expect(attr(r.html, 'lang')).toBe('fr')
    expect(attr(r.html, 'dir')).toBe('rtl')
    expect(r.headElements.map(n => n.tagName)).toEqual(['meta', 'base', 'title', 'style'])
  })

  it('inserts right after the doctype and leaves the rest of the string as written', () => {
    const input = '<!DOCTYPE html>\n<html><body><p>Hi</p></body></html>'
    const out = prepareHtmlPreviewDocument(input)
    expect(out.startsWith('<!DOCTYPE html><meta http-equiv="Content-Security-Policy"')).toBe(true)
    expect(out.endsWith('<base target="_top">\n<html><body><p>Hi</p></body></html>')).toBe(true)
  })

  it('without a doctype, the meta is the very start of the string', () => {
    expect(prepareHtmlPreviewDocument('<img src="file:///x.png">').startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true)
    expect(prepareHtmlPreviewDocument('﻿<p>x</p>').startsWith('<meta ')).toBe(true)
  })

  it('handles a long run of leading whitespace and comments quickly', () => {
    const input = `${' '.repeat(50_000)}${'<!-- c -->'.repeat(5_000)}<img src="file:///x.png">`
    const t0 = performance.now()
    const out = prepareHtmlPreviewDocument(input)
    expect(performance.now() - t0).toBeLessThan(500)
    expect(out.startsWith('<meta ')).toBe(true)
  })
})

describe('HTML_PREVIEW_CSP', () => {
  it('allows images, media and fonts only from data: and https:', () => {
    for (const name of ['img-src', 'media-src', 'font-src']) {
      expect(directive(HTML_PREVIEW_CSP, name).sort()).toEqual(['data:', 'https:'])
    }
  })

  it('has no file:, thumbnail:, blob: or \'self\' source anywhere', () => {
    expect(HTML_PREVIEW_CSP).not.toMatch(/file:|thumbnail:|blob:|'self'/i)
    expect(directive(HTML_PREVIEW_CSP, 'img-src')).not.toContain("'self'")
  })

  it('denies by default, and blocks scripts, plugins, frames, forms and fetches', () => {
    expect(directive(HTML_PREVIEW_CSP, 'default-src')).toEqual(["'none'"])
    for (const name of ['script-src', 'object-src', 'frame-src', 'form-action', 'connect-src']) {
      expect(directive(HTML_PREVIEW_CSP, name)).toEqual(["'none'"])
    }
  })

  it('leaves base-uri unset, so the injected target-only <base> stays valid', () => {
    expect(directive(HTML_PREVIEW_CSP, 'base-uri')).toEqual([])
  })

  it('fits in a double-quoted attribute', () => {
    expect(HTML_PREVIEW_CSP).not.toMatch(/["<>&]/)
  })
})
