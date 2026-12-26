import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import {
  ANTIGRAVITY_AUTHORIZATION_CALLBACK, isAntigravityAuthorizationUrl,
} from '../../../protocol/native-agent-login.ts'
import { retire } from './process.ts'

const ENCODING_LIMIT = 8192
const PROMPT = 'Paste the authorization code (or full callback URL) and press Enter:'

export function antigravityAuthorizationCode(input: string, challengeUrl: string): string | undefined {
  if (input.length > ENCODING_LIMIT || /[\x00-\x1f\x7f]/.test(input)) return undefined
  let code = input.trim()
  if (code.startsWith(ANTIGRAVITY_AUTHORIZATION_CALLBACK + '?')) {
    try {
      const url = new URL(code)
      if (url.hash || url.searchParams.getAll('code').length !== 1 ||
        url.searchParams.getAll('state').length !== 1 ||
        url.searchParams.get('state') !== new URL(challengeUrl).searchParams.get('state')) return undefined
      code = url.searchParams.get('code') ?? ''
    } catch { return undefined }
  }
  return /^[a-zA-Z0-9_./~-]{8,2048}$/.test(code) ? code : undefined
}

export function runAntigravityAuthorization(
  child: ChildProcessWithoutNullStreams,
  signal: AbortSignal,
  show: (url: string, submit: (code: string) => boolean) => void,
): Promise<boolean> {
  return new Promise(resolve => {
    let output = ''
    let challenge = false
    let submitted = false
    let stopping = false
    const stop = () => {
      if (stopping) return
      stopping = true
      retire(child)
    }
    const startup = setTimeout(stop, 15_000)
    startup.unref()
    child.once('error', stop)
    child.stdin.on('error', stop)
    child.stdout.on('error', stop)
    child.stderr.on('error', stop).resume()
    child.once('close', code => {
      clearTimeout(startup)
      signal.removeEventListener('abort', stop)
      resolve(code === 0 && submitted && !signal.aborted)
    })
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (stopping || challenge || signal.aborted) return
      output += chunk
      if (Buffer.byteLength(output) > ENCODING_LIMIT) { stop(); return }
      if (!output.includes(PROMPT)) return
      const url = /^ {2}(https:\/\/[^\s]+)\r?$/m.exec(output)?.[1]
      output = ''
      if (!url || !isAntigravityAuthorizationUrl(url)) { stop(); return }
      challenge = true
      clearTimeout(startup)
      show(url, input => {
        if (stopping || submitted || signal.aborted || !child.stdin.writable || child.exitCode !== null || child.signalCode !== null) return false
        const code = antigravityAuthorizationCode(input, url)
        if (!code) return false
        submitted = true
        child.stdin.end(code + '\n')
        return true
      })
    })
  })
}
