import { writeFileSync } from 'node:fs'
import { writeFile, unlink, mkdir, readdir, stat } from 'fs/promises'
import { isAbsolute, join, resolve, dirname, extname, parse as parsePath } from 'path'
import { homedir } from 'os'
import { assertLocalReadPath } from '../file-access'
import { validatePathFormat } from '../../utils/path-validation'
import { randomUUID } from 'crypto'
import { RPC_CHANNELS, isPrivateSession, type FileAttachment, type ImagePreviewResult, type DirectoryListingResult, type SendMessageOptions } from '@craft-agent/shared/protocol'
import type { StoredAttachment } from '@craft-agent/core/types'
import { readFileAttachment, validateImageForClaudeAPI, IMAGE_LIMITS, MAX_FILE_SIZE } from '@craft-agent/shared/utils'
import { getSessionAttachmentsPath, validateSessionId } from '@craft-agent/shared/sessions'
import { CONFIG_DIR, DELEGATION_RECOVERY_DIRECTORY, DELEGATION_RECOVERY_FENCE, PRIVATE_CODEX_ADMISSION_DIRECTORY, resolveConfigDir } from '@craft-agent/shared/config/paths'
import { resolveThroughExistingAncestor } from '@craft-agent/shared/agent/core/protected-paths'
import { getWorkspaceByNameOrId } from '@craft-agent/shared/config'
import { resizeImageForAPI, inspectImageBuffer, isHeicMime, isHeicBuffer, decodeHeicToJpeg, thumbnailCache, buildImagePreview, clampImagePreviewSize, assertImagePixelsWithinLimit, assertDimensionsWithinLimit, readImageBytesWithinLimit, readBoundedFile, isImageTooLargeError, isImagePreviewUnsupportedError } from '@craft-agent/server-core/services'
import { sanitizeFilename, withValidatedFile, getWorkspaceAllowedDirs } from '@craft-agent/server-core/handlers'
import { MarkItDown } from 'markitdown-js'
import type { RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { recordPublicUpload } from './public-attachments'
import { logFileRead } from './file-read-log'
import { isSessionSidecarPath } from '../file-access'
import { requestClientOpenFileDialog } from '@craft-agent/server-core/transport'
import {
  assertCanSeeSession,
  assertPathReadable,
  canonicalPath,
  foldPath,
  isInsideAnyFolder,
  isPrivateLockedError,
  lockedFoldersFor,
  lockedPrivateSessionFolders,
  isPendingBranchPath,
  privateUnlocks as defaultPrivateUnlocks,
} from '../../sessions/private-access'

// Compare the reserved roots even before they exist, including their on-disk aliases.
function recoveryEnumerationGuard(): (path: string) => boolean {
  const roots = [...new Set([CONFIG_DIR, resolveConfigDir(), resolveConfigDir({})])]
    .flatMap(profile => [DELEGATION_RECOVERY_DIRECTORY, DELEGATION_RECOVERY_FENCE, PRIVATE_CODEX_ADMISSION_DIRECTORY].flatMap(entry => {
      const root = resolve(profile, entry)
      return [foldPath(root), foldPath(resolveThroughExistingAncestor(root))]
    }))
  return path => isInsideAnyFolder(foldPath(resolve(path)), roots)
    || isInsideAnyFolder(foldPath(resolveThroughExistingAncestor(path)), roots)
}

export async function renderFilePreview(file: import('@craft-agent/shared/agent/core/verified-read').VerifiedReadFile, size: number, imageProcessor: HandlerDeps['platform']['imageProcessor']): Promise<string> {
  return await thumbnailCache.get(file.path, `preview:${size}`, async () => {
    // Header only: refuse an over-cap image before decoding it. A file with a known image signature
    // whose size can't be read is refused too; unrecognised formats are refused.
    // Read once from the verified handle, never from the path again, and check those same bytes
    const source = await readImageBytesWithinLimit(file.handle)
    await assertImagePixelsWithinLimit(source)
    const processor = imageProcessor
    if (processor.metadataIsHeaderOnly) {
      // The header can understate (GIF frame past its screen): ask the decoder's own
      // size, which doesn't decode pixels here. Skipped where getMetadata would itself decode (Electron's
      // nativeImage): there the header gate above is the only protection.
      const meta = await processor.getMetadata(source)
      if (meta) assertDimensionsWithinLimit(meta)
    }
    const preview = await processor.process(source, {
      resize: { width: size, height: size },
      fit: 'inside',
      format: 'png',
    })
    return `data:image/png;base64,${preview.toString('base64')}`
  }, file.stats)
}

/** The file extension only: enough to debug a preview, with no path or file name in the log. */
function pathExtension(path: unknown): string {
  const ext = typeof path === 'string' ? extname(path).toLowerCase() : ''
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : ''
}

/**
 * What to log when a preview fails: only a simple error code and a safe extension.
 */
function describePreviewFailure(error: unknown, path: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  const detail = typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'unknown'
  return `${detail} (${pathExtension(path) || 'no extension'})`
}

const FILE_READ_MAX_BYTES = 64 * 1024 * 1024

async function safeThumbnail(source: Buffer, processor: HandlerDeps['platform']['imageProcessor']): Promise<Buffer> {
  if (source.length > FILE_READ_MAX_BYTES) throw new Error('Image is too large to preview')
  await assertImagePixelsWithinLimit(source)
  if (processor.metadataIsHeaderOnly) {
    const metadata = await processor.getMetadata(source)
    if (metadata) assertDimensionsWithinLimit(metadata)
  }
  return processor.process(source, { resize: { width: 200, height: 200 }, format: 'png' })
}

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.file.READ,
  RPC_CHANNELS.file.READ_DATA_URL,
  RPC_CHANNELS.file.READ_PREVIEW_DATA_URL,
  RPC_CHANNELS.file.READ_IMAGE_PREVIEW,
  RPC_CHANNELS.file.READ_BINARY,
  RPC_CHANNELS.file.OPEN_DIALOG,
  RPC_CHANNELS.file.READ_ATTACHMENT,
  RPC_CHANNELS.file.READ_USER_ATTACHMENT,
  RPC_CHANNELS.file.STORE_ATTACHMENT,
  RPC_CHANNELS.file.GENERATE_THUMBNAIL,
  RPC_CHANNELS.fs.SEARCH,
  RPC_CHANNELS.fs.LIST_DIRECTORY,
] as const

