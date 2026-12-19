/**
 * MarkdownImageBlock - Renders ```image-preview code blocks as inline image previews.
 *
 * Loads image(s) from file(s) (via `src` or `items` field) using data URLs: a bounded preview for
 * inline display when the platform offers one (`onReadInlineImage`), the original in the lightbox.
 * Supports multiple items with a swipeable card stack preview.
 *
 * Expected JSON shapes:
 * Single item:
 * {
 *   "src": "/absolute/path/to/image.png",
 *   "title": "Optional title"
 * }
 *
 * Multiple items:
 * {
 *   "title": "Before/After",
 *   "items": [
 *     { "src": "/path/to/before.png", "label": "Before" },
 *     { "src": "/path/to/after.png", "label": "After" }
 *   ]
 * }
 */

import * as React from 'react'
import { Image as ImageIcon, ImageOff, Maximize2 } from 'lucide-react'
import { cn } from '../../lib/utils'
import { CodeBlock } from './CodeBlock'
import { ImagePreviewOverlay } from '../overlay/ImagePreviewOverlay'
import { usePlatform } from '../../context/PlatformContext'
import { ImageCardStack } from './ImageCardStack'
import {
  PreviewBlockAction,
  PreviewBlockError,
  PreviewBlockFrame,
  PreviewBlockHeader,
  PreviewBlockLoading,
} from './PreviewBlockChrome'
import { useTranslation } from 'react-i18next'
import { useNearViewport } from '../../lib/use-near-viewport'

interface PreviewItem {
  src: string
  label?: string
  ratio?: number
}

interface ImagePreviewSpec {
  src?: string
  title?: string
  items?: PreviewItem[]
}

class ImageBlockErrorBoundary extends React.Component<
  { children: React.ReactNode; fallback: React.ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false }
  static getDerivedStateFromError() { return { hasError: true } }
  componentDidCatch(error: Error) {
    console.warn('[MarkdownImageBlock] Render failed, falling back to CodeBlock:', error)
  }
  render() {
    if (this.state.hasError) return this.props.fallback
    return this.props.children
  }
}

export interface MarkdownImageBlockProps {
  code: string
  className?: string
  onCreateRegionAnnotation?: (region: { x: number; y: number; w: number; h: number; unit: 'pixel' | 'percent' }) => void
}

function detectImageRatio(src: string): Promise<number | null> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      if (!img.naturalWidth || !img.naturalHeight) {
        resolve(null)
        return
      }
      resolve(img.naturalWidth / img.naturalHeight)
    }
    img.onerror = () => resolve(null)
    img.src = src
  })
}

