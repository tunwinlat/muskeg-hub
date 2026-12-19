/**
 * MarkdownVideoBlock - Renders ```video-preview code blocks as an inline video player.
 *
 *   ```video-preview
 *   { "src": "/absolute/path/to/video.mp4", "title": "Generated video" }
 *   ```
 *
 * Source policy (a block is untrusted: the agent can be steered by fetched content to emit any `src`):
 *  - Local paths are read as binary through the platform callback, which validates the path (works in
 *    the web UI), and played from a blob URL.
 *  - `https:` links never load by themselves. The block shows a "Load video from <host>" button and
 *    only then hands the URL to <video>, so merely rendering a message makes no request to a remote host.
 *    Where the host can't play remote media inline (the desktop CSP), the button opens the URL in the
 *    system browser instead (`playRemoteMediaInline: false` + `onOpenUrl`).
 *  - `http:` and every other scheme (javascript:, data:, file:, blob:, ...) are rejected with a message.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { usePlatform } from '../../context/PlatformContext'
import { cn } from '../../lib/utils'

interface VideoSpec {
  src: string
  title?: string
}

const VIDEO_TYPES: Record<string, string> = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
}

function parseSpec(code: string): VideoSpec | null {
  try {
    const parsed = JSON.parse(code)
    if (parsed && typeof parsed.src === 'string' && parsed.src.trim()) {
      return { src: parsed.src.trim(), title: typeof parsed.title === 'string' ? parsed.title : undefined }
    }
  } catch { /* invalid JSON */ }
  return null
}

export type VideoSrcKind =
  | { kind: 'local'; path: string }
  | { kind: 'remote'; url: string; host: string }
  | { kind: 'rejected'; reason: 'insecure' | 'scheme' }

/** A Windows drive path (`C:\\x`, `C:/x`) is a local path, not a URL scheme. */
const WINDOWS_DRIVE = /^[a-z]:[\\/]/i
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i
/** Two leading slashes of either kind: protocol-relative (`//host`), UNC (`\\host\share`), mixed (`/\host`, `\/host`) and device paths (`\\?\`, `\\.\`). */
const NETWORK_OR_DEVICE_PREFIX = /^[\\/]{2}/

/**
 * Decide what a `src` is. Only https links are remote; only scheme-less paths are local.
 * Anything else, including `http:`, protocol-relative or UNC paths (`//host/x`, `\\host\share\x`,
 * which a Windows file reader would resolve over the network), Windows device paths, and
 * `file:`/`data:`/`blob:`/`javascript:`, is rejected so it can never reach a `<video>` element or the
 * file reader.
 */
export function classifyVideoSrc(src: string): VideoSrcKind {
  const value = src.trim()
  if (/^https:\/\//i.test(value)) {
    try {
      const url = new URL(value)
      if (url.protocol === 'https:' && url.hostname && !url.username && !url.password) {
        return { kind: 'remote', url: url.href, host: url.host }
      }
    } catch { /* fall through */ }
    return { kind: 'rejected', reason: 'scheme' }
  }
  if (/^http:/i.test(value)) return { kind: 'rejected', reason: 'insecure' }
  if (NETWORK_OR_DEVICE_PREFIX.test(value)) return { kind: 'rejected', reason: 'scheme' }
  if (URL_SCHEME.test(value) && !WINDOWS_DRIVE.test(value)) return { kind: 'rejected', reason: 'scheme' }
  return { kind: 'local', path: value }
}

export type VideoLoadPlan =
  /** Nothing to load: a rejected source, or a remote one waiting for the click. */
  | { action: 'none' }
  | { action: 'play-remote'; url: string }
  | { action: 'read-local'; path: string }
  /** A local path but the platform has no file reader. */
  | { action: 'unavailable' }

/**
 * What the block may fetch right now. A remote URL is only played once `approvedUrl` is that exact
 * URL (the user pressed the button); rendering alone never plans a load. Only local paths are read.
 */
export function planVideoLoad(source: VideoSrcKind, approvedUrl: string | null, canReadLocal: boolean): VideoLoadPlan {
  switch (source.kind) {
    case 'rejected': return { action: 'none' }
    case 'remote': return approvedUrl === source.url ? { action: 'play-remote', url: source.url } : { action: 'none' }
    case 'local': return canReadLocal ? { action: 'read-local', path: source.path } : { action: 'unavailable' }
  }
}

export type RemoteVideoMode = 'inline' | 'external'

/**
 * Where a remote video goes after the click. Inline unless the host says it can't play remote media
 * (the desktop CSP) and offers a way to open the URL in the system browser.
 */
export function remoteVideoMode(platform: { playRemoteMediaInline?: boolean; onOpenUrl?: unknown }): RemoteVideoMode {
  return platform.playRemoteMediaInline === false && typeof platform.onOpenUrl === 'function' ? 'external' : 'inline'
}

/** The click on a remote video: approve it for inline playback, or hand the URL to the system browser. */
export function activateRemoteVideo(
  mode: RemoteVideoMode,
  url: string,
  actions: { approve: (url: string) => void; openUrl?: (url: string) => void },
): void {
  if (mode === 'external') actions.openUrl?.(url)
  else actions.approve(url)
}

