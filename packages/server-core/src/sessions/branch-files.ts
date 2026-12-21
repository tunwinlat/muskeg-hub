import { lstat, mkdir, open, readlink, type FileHandle } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { withVerifiedReadFile } from '@craft-agent/shared/agent/core/verified-read'
import type { StoredMessage } from '@craft-agent/core/types'
import { unified } from 'unified'
import remarkParse from 'remark-parse'

const markdownParser = unified().use(remarkParse)

/** Verify the opened destination still names the exclusive file under the checked directory. */
export async function assertBranchDestination(
  handle: FileHandle,
  target: string,
  parents: ReadonlyArray<{ path: string; dev: bigint; ino: bigint }> = [],
): Promise<void> {
  const opened = await handle.stat({ bigint: true })
  const entry = await lstat(target, { bigint: true })
  if (!opened.isFile() || !entry.isFile() || opened.nlink !== 1n || opened.ino === 0n ||
      opened.dev !== entry.dev || opened.ino !== entry.ino || realpathSync.native(target) !== target ||
      (process.platform === 'linux' && await readlink(`/proc/self/fd/${handle.fd}`) !== target)) {
    throw new Error('Branch destination changed before writing')
  }
  for (const parent of parents) {
    const current = await lstat(parent.path, { bigint: true })
    if (!current.isDirectory() || parent.ino === 0n || current.dev !== parent.dev || current.ino !== parent.ino) {
      throw new Error('Branch destination directory changed before writing')
    }
  }
}

/** Only explicit file-bearing fields and preview blocks in the copied history are candidates. */
export function branchFileReferences(messages: StoredMessage[]): string[] {
  const paths = new Set<string>()
  for (const message of messages) {
    for (const attachment of Array.isArray(message.attachments) ? message.attachments : []) {
      if (!attachment || typeof attachment !== 'object') continue
      for (const path of [attachment.storedPath, attachment.thumbnailPath, attachment.markdownPath]) {
        if (typeof path === 'string') paths.add(path)
      }
    }
    for (const text of [message.content, message.toolResult]) {
      if (typeof text !== 'string') continue
      const tree = markdownParser.parse(text)
      const visit = (node: typeof tree | typeof tree.children[number]): void => {
        if (node.type === 'code' && /^(?:image|video|pdf|html|markdown)-preview$/.test(node.lang ?? '')) {
        try {
          const spec = JSON.parse(node.value)
          if (typeof spec?.src === 'string') paths.add(spec.src)
          if (Array.isArray(spec?.items)) {
            for (const item of spec.items) if (typeof item?.src === 'string') paths.add(item.src)
          }
        } catch { /* Old or incomplete preview blocks are left as-is. */ }
        }
        if ('children' in node) for (const child of node.children) visit(child as typeof tree.children[number])
      }
      visit(tree)
    }
  }
  return [...paths]
}

/** Copy session-owned regular files only. Missing legacy files remain missing in the branch. */
export async function copyBranchFiles(messages: StoredMessage[], sourceDir: string, branchDir: string): Promise<void> {
  const source = resolve(sourceDir)
  const branch = resolve(branchDir)
  if (source === branch || dirname(source) !== dirname(branch)) throw new Error('Invalid branch session roots')
  const sourceInfo = await lstat(source, { bigint: true })
  const branchInfo = await lstat(branch, { bigint: true })
  for (const st of [sourceInfo, branchInfo]) {
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('Invalid branch session root')
  }
  const sessions = realpathSync.native(dirname(source))
  const canonicalSource = realpathSync.native(source)
  const canonicalBranch = realpathSync.native(branch)
  if (canonicalSource !== join(sessions, basename(source)) || canonicalBranch !== join(sessions, basename(branch))) {
    throw new Error('Branch session root changed')
  }
  const seen = new Set<string>()
  for (const path of branchFileReferences(messages)) {
    const rel = relative(source, resolve(path))
    const parts = rel.split(sep)
    // App-owned generated media and attachments have flat names. Do not copy arbitrary session
    // files, nested directories, another session, or anything selected via a traversal.
    if (!((parts.length === 2 && parts[0] === 'attachments') ||
      (parts.length === 3 && parts[0] === 'data' && parts[1] === 'media')) || !parts.at(-1) || parts.at(-1) === '..') continue
    const mediaName = parts[0] === 'data' ? parts[2]!.toLowerCase() : ''
    if (mediaName === 'index.json' || mediaName === 'index.jsonl' || mediaName.startsWith('.partial-')) continue
    if (seen.has(rel)) continue
    seen.add(rel)
    const expected = join(canonicalSource, ...parts)
    const sourceParents = [{ path: canonicalSource, dev: sourceInfo.dev, ino: sourceInfo.ino }]
    try {
      // Refuse symlinks in every session-relative component, even links back inside the session.
      let current = canonicalSource
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!
        current = join(current, part)
        const info = await lstat(current, { bigint: true })
        if (info.isSymbolicLink()) throw new Error('Branch file reference contains a symlink')
        if (i < parts.length - 1) sourceParents.push({ path: current, dev: info.dev, ino: info.ino })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    let opened = false
    await withVerifiedReadFile(expected, async ({ path: openedPath, handle, stats }) => {
      opened = true
      if (openedPath !== expected || stats.nlink !== 1n) throw new Error('Branch file reference is linked')
      for (const parent of sourceParents) {
        const current = await lstat(parent.path, { bigint: true })
        if (!current.isDirectory() || parent.ino === 0n || current.dev !== parent.dev || current.ino !== parent.ino) {
          throw new Error('Branch source directory changed before copying')
        }
      }
      const target = join(canonicalBranch, ...parts)
      let targetParent = canonicalBranch
      const rootInfo = await lstat(targetParent, { bigint: true })
      if (!rootInfo.isDirectory() || branchInfo.ino === 0n || rootInfo.dev !== branchInfo.dev || rootInfo.ino !== branchInfo.ino ||
          realpathSync.native(targetParent) !== targetParent) throw new Error('Invalid branch destination root')
      const parents = [{ path: targetParent, dev: rootInfo.dev, ino: rootInfo.ino }]
      for (const component of parts.slice(0, -1)) {
        targetParent = join(targetParent, component)
        try { await mkdir(targetParent, { mode: 0o700 }) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        const info = await lstat(targetParent, { bigint: true })
        if (!info.isDirectory() || info.isSymbolicLink() || realpathSync.native(targetParent) !== targetParent) {
          throw new Error('Branch destination contains a symlink')
        }
        parents.push({ path: targetParent, dev: info.dev, ino: info.ino })
      }
      const out = await open(target, 'wx', 0o600)
      try {
        await assertBranchDestination(out, target, parents)
        if (stats.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Branch file is too large')
        const buffer = Buffer.allocUnsafe(1024 * 1024)
        let remaining = Number(stats.size)
        while (remaining > 0) {
          const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, remaining), null)
          if (!bytesRead) throw new Error('Branch source file changed during copy')
          remaining -= bytesRead
          let written = 0
          while (written < bytesRead) {
            const result = await out.write(buffer, written, bytesRead - written)
            if (!result.bytesWritten) throw new Error('Could not write branch file')
            written += result.bytesWritten
          }
        }
        const after = await handle.stat({ bigint: true })
        if (after.size !== stats.size || after.mtimeNs !== stats.mtimeNs || after.ctimeNs !== stats.ctimeNs) {
          throw new Error('Branch source file changed during copy')
        }
      } finally {
        await out.close()
      }
    }).catch(error => {
      // A legacy reference can disappear between the metadata check and open.
      if (!opened && (error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    })
  }
}
