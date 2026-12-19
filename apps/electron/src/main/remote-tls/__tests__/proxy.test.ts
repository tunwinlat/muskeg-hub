import { describe, expect, it } from 'bun:test'
import { parseProxyList } from '../proxy'

describe('parseProxyList', () => {
  it('reads DIRECT', () => {
    expect(parseProxyList('DIRECT')).toEqual([{ kind: 'direct' }])
  })

  it('reads PROXY and HTTP as an HTTP proxy, HTTPS as an HTTPS proxy', () => {
    expect(parseProxyList('PROXY proxy.example.com:3128')).toEqual([{ kind: 'http', host: 'proxy.example.com', port: 3128 }])
    expect(parseProxyList('HTTP proxy.example.com:8080')).toEqual([{ kind: 'http', host: 'proxy.example.com', port: 8080 }])
    expect(parseProxyList('HTTPS secure.example.com:443')).toEqual([{ kind: 'https', host: 'secure.example.com', port: 443 }])
  })

  it('reads SOCKS (v4) and SOCKS4 / SOCKS5', () => {
    expect(parseProxyList('SOCKS 10.0.0.1:1080')).toEqual([{ kind: 'socks4', host: '10.0.0.1', port: 1080 }])
    expect(parseProxyList('SOCKS4 10.0.0.1:1080')).toEqual([{ kind: 'socks4', host: '10.0.0.1', port: 1080 }])
    expect(parseProxyList('SOCKS5 10.0.0.1:1081')).toEqual([{ kind: 'socks5', host: '10.0.0.1', port: 1081 }])
  })

  it('keeps the order of a fallback list and ignores case and spacing', () => {
    expect(parseProxyList(' proxy a.example.com:3128 ;  Socks5 b.example.com:1080;direct ')).toEqual([
      { kind: 'http', host: 'a.example.com', port: 3128 },
      { kind: 'socks5', host: 'b.example.com', port: 1080 },
      { kind: 'direct' },
    ])
  })

  it('uses the scheme default port when none is given', () => {
    expect(parseProxyList('PROXY proxy.example.com')).toEqual([{ kind: 'http', host: 'proxy.example.com', port: 80 }])
    expect(parseProxyList('HTTPS proxy.example.com')).toEqual([{ kind: 'https', host: 'proxy.example.com', port: 443 }])
    expect(parseProxyList('SOCKS5 proxy.example.com')).toEqual([{ kind: 'socks5', host: 'proxy.example.com', port: 1080 }])
  })

  it('reads IPv6 proxies', () => {
    expect(parseProxyList('PROXY [::1]:3128')).toEqual([{ kind: 'http', host: '::1', port: 3128 }])
  })

  it('skips entries it cannot use, and falls back to DIRECT when none is usable', () => {
    expect(parseProxyList('FTP x:1; PROXY ; PROXY a.example.com:99999; PROXY u:p@a.example.com:80; PROXY ok.example.com:1')).toEqual([
      { kind: 'http', host: 'ok.example.com', port: 1 },
    ])
    expect(parseProxyList('')).toEqual([{ kind: 'direct' }])
    expect(parseProxyList(undefined)).toEqual([{ kind: 'direct' }])
    expect(parseProxyList('garbage')).toEqual([{ kind: 'direct' }])
  })
})
