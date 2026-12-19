/**
 * There is no DOM in this test setup (no happy-dom / jsdom / react-test-renderer), so effects never run
 * under renderToStaticMarkup. What the block may fetch is therefore decided by the pure `planVideoLoad`
 * helper (tested directly), and each visual state is rendered through `VideoBlockView`. The effect that
 * reads a local file is not exercised here.
 *
 * video-preview source policy: a block is untrusted input, so rendering it must not contact a remote
 * host. Local paths go through the platform's validated reader, https waits for a click, everything
 * else is refused.
 */
import { describe, expect, it } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '../../../../../shared/src/i18n/locales/en.json'
import { PlatformProvider } from '../../../context/PlatformContext'
import { MarkdownVideoBlock, RemoteVideoPlaceholder, VideoBlockView, activateRemoteVideo, classifyVideoSrc, planVideoLoad, remoteVideoMode } from '../MarkdownVideoBlock'

async function i18nFor() {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', keySeparator: false, interpolation: { escapeValue: false }, resources: { en: { translation: en as Record<string, string> } } })
  return i18n
}

async function render(src: string, extra: Record<string, unknown> = {}): Promise<string> {
  const actions = { onReadFileBinary: async () => new Uint8Array() }
  return renderToStaticMarkup(
    <I18nextProvider i18n={await i18nFor()}>
      <PlatformProvider actions={actions}>
        <MarkdownVideoBlock code={JSON.stringify({ src, ...extra })} />
      </PlatformProvider>
    </I18nextProvider>,
  )
}

describe('classifyVideoSrc', () => {
  it('treats https links as remote and keeps the host', () => {
    expect(classifyVideoSrc('https://cdn.example.com/v.mp4?token=1')).toEqual({
      kind: 'remote', url: 'https://cdn.example.com/v.mp4?token=1', host: 'cdn.example.com',
    })
    expect(classifyVideoSrc('HTTPS://Example.com:8443/a.webm')).toMatchObject({ kind: 'remote', host: 'example.com:8443' })
  })

  it('rejects plain http', () => {
    expect(classifyVideoSrc('http://example.com/v.mp4')).toEqual({ kind: 'rejected', reason: 'insecure' })
    expect(classifyVideoSrc('HTTP://example.com/v.mp4')).toEqual({ kind: 'rejected', reason: 'insecure' })
  })

  it.each([
    'javascript:alert(1)',
    'data:video/mp4;base64,AAAA',
    'blob:https://example.com/1234',
    'file:///etc/passwd',
    'ftp://example.com/v.mp4',
    'ws://example.com/v',
    '//example.com/v.mp4',
    '\\\\host\\s\\v.mp4',
    '/\\host\\s\\v.mp4',
    '\\/host/s/v.mp4',
    '\\\\host@SSL@443\\s\\v.mp4',
    '\\\\?\\C:\\v.mp4',
    '\\\\.\\pipe\\v',
    'https://user:pass@example.com/v.mp4',
    'https://',
  ])('rejects %s', (src) => {
    expect(classifyVideoSrc(src)).toMatchObject({ kind: 'rejected' })
  })

  it('accepts local paths, including Windows drives', () => {
    expect(classifyVideoSrc('/home/me/out.mp4')).toEqual({ kind: 'local', path: '/home/me/out.mp4' })
    expect(classifyVideoSrc('relative/out.mp4')).toEqual({ kind: 'local', path: 'relative/out.mp4' })
    expect(classifyVideoSrc('C:\\Users\\me\\out.mp4')).toEqual({ kind: 'local', path: 'C:\\Users\\me\\out.mp4' })
    expect(classifyVideoSrc('d:/clips/out.mp4')).toMatchObject({ kind: 'local' })
  })
})

describe('planVideoLoad (what the block may fetch)', () => {
  const remote = classifyVideoSrc('https://tracker.example.com/v.mp4?id=1')
  it('plans nothing for a remote source until that exact URL is approved', () => {
    expect(planVideoLoad(remote, null, true)).toEqual({ action: 'none' })
    expect(planVideoLoad(remote, 'https://other.example.com/v.mp4', true)).toEqual({ action: 'none' })
    expect(planVideoLoad(remote, 'https://tracker.example.com/v.mp4?id=1', true))
      .toEqual({ action: 'play-remote', url: 'https://tracker.example.com/v.mp4?id=1' })
  })
  it('plans nothing for rejected sources, even if their text was "approved", and never a local read', () => {
    for (const src of ['http://example.com/v.mp4', 'javascript:alert(1)', 'data:video/mp4;base64,AAAA', 'file:///etc/passwd', '\\\\host\\s\\v.mp4', '//host/s/v.mp4']) {
      const source = classifyVideoSrc(src)
      expect(planVideoLoad(source, src, true)).toEqual({ action: 'none' })
      expect(planVideoLoad(source, src, false)).toEqual({ action: 'none' })
    }
  })
  it('reads only local paths, and says so when there is no reader', () => {
    expect(planVideoLoad(classifyVideoSrc('/tmp/out.mp4'), null, true)).toEqual({ action: 'read-local', path: '/tmp/out.mp4' })
    expect(planVideoLoad(classifyVideoSrc('/tmp/out.mp4'), null, false)).toEqual({ action: 'unavailable' })
  })
})