export function MarkdownImageBlock({ code, className, onCreateRegionAnnotation: _onCreateRegionAnnotation }: MarkdownImageBlockProps) {
  const { t } = useTranslation()
  const { onReadFileDataUrl, onReadInlineImage } = usePlatform()

  const spec = React.useMemo<ImagePreviewSpec | null>(() => {
    try {
      const raw = JSON.parse(code)
      if (raw.items && Array.isArray(raw.items) && raw.items.length > 0) {
        return raw as ImagePreviewSpec
      }
      if (raw.src && typeof raw.src === 'string') {
        return raw as ImagePreviewSpec
      }
      return null
    } catch {
      return null
    }
  }, [code])

  const items = React.useMemo<PreviewItem[]>(() => {
    if (!spec) return []
    if (spec.items && spec.items.length > 0) return spec.items
    if (spec.src) return [{ src: spec.src }]
    return []
  }, [spec])

  const [activeIndex, setActiveIndex] = React.useState(0)
  const [isFullscreen, setIsFullscreen] = React.useState(false)

  // Inline images are fetched once the block is near the viewport, not when it mounts
  const [stageRef, nearViewport] = useNearViewport<HTMLDivElement>()

  // Content cache: src path → image shown inline (a bounded preview when the platform has one)
  const [contentCache, setContentCache] = React.useState<Record<string, string>>({})
  // Full-size images for the lightbox, kept apart from the inline previews so the overlay
  // never shows (or caches) a reduced copy as if it were the original
  const fullSizeCache = React.useRef<Record<string, string>>({})
  // Ratio cache: src path → intrinsic width/height ratio
  const [ratioCache, setRatioCache] = React.useState<Record<string, number>>({})
  // Sources the platform declined to load inline (over its size cap). Shown as a placeholder; the
  // lightbox skips them too, because it would read the original into the renderer.
  const [tooLargeSrcs, setTooLargeSrcs] = React.useState<Record<string, true>>({})
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const activeItem = items[activeIndex]
  const safeActiveItem = activeItem ?? items[0]
  const activeDataUrl = safeActiveItem ? contentCache[safeActiveItem.src] : undefined
  const activeRatio = safeActiveItem ? (safeActiveItem.ratio ?? ratioCache[safeActiveItem.src]) : undefined
  const hasMultiple = items.length > 1

  React.useEffect(() => {
    if (!activeItem) {
      setActiveIndex(0)
      return
    }
    if (activeIndex > items.length - 1) {
      setActiveIndex(0)
    }
  }, [activeIndex, activeItem, items.length])

  React.useEffect(() => {
    if (!onReadFileDataUrl || items.length === 0 || !nearViewport) return

    const pendingItems = items.filter((item) => !contentCache[item.src] && !tooLargeSrcs[item.src])
    if (pendingItems.length === 0) {
      setError(null)
      return
    }

    let cancelled = false
    setLoading(true)
    setError(null)

    Promise.allSettled(
      pendingItems.map(async (item) => {
        const image = onReadInlineImage
          ? await onReadInlineImage(item.src)
          : { dataUrl: await onReadFileDataUrl(item.src), ratio: undefined, tooLarge: false }
        if (image.tooLarge) return { src: item.src, dataUrl: '', ratio: null, tooLarge: true }
        // A preview reports the source ratio; only a full-size read has to be decoded to learn it
        const ratio = image.ratio ?? await detectImageRatio(image.dataUrl)
        return { src: item.src, dataUrl: image.dataUrl, ratio, tooLarge: false }
      })
    )
      .then((results) => {
        if (cancelled) return

        const nextCache: Record<string, string> = {}
        const nextRatios: Record<string, number> = {}
        const nextTooLarge: Record<string, true> = {}
        let failedCount = 0

        for (const result of results) {
          if (result.status === 'fulfilled' && result.value.tooLarge) {
            nextTooLarge[result.value.src] = true
          } else if (result.status === 'fulfilled') {
            nextCache[result.value.src] = result.value.dataUrl
            if (result.value.ratio && Number.isFinite(result.value.ratio)) {
              nextRatios[result.value.src] = result.value.ratio
            }
          } else {
            failedCount += 1
          }
        }

        if (Object.keys(nextCache).length > 0) {
          setContentCache((prev) => ({ ...prev, ...nextCache }))
        }
        if (Object.keys(nextTooLarge).length > 0) {
          setTooLargeSrcs((prev) => ({ ...prev, ...nextTooLarge }))
        }
        if (Object.keys(nextRatios).length > 0) {
          setRatioCache((prev) => ({ ...prev, ...nextRatios }))
        }

        if (failedCount > 0) {
          setError(
            failedCount === pendingItems.length
              ? 'Failed to load image files'
              : `Failed to load ${failedCount} image${failedCount > 1 ? 's' : ''}`
          )
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [items, onReadFileDataUrl, onReadInlineImage, contentCache, tooLargeSrcs, nearViewport])

  // Lightbox: always the original file, never the inline preview
  const handleLoadDataUrl = React.useCallback(async (path: string) => {
    const cached = fullSizeCache.current[path]
    if (cached) return cached
    if (!onReadFileDataUrl) throw new Error('Cannot load image')
    const dataUrl = await onReadFileDataUrl(path)
    fullSizeCache.current[path] = dataUrl
    return dataUrl
  }, [onReadFileDataUrl])

  if (!spec || items.length === 0 || !onReadFileDataUrl) {
    return <CodeBlock code={code} language="json" mode="full" className={className} />
  }

  const stackItems = items.reduce<Array<{ src: string; label?: string; ratio?: number; alt: string }>>((acc, item, index) => {
    const dataUrl = contentCache[item.src]
    if (!dataUrl) return acc
    acc.push({
      src: dataUrl,
      label: item.label,
      ratio: item.ratio ?? ratioCache[item.src],
      alt: item.label || `Image ${index + 1}`,
    })
    return acc
  }, [])

  // The lightbox reads originals, so it only offers images that were not declined as too large
  const overlayItems = items.filter((item) => !tooLargeSrcs[item.src])
  const canFullscreen = overlayItems.length > 0 && !tooLargeSrcs[safeActiveItem?.src ?? '']
  const openFullscreen = () => { if (canFullscreen) setIsFullscreen(true) }
  const tooLargeCount = items.filter((item) => tooLargeSrcs[item.src]).length
  const activeTooLarge = !!safeActiveItem && !!tooLargeSrcs[safeActiveItem.src]
  const showTooLargePlaceholder = tooLargeCount > 0 && (hasMultiple ? stackItems.length === 0 : activeTooLarge)

  const fallback = <CodeBlock code={code} language="json" mode="full" className={className} />

  if (!safeActiveItem) {
    return fallback
  }

  return (
    <ImageBlockErrorBoundary fallback={fallback}>
      {/* overflow-visible: dragged stack cards may leave the well (the header has no fill of its
          own, so nothing needs clipping to the radius) */}
      <PreviewBlockFrame className={cn('overflow-visible', className)}>
        {/* Header: title · fullscreen */}
        <PreviewBlockHeader icon={<ImageIcon />} title={spec.title || t('preview.imagePreview')}>
          {canFullscreen && (
            <PreviewBlockAction
              aria-label={t('common.viewFullscreen')}
              icon={<Maximize2 />}
              onClick={openFullscreen}
            />
          )}
        </PreviewBlockHeader>

        {/* Fixed 320px stage: images and the card stack load into a box that never resizes */}
        <div ref={stageRef} className="relative flex h-[320px] items-center justify-center p-3">
          {hasMultiple && stackItems.length > 0 && (
            <ImageCardStack
              items={stackItems}
              currentIndex={activeIndex}
              onIndexChange={setActiveIndex}
              onTopCardTap={openFullscreen}
              className="max-w-full max-h-full"
            />
          )}

          {!hasMultiple && activeDataUrl && (
            <img
              src={activeDataUrl}
              alt={safeActiveItem?.label || safeActiveItem?.src.split('/').pop() || t('preview.imagePreview')}
              className="max-w-full max-h-full cursor-zoom-in rounded-sm object-contain"
              style={activeRatio ? { aspectRatio: activeRatio } : undefined}
              loading="lazy"
              decoding="async"
              draggable={false}
              onClick={openFullscreen}
            />
          )}

          {showTooLargePlaceholder && (
            <div role="status" className="flex min-w-0 flex-col items-center justify-center gap-1 px-3 py-6 text-label text-tertiary">
              <ImageOff aria-hidden className="size-5 shrink-0" />
              <span>
                {hasMultiple ? t('preview.imagesTooLarge', { count: tooLargeCount }) : t('preview.imageTooLarge')}
              </span>
              {!hasMultiple && (
                <span className="max-w-full truncate text-caption" title={safeActiveItem.src}>
                  {safeActiveItem.label || safeActiveItem.src.split('/').pop()}
                </span>
              )}
            </div>
          )}

          {hasMultiple && tooLargeCount > 0 && stackItems.length > 0 && (
            <span role="status" className="absolute bottom-1 left-0 right-0 truncate px-3 text-center text-caption text-tertiary">
              {t('preview.imagesTooLarge', { count: tooLargeCount })}
            </span>
          )}

          {loading && (!activeDataUrl || (hasMultiple && stackItems.length === 0)) && (
            <PreviewBlockLoading>{t('common.loading')}</PreviewBlockLoading>
          )}

          {!loading && error && !showTooLargePlaceholder && (!activeDataUrl || (hasMultiple && stackItems.length === 0)) && (
            <PreviewBlockError>{error}</PreviewBlockError>
          )}

        </div>
      </PreviewBlockFrame>

      <ImagePreviewOverlay
        isOpen={isFullscreen && canFullscreen}
        onClose={() => setIsFullscreen(false)}
        filePath={safeActiveItem.src}
        items={overlayItems}
        initialIndex={Math.max(0, overlayItems.findIndex((item) => item.src === safeActiveItem.src))}
        loadDataUrl={handleLoadDataUrl}
        title={spec.title}
      />
    </ImageBlockErrorBoundary>
  )
}