export function registerFilesHandlers(server: RpcServer, deps: HandlerDeps): void {
  const privateUnlocks = deps.privateUnlocks ?? defaultPrivateUnlocks
  /** PRIVATE_LOCKED when the path is inside a private session's folder this connection hasn't unlocked. */
  const guardPath = (ctx: { clientId: string }, path: string) =>
    assertPathReadable(ctx, path, deps.sessionManager, privateUnlocks)

  // Read a file (with path validation to prevent traversal attacks)
  server.handle(RPC_CHANNELS.file.READ, async (ctx, path: string) => {
    try {
      assertLocalReadPath(path)
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      return await withValidatedFile(path, getWorkspaceAllowedDirs(workspaceId),
        async ({ handle, stats }) => (await readBoundedFile(handle, FILE_READ_MAX_BYTES, Number(stats.size))).toString('utf-8'), target => guardPath(ctx, target))
    } catch (error) {
      if (isPrivateLockedError(error)) throw error
      const message = error instanceof Error ? error.message : 'Unknown error'
      // ENOENT is expected for optional config files (e.g. automations.json)
      if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        deps.platform.logger.debug('readFile: file not found')
      } else {
        deps.platform.logger.error('readFile error')
      }
      throw new Error(`Failed to read file: ${message}`)
    }
  })

  // Read an image file as a data URL for in-app image preview overlays.
  // Returns data:{mime};base64,{content} — used by ImagePreviewOverlay and markdown image blocks.
  server.handle(RPC_CHANNELS.file.READ_DATA_URL, async (ctx, path: string) => {
    try {
      assertLocalReadPath(path)
      const startedAt = performance.now()
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      const { buffer, safePath, checkMs } = await withValidatedFile(path, getWorkspaceAllowedDirs(workspaceId),
        async ({ handle, stats, path: safePath }) => {
          const checkMs = performance.now() - startedAt
          return { buffer: await readBoundedFile(handle, FILE_READ_MAX_BYTES, Number(stats.size)), safePath, checkMs }
        }, target => guardPath(ctx, target))
      const ext = safePath.split('.').pop()?.toLowerCase() ?? ''

      // Map previewable image extensions to MIME types.
      // HEIC/HEIF/TIFF are intentionally excluded — no Chromium codec, opened externally instead.
      const mimeMap: Record<string, string> = {
        png: 'image/png',
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        gif: 'image/gif',
        webp: 'image/webp',
        svg: 'image/svg+xml',
        bmp: 'image/bmp',
        ico: 'image/x-icon',
        avif: 'image/avif',
      }
      const mime = mimeMap[ext] || 'application/octet-stream'
      const base64 = buffer.toString('base64')
      const dataUrl = `data:${mime};base64,${base64}`
      logFileRead(deps.platform.logger, { rpc: 'readDataUrl', path: safePath, bytes: dataUrl.length, ms: performance.now() - startedAt, checkMs })
      return dataUrl
    } catch (error) {
      if (isPrivateLockedError(error)) throw error
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('readFileDataUrl error')
      throw new Error(`Failed to read file as data URL: ${message}`)
    }
  })

  // Read an image file as a small preview data URL for lightweight thumbnail rendering.
  // Returns a PNG data URL resized to fit within maxSize×maxSize.
  server.handle(RPC_CHANNELS.file.READ_PREVIEW_DATA_URL, async (ctx, path: string, maxSize = 64) => {
    try {
      assertLocalReadPath(path)
      const startedAt = performance.now()
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      const size = Number.isFinite(maxSize) ? Math.max(16, Math.min(256, Math.floor(maxSize))) : 64
      const { dataUrl, safePath, checkMs } = await withValidatedFile(path, getWorkspaceAllowedDirs(workspaceId), async file => {
        const checkMs = performance.now() - startedAt
        // Guarded above; the cache only skips re-decoding an unchanged file
        const dataUrl = await renderFilePreview(file, size, deps.platform.imageProcessor)
        return { dataUrl, safePath: file.path, checkMs }
      }, target => guardPath(ctx, target))
      logFileRead(deps.platform.logger, { rpc: `readPreviewDataUrl:${size}`, path: safePath, bytes: dataUrl.length, ms: performance.now() - startedAt, checkMs })
      return dataUrl
    } catch (error) {
      if (isPrivateLockedError(error) || isImageTooLargeError(error)) throw error
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('readFilePreviewDataUrl error:', describePreviewFailure(error, path))
      throw new Error(`Failed to read file preview: ${message}`)
    }
  })

  // Read an image as a bounded inline preview (default 720 px, clamped to 64-1280) for transcript
  // images. Unlike readPreviewDataUrl it keeps JPEG photos as JPEG and reports the source dimensions
  // so the renderer can reserve the aspect ratio; the encoding rule is in services/image-preview.ts.
  server.handle(RPC_CHANNELS.file.READ_IMAGE_PREVIEW, async (ctx, path: string, maxSize?: number): Promise<ImagePreviewResult> => {
    try {
      assertLocalReadPath(path)
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      const size = clampImagePreviewSize(maxSize)
      // Guarded; the cache only skips re-decoding an unchanged file. It holds the result as JSON.
      const json = await withValidatedFile(path, getWorkspaceAllowedDirs(workspaceId), file =>
        thumbnailCache.get(file.path, `inline:${size}`, async () =>
          JSON.stringify(await buildImagePreview(file.handle, size, deps.platform.imageProcessor)), file.stats),
        target => guardPath(ctx, target))
      return JSON.parse(json) as ImagePreviewResult
    } catch (error) {
      if (isPrivateLockedError(error)) throw error
      // Over the pixel cap: an expected refusal, rethrown with its code. Log the extension, never the path.
      if (isImagePreviewUnsupportedError(error)) throw error
      if (isImageTooLargeError(error)) {
        deps.platform.logger.warn('readImagePreview refused: IMAGE_TOO_LARGE', pathExtension(path))
        throw error
      }
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('readImagePreview error:', describePreviewFailure(error, path))
      throw new Error(`Failed to read image preview: ${message}`)
    }
  })

  // Read a file as raw binary (Uint8Array) for react-pdf.
  // The WS transport codec preserves Uint8Array payloads over JSON envelopes.
  server.handle(RPC_CHANNELS.file.READ_BINARY, async (ctx, path: string) => {
    try {
      assertLocalReadPath(path)
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      return await withValidatedFile(path, getWorkspaceAllowedDirs(workspaceId),
        async ({ handle, stats }) => new Uint8Array(await readBoundedFile(handle, FILE_READ_MAX_BYTES, Number(stats.size))), target => guardPath(ctx, target))
    } catch (error) {
      if (isPrivateLockedError(error)) throw error
      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('readFileBinary error')
      throw new Error(`Failed to read file as binary: ${message}`)
    }
  })

  // Open native file dialog for selecting files to attach (routed to client)
  server.handle(RPC_CHANNELS.file.OPEN_DIALOG, async (ctx) => {
    const result = await requestClientOpenFileDialog(server, ctx.clientId, {
      properties: ['openFile', 'multiSelections'],
      filters: [
        // Allow all files by default - the agent can figure out how to handle them
        { name: 'All Files', extensions: ['*'] },
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif'] },
        { name: 'Documents', extensions: ['pdf', 'docx', 'xlsx', 'pptx', 'doc', 'xls', 'ppt', 'txt', 'md', 'rtf'] },
        { name: 'Code', extensions: ['js', 'ts', 'tsx', 'jsx', 'py', 'json', 'css', 'html', 'xml', 'yaml', 'yml', 'sh', 'sql', 'go', 'rs', 'rb', 'php', 'java', 'c', 'cpp', 'h', 'swift', 'kt'] },
      ]
    })
    return result.canceled ? [] : result.filePaths
  })

  // Read file and return as FileAttachment with Quick Look thumbnail
  server.handle(RPC_CHANNELS.file.READ_ATTACHMENT, async (ctx, path: string) => {
    try {
      assertLocalReadPath(path)
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      return await withValidatedFile(path, getWorkspaceAllowedDirs(workspaceId), async file => {
        const contents = await readBoundedFile(file.handle, MAX_FILE_SIZE, Number(file.stats.size))
        const read = () => contents
        const attachment = readFileAttachment(file.path, { size: contents.length, read })
        if (!attachment) return null

        try {
          ;(attachment as { thumbnailBase64?: string }).thumbnailBase64 = await thumbnailCache.get(file.path, 'attachment:200', async () => {
            const thumbnail = await safeThumbnail(read(), deps.platform.imageProcessor)
            return thumbnail.toString('base64')
          }, file.stats)
        } catch (thumbError) {
          // Thumbnail generation failed (non-image file or corrupt) — icon fallback
          deps.platform.logger.info('Thumbnail generation failed (using fallback)')
        }
        return attachment
      }, target => guardPath(ctx, target))
    } catch (error) {
      if (isPrivateLockedError(error)) throw error
      deps.platform.logger.error('readFileAttachment error')
      return null
    }
  })

  // Read a user-attached file (bypasses workspace-dir validation).
  // Used only by renderer draft hydration: the path was written to drafts.json by a
  // previous user-initiated OS-picker / Finder-drag attach, so the path implies consent.
  // NOT exposed to agent code — no equivalent MCP tool. Kept separate from readFileAttachment
  // on purpose to preserve the agent-facing read's narrow trust boundary.
  server.handle(RPC_CHANNELS.file.READ_USER_ATTACHMENT, async (ctx, path: string) => {
    try {
      if (!path || typeof path !== 'string' || !isAbsolute(path)) return null
      assertLocalReadPath(path)
      await guardPath(ctx, path)
      // Drafts may sit anywhere, but their contents still come from a verified handle.
      return await withValidatedFile(path, null, async file => {
        const contents = await readBoundedFile(file.handle, MAX_FILE_SIZE, Number(file.stats.size))
        const read = () => contents
        const attachment = readFileAttachment(path, { size: contents.length, read })
        if (!attachment) return null
        try {
          const thumbBuffer = await safeThumbnail(read(), deps.platform.imageProcessor)
          ;(attachment as { thumbnailBase64?: string }).thumbnailBase64 = thumbBuffer.toString('base64')
        } catch {
          // Non-image or corrupt — icon fallback, same as readFileAttachment
        }
        return attachment
      }, target => guardPath(ctx, target))
    } catch (error) {
      deps.platform.logger.error('readUserAttachment error')
      return null
    }
  })

  // Generate thumbnail from base64 data (for drag-drop files where we don't have a path)
  server.handle(RPC_CHANNELS.file.GENERATE_THUMBNAIL, async (_ctx, base64: string, _mimeType: string): Promise<string | null> => {
    try {
      if (base64.length > Math.ceil(FILE_READ_MAX_BYTES / 3) * 4) return null
      const buffer = Buffer.from(base64, 'base64')
      const thumbBuffer = await safeThumbnail(buffer, deps.platform.imageProcessor)
      return thumbBuffer.toString('base64')
    } catch (error) {
      deps.platform.logger.info('generateThumbnail failed')
      return null
    }
  })

  // Store an attachment to disk and generate thumbnail/markdown conversion
  // This is the core of the persistent file attachment system
  server.handle(RPC_CHANNELS.file.STORE_ATTACHMENT, async (
    ctx, sessionId: string, attachment: FileAttachment, options?: Pick<SendMessageOptions, 'publicSessionOnly'>,
  ): Promise<StoredAttachment> => {
    // Track files we've written for cleanup on error
    const filesToCleanup: string[] = []

    try {
      // Reject empty files early
      if (attachment.size === 0) {
        throw new Error('Cannot attach empty file')
      }

      // Get workspace slug from the calling window
      const workspaceId = ctx.workspaceId ?? deps.windowManager?.getWorkspaceForWindow(ctx.webContentsId!)
      if (!workspaceId) {
        throw new Error('Cannot determine workspace for attachment storage')
      }
      const workspace = getWorkspaceByNameOrId(workspaceId)
      if (!workspace) {
        throw new Error(`Workspace not found: ${workspaceId}`)
      }
      const workspaceRootPath = workspace.rootPath

      // SECURITY: Validate sessionId to prevent path traversal attacks
      // This must happen before using sessionId in any file path operations
      validateSessionId(sessionId)
      // Attaching to a private session needs Private unlocked on this connection.
      const authorizePublicAttachment = () => {
        const session = deps.sessionManager.getSessionSnapshot(sessionId)
        if (!session || session.workspaceId !== workspace.id || isPrivateSession(session)) {
          throw new Error('Session not available.')
        }
      }
      const publicOnly = options?.publicSessionOnly === true
      if (publicOnly) authorizePublicAttachment()
      else assertCanSeeSession(ctx, deps.sessionManager.getSessionSnapshot(sessionId), privateUnlocks)

      const writeAttachmentFile = async (path: string, data: string | Buffer): Promise<void> => {
        if (publicOnly) {
          // Keep the visibility check and the disk write in the same turn.
          // Image inspection, resizing and thumbnail generation can all yield.
          authorizePublicAttachment()
          filesToCleanup.push(path)
          writeFileSync(path, data)
        } else {
          await writeFile(path, data)
          filesToCleanup.push(path)
        }
      }

      // Create attachments directory if it doesn't exist
      const attachmentsDir = getSessionAttachmentsPath(workspaceRootPath, sessionId)
      await mkdir(attachmentsDir, { recursive: true })

      // Generate unique ID for this attachment
      const id = randomUUID()
      const safeName = sanitizeFilename(attachment.name)
      let storedFileName = `${id}_${safeName}`
      let storedPath = join(attachmentsDir, storedFileName)

      // Track if image was resized (for return value)
      let wasResized = false
      let finalSize = attachment.size
      let resizedBase64: string | undefined
      // May change below: HEIC/HEIF is transcoded to JPEG (nothing downstream can read HEIC).
      let finalMimeType = attachment.mimeType
      let finalBytes: Buffer

      // 1. Save the file (with image validation and resizing)
      if (attachment.base64) {
        // Images, PDFs, Office files - decode from base64
        let decoded: Buffer = Buffer.from(attachment.base64, 'base64')
        // Validate decoded size matches expected (allow small variance for encoding overhead)
        if (Math.abs(decoded.length - attachment.size) > 100) {
          throw new Error(`Attachment corrupted: size mismatch (expected ${attachment.size}, got ${decoded.length})`)
        }

        // For images: validate and resize if needed for Claude API compatibility
        if (attachment.type === 'image') {
          // HEIC conversion is the existing ingestion path, before thumbnail processing.
          if (isHeicMime(attachment.mimeType) || isHeicBuffer(decoded)) {
            decoded = await decodeHeicToJpeg(decoded)
            finalMimeType = 'image/jpeg'
            finalSize = decoded.length
            resizedBase64 = decoded.toString('base64')
            const jpegName = `${safeName.replace(/\.[^.]+$/, '')}.jpg`
            storedFileName = `${id}_${jpegName}`
            storedPath = join(attachmentsDir, storedFileName)
          }
          let safeToInspect = false
          try {
            if (decoded.length > FILE_READ_MAX_BYTES) throw new Error('Image is too large')
            await assertImagePixelsWithinLimit(decoded)
            if (deps.platform.imageProcessor.metadataIsHeaderOnly) {
              const metadata = await deps.platform.imageProcessor.getMetadata(decoded)
              if (metadata) assertDimensionsWithinLimit(metadata)
            }
            safeToInspect = true
          } catch {
            // Keep the original attachment, without asking a decoder to inspect unsafe bytes.
          }
          if (safeToInspect) {
            const imageInspection = await inspectImageBuffer(decoded, deps.platform.imageProcessor)
            const imageSize = imageInspection.status === 'ok'
              ? { width: imageInspection.width, height: imageInspection.height }
              : null

            // Determine if we should resize
            let shouldResize = false
            let targetSize: { width: number; height: number } | undefined

            if (imageInspection.status === 'processor_unavailable') {
              deps.platform.logger.warn('Image processing unavailable while validating attachment')
              if (decoded.length > IMAGE_LIMITS.MAX_SIZE) {
                throw new Error('Image processing is unavailable, so oversized images cannot be validated or resized automatically. Please attach a smaller image.')
              }
            } else if (imageInspection.status === 'invalid_image') {
              throw new Error(imageInspection.error?.message || 'Invalid or unsupported image file')
            } else {
              // Validate image for Claude API
              const validation = validateImageForClaudeAPI(decoded.length, imageSize!.width, imageSize!.height)

              shouldResize = validation.needsResize ?? false
              targetSize = validation.suggestedSize

              if (!validation.valid && validation.errorCode === 'dimension_exceeded') {
                // Image exceeds 8000px limit - calculate resize to fit within limits
                const maxDim = IMAGE_LIMITS.MAX_DIMENSION
                const scale = Math.min(maxDim / imageSize!.width, maxDim / imageSize!.height)
                targetSize = {
                  width: Math.floor(imageSize!.width * scale),
                  height: Math.floor(imageSize!.height * scale),
                }
                shouldResize = true
                deps.platform.logger.info(`Image exceeds ${maxDim}px limit (${imageSize!.width}x${imageSize!.height}), will resize to ${targetSize.width}x${targetSize.height}`)
              } else if (!validation.valid && validation.errorCode === 'size_exceeded') {
                // File >5MB — try resize+compress instead of rejecting
                shouldResize = true
                deps.platform.logger.info(`Image exceeds 5MB (${(decoded.length / 1024 / 1024).toFixed(1)}MB), will attempt resize`)
              } else if (!validation.valid) {
                throw new Error(validation.error)
              }
            }

            // If resize is needed (either recommended or required), do it now
            if (shouldResize) {
              const isPhoto = finalMimeType === 'image/jpeg'

              if (targetSize) {
                // Dimension-exceeded: resize to specific target dimensions
                deps.platform.logger.info(`Resizing image from ${imageSize!.width}x${imageSize!.height} to ${targetSize.width}x${targetSize.height}`)
                try {
                  decoded = await deps.platform.imageProcessor.process(decoded, {
                    resize: { width: targetSize.width, height: targetSize.height },
                    format: isPhoto ? 'jpeg' : 'png',
                    quality: isPhoto ? IMAGE_LIMITS.JPEG_QUALITY_HIGH : undefined,
                  })
                  wasResized = true
                  finalSize = decoded.length

                  // Re-validate final size after resize
                  if (decoded.length > IMAGE_LIMITS.MAX_SIZE) {
                    decoded = await deps.platform.imageProcessor.process(decoded, { format: 'jpeg', quality: IMAGE_LIMITS.JPEG_QUALITY_FALLBACK })
                    finalSize = decoded.length
                    if (decoded.length > IMAGE_LIMITS.MAX_SIZE) {
                      throw new Error(`Image still too large after resize (${(decoded.length / 1024 / 1024).toFixed(1)}MB). Please use a smaller image.`)
                    }
                  }
                } catch (resizeError) {
                  deps.platform.logger.error('Image resize failed')
                  const reason = resizeError instanceof Error ? resizeError.message : String(resizeError)
                  throw new Error(`Image too large (${imageSize!.width}x${imageSize!.height}) and automatic resize failed: ${reason}. Please manually resize it before attaching.`)
                }
              } else {
                // Size-exceeded or optimal resize — use shared utility for full pipeline
                const result = await resizeImageForAPI(decoded, { isPhoto })
                if (!result) {
                  throw new Error(`Image too large (${(decoded.length / 1024 / 1024).toFixed(1)}MB) and could not be compressed enough. Please use a smaller image.`)
                }
                decoded = result.buffer
                wasResized = true
                finalSize = decoded.length
              }

              deps.platform.logger.info(`Image resized: ${attachment.size} -> ${finalSize} bytes (${Math.round((1 - finalSize / attachment.size) * 100)}% reduction)`)

              // Store resized base64 to return to renderer
              // This is used when sending to Claude API instead of original large base64
              resizedBase64 = decoded.toString('base64')
            }
          }
        }

        finalBytes = decoded
        await writeAttachmentFile(storedPath, decoded)
      } else if (attachment.text) {
        // Text files - save as UTF-8
        finalBytes = Buffer.from(attachment.text, 'utf8')
        await writeAttachmentFile(storedPath, finalBytes)
      } else {
        throw new Error('Attachment has no content (neither base64 nor text)')
      }

      // 2. Generate thumbnail (images only — PDFs/Office get icon fallback)
      let thumbnailPath: string | undefined
      let thumbnailBase64: string | undefined
      const thumbFileName = `${id}_thumb.png`
      const thumbPath = join(attachmentsDir, thumbFileName)
      try {
        const pngBuffer = await safeThumbnail(finalBytes, deps.platform.imageProcessor)
        await writeAttachmentFile(thumbPath, pngBuffer)
        thumbnailPath = thumbPath
        thumbnailBase64 = pngBuffer.toString('base64')
      } catch (thumbError) {
        // Thumbnail generation failed (non-image or corrupt) — icon fallback
        deps.platform.logger.info('Thumbnail generation failed (using fallback)')
      }

      // 3. Convert Office files to markdown (for sending to Claude)
      // This is required for Office files - Claude can't read raw Office binary
      let markdownPath: string | undefined
      if (attachment.type === 'office') {
        const mdFileName = `${id}_${safeName}.md`
        const mdPath = join(attachmentsDir, mdFileName)
        try {
          const markitdown = new MarkItDown()
          const result = await markitdown.convert(storedPath)
          if (!result || !result.textContent) {
            throw new Error('Conversion returned empty result')
          }
          await writeAttachmentFile(mdPath, result.textContent)
          markdownPath = mdPath
          deps.platform.logger.info('Converted Office file to markdown')
        } catch (convertError) {
          // Conversion failed - throw so user knows the file can't be processed
          // Claude can't read raw Office binary, so a failed conversion = unusable file
          const errorMsg = convertError instanceof Error ? convertError.message : String(convertError)
          deps.platform.logger.error('Office to markdown conversion failed')
          throw new Error(`Failed to convert "${attachment.name}" to readable format: ${errorMsg}`)
        }
      }

      if (publicOnly) {
        authorizePublicAttachment()
        recordPublicUpload(deps.sessionManager, ctx.clientId, sessionId, id, filesToCleanup, message => deps.platform.logger.warn(message))
      }

      // Return StoredAttachment metadata
      // Include wasResized flag so UI can show notification
      // Include resizedBase64 so renderer uses the resized/normalized image for Claude API
      return {
        id,
        type: attachment.type,
        name: attachment.name,
        mimeType: finalMimeType, // May differ from input (HEIC/HEIF normalized to JPEG)
        size: finalSize, // Use final size (may differ if resized)
        originalSize: wasResized ? attachment.size : undefined, // Track original if resized
        storedPath,
        thumbnailPath,
        thumbnailBase64,
        markdownPath,
        wasResized,
        resizedBase64, // Set when image was resized or format-normalized (HEIC→JPEG); used for Claude API
      }
    } catch (error) {
      // Clean up any files we've written before the error
      if (filesToCleanup.length > 0) {
        deps.platform.logger.info(`Cleaning up ${filesToCleanup.length} orphaned file(s) after storage error`)
        await Promise.all(filesToCleanup.map(f => unlink(f).catch(() => {})))
      }

      const message = error instanceof Error ? error.message : 'Unknown error'
      deps.platform.logger.error('storeAttachment error')
      throw new Error(`Failed to store attachment: ${message}`)
    }
  })

  // Filesystem search for @ mention file selection.
  // Parallel BFS walk that skips ignored directories BEFORE entering them,
  // avoiding reading node_modules/etc. contents entirely. Uses withFileTypes
  // to get entry types without separate stat calls.
  server.handle(RPC_CHANNELS.fs.SEARCH, async (ctx, basePath: string, query: string) => {
    if (typeof basePath !== 'string' || !basePath) return []
    let isRecoveryPath = recoveryEnumerationGuard()
    if (isRecoveryPath(basePath)) return []
    const MAX_RESULTS = 50
    // Never list (or walk into) private session folders this connection hasn't unlocked
    let lockedFolders = await lockedFoldersFor(ctx, deps.sessionManager, privateUnlocks)
    const refreshPublished = () => { lockedFolders = lockedFolders.concat(lockedPrivateSessionFolders(ctx, deps.sessionManager.getSessions(), privateUnlocks)) }
    refreshPublished()
    const canonicalBase = typeof basePath === 'string' && basePath ? canonicalPath(basePath) : ''
    const isLocked = (relativePath: string) =>
      isPendingBranchPath(join(basePath, relativePath), deps.sessionManager) ||
      (lockedFolders.length > 0 && isInsideAnyFolder(foldPath(join(canonicalBase, relativePath)), lockedFolders))
    if (isLocked('')) return []

    // Directories to never recurse into
    const SKIP_DIRS = new Set([
      'node_modules', '.git', '.svn', '.hg', 'dist', 'build',
      '.next', '.nuxt', '.cache', '__pycache__', 'vendor',
      '.idea', '.vscode', 'coverage', '.nyc_output', '.turbo', 'out',
    ])

    const lowerQuery = query.toLowerCase()
    const results: Array<{ name: string; path: string; type: 'file' | 'directory'; relativePath: string }> = []

    try {
      // BFS queue: each entry is a relative path prefix ('' for root)
      let queue = ['']

      while (queue.length > 0 && results.length < MAX_RESULTS) {
        lockedFolders = await lockedFoldersFor(ctx, deps.sessionManager, privateUnlocks)
        refreshPublished()
        isRecoveryPath = recoveryEnumerationGuard()
        // Process current level: read all directories in parallel
        const nextQueue: string[] = []

        const dirResults = await Promise.all(
          queue.map(async (relDir) => {
            const absDir = relDir ? join(basePath, relDir) : basePath
            if (isLocked(relDir) || isRecoveryPath(absDir)) return { relDir, entries: [] as import('fs').Dirent[] }
            try {
              return { relDir, entries: await readdir(absDir, { withFileTypes: true }) }
            } catch {
              // Skip dirs we can't read (permissions, broken symlinks, etc.)
              return { relDir, entries: [] as import('fs').Dirent[] }
            }
          })
        )

        lockedFolders = await lockedFoldersFor(ctx, deps.sessionManager, privateUnlocks)
        refreshPublished()
        isRecoveryPath = recoveryEnumerationGuard()
        for (const { relDir, entries } of dirResults) {
          if (isRecoveryPath(relDir ? join(basePath, relDir) : basePath)) continue
          if (results.length >= MAX_RESULTS) break

          for (const entry of entries) {
            if (results.length >= MAX_RESULTS) break

            const name = entry.name
            // Skip hidden files/dirs and ignored directories
            if (name.startsWith('.') || SKIP_DIRS.has(name)) continue

            const relativePath = relDir ? `${relDir}/${name}` : name
            if (isLocked(relativePath) || isSessionSidecarPath(join(basePath, relativePath))) continue
            const isDir = entry.isDirectory()

            // Queue subdirectories for next BFS level
            if (isDir) {
              nextQueue.push(relativePath)
            }

            // Check if name or path matches the query
            const lowerName = name.toLowerCase()
            const lowerRelative = relativePath.toLowerCase()
            const path = join(basePath, relativePath)
            if ((lowerName.includes(lowerQuery) || lowerRelative.includes(lowerQuery)) && !isRecoveryPath(path)) {
              results.push({
                name,
                path,
                type: isDir ? 'directory' : 'file',
                relativePath,
              })
            }
          }
        }

        queue = nextQueue
      }

      // Sort: directories first, then by name length (shorter = better match)
      results.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
        return a.name.length - b.name.length
      })

      lockedFolders = await lockedFoldersFor(ctx, deps.sessionManager, privateUnlocks)
      refreshPublished()
      isRecoveryPath = recoveryEnumerationGuard()
      if (isLocked('') || isRecoveryPath(basePath)) return []
      return results.filter(result => !isLocked(result.relativePath) && !isRecoveryPath(result.path))
    } catch {
      deps.platform.logger.error('[FS_SEARCH] error')
      return []
    }
  })

  // List directories in a given path (for remote directory browsing).
  // Returns only directories (not files) — this is a folder picker.
  server.handle(RPC_CHANNELS.fs.LIST_DIRECTORY, async (ctx, dirPath: string) => {
    // Resolve ~ to server's home directory (thin clients don't know the server's home)
    if (dirPath === '~' || dirPath.startsWith('~/')) {
      dirPath = dirPath === '~' ? homedir() : join(homedir(), dirPath.slice(2))
    }

    // Reject cross-platform and relative paths before resolve() can concatenate with cwd
    const pathCheck = validatePathFormat(dirPath)
    if (!pathCheck.valid) {
      throw new Error(pathCheck.reason!)
    }

    // Normalize (collapses .. segments, trailing slashes, etc.)
    const resolved = resolve(dirPath)
    let isRecoveryPath = recoveryEnumerationGuard()
    if (isRecoveryPath(resolved)) throw new Error('Directory is unavailable')
    await guardPath(ctx, resolved)

    // A task directory's name is derived from its title, so omit locked entries too.
    let lockedFolders = await lockedFoldersFor(ctx, deps.sessionManager, privateUnlocks)
    isRecoveryPath = recoveryEnumerationGuard()
    if (isRecoveryPath(resolved)) throw new Error('Directory is unavailable')
    const raw = await readdir(resolved, { withFileTypes: true })

    isRecoveryPath = recoveryEnumerationGuard()
    if (isRecoveryPath(resolved)) throw new Error('Directory is unavailable')
    const entries: Array<{ name: string; path: string; isSymlink: boolean }> = []
    for (const entry of raw) {
      const fullPath = join(resolved, entry.name)
      const isSymlink = entry.isSymbolicLink()
      if (isRecoveryPath(fullPath)) continue
      if (isSessionSidecarPath(fullPath) || (isSymlink && isSessionSidecarPath(canonicalPath(fullPath)))) continue
      if (isPendingBranchPath(fullPath, deps.sessionManager) || (lockedFolders.length && isInsideAnyFolder(canonicalPath(fullPath), lockedFolders))) continue

      if (entry.isDirectory()) {
        entries.push({ name: entry.name, path: fullPath, isSymlink: false })
      } else if (isSymlink) {
        // Follow symlink — check if target is a directory
        try {
          const target = await stat(fullPath)
          if (target.isDirectory()) {
            entries.push({ name: entry.name, path: fullPath, isSymlink: true })
          }
        } catch {
          // Broken symlink — skip silently
        }
      }
    }

    await guardPath(ctx, resolved)
    lockedFolders = await lockedFoldersFor(ctx, deps.sessionManager, privateUnlocks)
    lockedFolders.push(...lockedPrivateSessionFolders(ctx, deps.sessionManager.getSessions(), privateUnlocks))
    isRecoveryPath = recoveryEnumerationGuard()
    if (isRecoveryPath(resolved) || isPendingBranchPath(resolved, deps.sessionManager) || isInsideAnyFolder(canonicalPath(resolved), lockedFolders)) throw new Error('Directory is unavailable')
    // Directory entries and symlink targets can change while enumeration yields.
    for (let i = entries.length - 1; i >= 0; i--) {
      if (isRecoveryPath(entries[i]!.path) || isPendingBranchPath(entries[i]!.path, deps.sessionManager) || isInsideAnyFolder(canonicalPath(entries[i]!.path), lockedFolders)) entries.splice(i, 1)
    }
    // Sort alphabetically (case-insensitive), cap at 500
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
    const totalEntries = entries.length
    const truncated = totalEntries > 500
    if (truncated) entries.length = 500

    // Compute parent path
    const parentPath = resolved === parsePath(resolved).root ? null : dirname(resolved)

    // Compute breadcrumbs server-side
    const breadcrumbs: Array<{ name: string; path: string }> = []
    let current = resolved
    while (true) {
      const parsed = parsePath(current)
      const name = parsed.base || parsed.root
      breadcrumbs.unshift({ name, path: current })
      if (current === parsed.root) break
      current = dirname(current)
    }

    return {
      currentPath: resolved,
      parentPath,
      breadcrumbs,
      platform: process.platform as DirectoryListingResult['platform'],
      truncated,
      totalEntries,
      entries,
    } satisfies DirectoryListingResult
  })
}