/** Placeholder for a remote video: nothing is fetched until the user presses the button. */
export function RemoteVideoPlaceholder({ loadLabel, notice, url, onLoad }: { loadLabel: string; notice: string; url: string; onLoad: () => void }) {
  return (
    <div className="flex aspect-video w-full flex-col items-center justify-center gap-2 rounded-md bg-fill-hover p-3 text-center">
      <button
        type="button"
        onClick={onLoad}
        className="rounded-md bg-background px-3 py-1.5 text-label font-medium text-foreground shadow-minimal hover:bg-fill-pressed"
      >
        {loadLabel}
      </button>
      <p className="text-label-sm text-tertiary">{notice}</p>
      {/* The whole URL, query string included, so it can be read before clicking. Clamped visually; the full text stays in the DOM. */}
      <p className="line-clamp-2 max-w-full break-all font-mono text-label-sm text-secondary" title={url}>{url}</p>
    </div>
  )
}

interface VideoBlockViewProps {
  spec: VideoSpec
  source: VideoSrcKind
  /** The URL to play, once there is one (a blob URL for a local file, the https URL after the click). */
  url: string | null
  error: string | null
  captionId: string
  /** What the button does: load inline, or open the system browser. */
  remoteMode?: RemoteVideoMode
  onLoadRemote: (url: string) => void
  className?: string
}

/** What the block shows for a given state. No hooks besides translation, so tests can render each state. */
export function VideoBlockView({ spec, source, url, error, captionId, remoteMode = 'inline', onLoadRemote, className }: VideoBlockViewProps) {
  const { t } = useTranslation()
  const rejected = source.kind === 'rejected'
    ? t(source.reason === 'insecure' ? 'media.video.insecure' : 'media.video.unsupportedScheme')
    : null

  return (
    <figure className={cn('flex flex-col gap-1.5', className)}>
      {rejected ? (
        <div role="alert" className="rounded-md bg-destructive-tint p-3 text-label text-destructive">{rejected}</div>
      ) : error ? (
        <div role="alert" className="rounded-md bg-destructive-tint p-3 text-label text-destructive">{error}</div>
      ) : url ? (
        <video
          src={url}
          controls
          playsInline
          preload="metadata"
          aria-labelledby={captionId}
          className="max-h-[480px] w-full rounded-md bg-black object-contain"
        />
      ) : source.kind === 'remote' ? (
        <RemoteVideoPlaceholder
          loadLabel={t(remoteMode === 'external' ? 'media.video.openRemote' : 'media.video.loadRemote', { host: source.host })}
          notice={t(remoteMode === 'external' ? 'media.video.openRemoteNotice' : 'media.video.remoteNotice', { host: source.host })}
          url={source.url}
          onLoad={() => onLoadRemote(source.url)}
        />
      ) : (
        <div className="flex aspect-video w-full items-center justify-center rounded-md bg-fill-hover text-label text-tertiary">
          {t('media.video.loading')}
        </div>
      )}
      <figcaption id={captionId} className="truncate text-label text-tertiary" title={spec.src}>
        {spec.title
          ? `${spec.title} — ${spec.src.split('/').pop()}`
          : spec.src.split('/').pop() || t('media.video.fallbackName')}
      </figcaption>
    </figure>
  )
}

export function MarkdownVideoBlock({ code, className }: { code: string; className?: string }) {
  const { t } = useTranslation()
  const platform = usePlatform()
  const { onReadFileBinary, onOpenUrl } = platform
  const remoteMode = remoteVideoMode(platform)
  const spec = React.useMemo(() => parseSpec(code), [code])
  const source = React.useMemo(() => (spec ? classifyVideoSrc(spec.src) : null), [spec])
  const [localUrl, setLocalUrl] = React.useState<string | null>(null)
  const [localError, setLocalError] = React.useState<string | null>(null)
  // The remote URL the user chose to load. A different src needs its own click.
  const [approvedUrl, setApprovedUrl] = React.useState<string | null>(null)
  const captionId = React.useId()

  const plan = React.useMemo(
    () => (source ? planVideoLoad(source, approvedUrl, !!onReadFileBinary) : ({ action: 'none' } as const)),
    [source, approvedUrl, onReadFileBinary],
  )
  const localPath = plan.action === 'read-local' ? plan.path : null

  React.useEffect(() => {
    setLocalUrl(null)
    setLocalError(null)
    if (localPath === null || !onReadFileBinary) return
    let objectUrl: string | null = null
    let cancelled = false
    onReadFileBinary(localPath).then(bytes => {
      if (cancelled) return
      const ext = localPath.split('.').pop()?.toLowerCase() ?? 'mp4'
      objectUrl = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: VIDEO_TYPES[ext] ?? 'video/mp4' }))
      setLocalUrl(objectUrl)
    }).catch(err => {
      if (!cancelled) setLocalError(err instanceof Error ? err.message : t('media.video.loadFailed'))
    })
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [localPath, onReadFileBinary, t])

  if (!spec || !source) {
    return <pre className={cn('text-label text-destructive', className)}>{t('media.video.invalid')}</pre>
  }

  return (
    <VideoBlockView
      spec={spec}
      source={source}
      url={plan.action === 'play-remote' ? plan.url : localUrl}
      error={plan.action === 'unavailable' ? t('media.video.unavailable') : localError}
      captionId={captionId}
      remoteMode={remoteMode}
      onLoadRemote={(url) => activateRemoteVideo(remoteMode, url, { approve: setApprovedUrl, openUrl: onOpenUrl })}
      className={className}
    />
  )
}
