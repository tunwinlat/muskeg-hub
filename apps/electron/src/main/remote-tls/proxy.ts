/**
 * Proxy support for the thin client's WebSocket, which runs in the Electron main process through
 * Node `ws` and so no longer goes through Chromium's network stack.
 *
 * The proxy is looked up with Chromium's own resolver (`session.defaultSession.resolveProxy`), so
 * the OS settings, PAC scripts and proxy bypass rules all apply. That returns a PAC-style string
 * such as `PROXY proxy.example.com:3128; SOCKS5 10.0.0.1:1080; DIRECT`. This module parses it and
 * connects through the first entry that works, in order, like Chromium does.
 *
 * Proxy credentials are not part of a PAC result, so an authenticating proxy needs its credentials
 * in the OS/PAC configuration in a form Chromium would not expose here; that case is refused by
 * the proxy with 407 and shows up as a failed connection.
 */

import * as http from 'node:http'
import * as net from 'node:net'
import * as tls from 'node:tls'
import type { Duplex } from 'node:stream'
import { Agent, type AgentConnectOpts } from 'agent-base'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { SocksProxyAgent } from 'socks-proxy-agent'

export type ProxyChoice =
  | { kind: 'direct' }
  | { kind: 'http' | 'https' | 'socks4' | 'socks5'; host: string; port: number }

const DEFAULT_PORTS = { http: 80, https: 443, socks4: 1080, socks5: 1080 } as const

function parseHostPort(text: string, defaultPort: number): { host: string; port: number } | null {
  try {
    const url = new URL(`http://${text}`)
    if (!url.hostname || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const port = url.port ? Number(url.port) : defaultPort
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { host, port }
  } catch {
    return null
  }
}

/**
 * Parse a PAC result (`DIRECT`, `PROXY h:p`, `HTTP h:p`, `HTTPS h:p`, `SOCKS h:p`, `SOCKS4 h:p`,
 * `SOCKS5 h:p`, or a `;`-separated list of them). Entries that cannot be understood are skipped.
 * An empty or entirely unusable result means DIRECT, as in Chromium.
 */
export function parseProxyList(pac: string | null | undefined): ProxyChoice[] {
  const choices: ProxyChoice[] = []
  for (const part of (pac ?? '').split(';')) {
    const entry = part.trim()
    if (!entry) continue
    const space = entry.search(/\s/)
    const scheme = (space === -1 ? entry : entry.slice(0, space)).toUpperCase()
    const rest = space === -1 ? '' : entry.slice(space + 1).trim()
    if (scheme === 'DIRECT') {
      choices.push({ kind: 'direct' })
      continue
    }
    const kind =
      scheme === 'PROXY' || scheme === 'HTTP' ? 'http'
        : scheme === 'HTTPS' ? 'https'
          : scheme === 'SOCKS' || scheme === 'SOCKS4' ? 'socks4'
            : scheme === 'SOCKS5' ? 'socks5'
              : null
    if (!kind) continue
    const target = parseHostPort(rest, DEFAULT_PORTS[kind])
    if (target) choices.push({ kind, ...target })
  }
  return choices.length > 0 ? choices : [{ kind: 'direct' }]
}

interface ConnectDelegate {
  connect(req: http.ClientRequest, opts: AgentConnectOpts): Promise<Duplex | http.Agent> | Duplex | http.Agent
}

function formatHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host
}

/** An agent that routes through the proxy a choice names (not DIRECT). */
export function createProxyDelegate(choice: Exclude<ProxyChoice, { kind: 'direct' }>): ConnectDelegate {
  const hostPort = `${formatHost(choice.host)}:${choice.port}`
  switch (choice.kind) {
    case 'http':
      return new HttpsProxyAgent(`http://${hostPort}`) as unknown as ConnectDelegate
    case 'https':
      return new HttpsProxyAgent(`https://${hostPort}`) as unknown as ConnectDelegate
    // socks5h / socks4a hand the host name to the proxy, as Chromium does.
    case 'socks5':
      return new SocksProxyAgent(`socks5h://${hostPort}`) as unknown as ConnectDelegate
    case 'socks4':
      return new SocksProxyAgent(`socks4a://${hostPort}`) as unknown as ConnectDelegate
  }
}

function connectDirect(opts: AgentConnectOpts): Duplex {
  // `path` is the HTTP request path here; net.connect would read it as a unix socket path.
  const { path: _path, ...rest } = opts as AgentConnectOpts & { path?: string }
  return opts.secureEndpoint ? tls.connect(rest as tls.ConnectionOptions) : net.connect(rest as net.NetConnectOpts)
}

export type ProxyResolver = (url: string) => Promise<string>

/**
 * An `http.Agent` that looks the proxy up for every connection (so a reconnect sees a changed
 * proxy setting) and tries the entries of the result in order. A proxy that cannot be reached
 * falls through to the next entry, as in Chromium; an HTTP error answer from a proxy does not.
 */
export class ResolvingProxyAgent extends Agent {
  constructor(
    private readonly targetUrl: string,
    private readonly resolveProxy: ProxyResolver,
    private readonly log: (message: string) => void = () => {},
  ) {
    super()
    this.options = { path: undefined }
  }

  async connect(req: http.ClientRequest, opts: AgentConnectOpts): Promise<Duplex | http.Agent> {
    let choices: ProxyChoice[]
    try {
      choices = parseProxyList(await this.resolveProxy(this.targetUrl))
    } catch (err) {
      this.log(`proxy lookup failed, connecting directly: ${err instanceof Error ? err.message : String(err)}`)
      choices = [{ kind: 'direct' }]
    }
    let lastError: unknown
    for (const choice of choices) {
      try {
        if (choice.kind === 'direct') return connectDirect(opts)
        return await createProxyDelegate(choice).connect(req, opts)
      } catch (err) {
        lastError = err
        this.log(`proxy ${choice.kind === 'direct' ? 'DIRECT' : `${choice.kind} ${choice.host}:${choice.port}`} failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    throw lastError instanceof Error ? lastError : new Error('No usable proxy')
  }
}