describe('VideoBlockView (the states the block moves through)', () => {
  async function view(src: string, state: { url?: string | null; error?: string | null } = {}) {
    const spec = { src }
    return renderToStaticMarkup(
      <I18nextProvider i18n={await i18nFor()}>
        <VideoBlockView spec={spec} source={classifyVideoSrc(src)} url={state.url ?? null} error={state.error ?? null} captionId="cap" onLoadRemote={() => {}} />
      </I18nextProvider>,
    )
  }

  it('after the click the <video> gets the https URL and is named by the caption', async () => {
    const url = 'https://cdn.example.com/v.mp4?id=1'
    const html = await view(url, { url })
    expect(html).toContain('<video')
    expect(html).toContain(`src="${url}"`)
    expect(html).toContain('aria-labelledby="cap"')
    expect(html).not.toContain('Load video')
  })

  it('before the click it shows the button, the host and the full URL with its query string, and no <video>', async () => {
    const url = 'https://cdn.example.com/v.mp4?user=alice&token=secret123'
    const html = await view(url)
    expect(html).toContain('Load video from cdn.example.com')
    const escaped = url.replace(/&/g, '&amp;')
    expect(html).toContain(`>${escaped}</p>`)
    expect(html).toContain(`title="${escaped}"`)
    expect(html).not.toContain('<video')
  })

  it('never renders a <video> for a rejected source, even if a url were passed in', async () => {
    const html = await view('http://example.com/v.mp4', { url: 'http://example.com/v.mp4' })
    expect(html).toContain('plain http')
    expect(html).not.toContain('<video')
  })
})

describe('remote video on desktop (CSP has no remote media-src): the click opens the system browser', () => {
  const open = () => {}
  it('picks external only when the host cannot play inline and can open URLs', () => {
    expect(remoteVideoMode({ playRemoteMediaInline: false, onOpenUrl: open })).toBe('external')
    expect(remoteVideoMode({ playRemoteMediaInline: true, onOpenUrl: open })).toBe('inline')
    expect(remoteVideoMode({ onOpenUrl: open })).toBe('inline') // unset: Web UI, viewer
    expect(remoteVideoMode({})).toBe('inline')
    // No way to open a URL: don't pretend; stay inline rather than a dead button.
    expect(remoteVideoMode({ playRemoteMediaInline: false })).toBe('inline')
  })

  it('external click opens the URL and does not approve inline playback; inline click approves and does not open', () => {
    const calls: string[] = []
    const actions = { approve: (u: string) => calls.push(`approve:${u}`), openUrl: (u: string) => calls.push(`open:${u}`) }
    activateRemoteVideo('external', 'https://cdn.example.com/v.mp4', actions)
    expect(calls).toEqual(['open:https://cdn.example.com/v.mp4'])
    calls.length = 0
    activateRemoteVideo('inline', 'https://cdn.example.com/v.mp4', actions)
    expect(calls).toEqual(['approve:https://cdn.example.com/v.mp4'])
  })

  it('external mode never plans an inline load: nothing approves the URL, so no <video>', () => {
    const source = classifyVideoSrc('https://cdn.example.com/v.mp4')
    expect(planVideoLoad(source, null, true)).toEqual({ action: 'none' })
  })

  it('labels the button and notice for the browser', async () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={await i18nFor()}>
        <VideoBlockView spec={{ src: 'https://cdn.example.com/v.mp4' }} source={classifyVideoSrc('https://cdn.example.com/v.mp4')}
          url={null} error={null} captionId="cap" remoteMode="external" onLoadRemote={() => {}} />
      </I18nextProvider>,
    )
    expect(html).toContain('Open video from cdn.example.com in browser')
    expect(html).toContain('Opening it in your browser')
    expect(html).not.toContain('<video')
  })
})

describe('MarkdownVideoBlock', () => {
  it('shows a load button for https and renders no <video> or src before a click', async () => {
    const html = await render('https://tracker.example.com/v.mp4?id=victim')
    expect(html).toContain('Load video from tracker.example.com')
    expect(html).not.toContain('<video')
    expect(html).not.toContain('<source')
    expect(html).not.toMatch(/\ssrc=/)
  })

  it('wires the placeholder button to the load handler', () => {
    let loads = 0
    const tree = (RemoteVideoPlaceholder as any)({ loadLabel: 'Load', notice: 'n', onLoad: () => { loads++ } })
    const button = React.Children.toArray(tree.props.children).find((c: any) => c.type === 'button') as React.ReactElement<any>
    button.props.onClick()
    expect(loads).toBe(1)
  })

  it('rejects http with a message and renders no media element', async () => {
    const html = await render('http://example.com/v.mp4')
    expect(html).toContain('plain http')
    expect(html).not.toContain('<video')
    expect(html).not.toContain('Load video')
  })

  it.each(['javascript:alert(1)', 'data:video/mp4;base64,AAAA', 'file:///etc/passwd', 'blob:https://example.com/x'])(
    'rejects %s with a message and no media element', async (src) => {
      const html = await render(src)
      expect(html).toContain('not supported')
      expect(html).not.toContain('<video')
    })

  it('shows a loading state for a local path (the file reader runs in an effect, not in render)', async () => {
    const html = await render('/tmp/out.mp4')
    expect(html).toContain('Loading video')
    expect(html).not.toContain('<video')
  })

  it('uses the caption as the accessible name source and falls back to a translated name', async () => {
    const titled = await render('/tmp/out.mp4', { title: 'Sunset' })
    expect(titled).toContain('Sunset — out.mp4</figcaption>')
    expect(titled).toMatch(/<figcaption id="[^"]+"/)
    const untitled = await render('https://example.com/')
    expect(untitled).toContain('>Video</figcaption>')
  })

  it('reports an invalid block', async () => {
    const html = renderToStaticMarkup(<I18nextProvider i18n={await i18nFor()}><MarkdownVideoBlock code="{not json" /></I18nextProvider>)
    expect(html).toContain('Invalid video-preview block')
  })
})
