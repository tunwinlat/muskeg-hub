import { describe, it, expect } from 'bun:test'
import { formatWebuiUrl } from '../webui-url'

describe('formatWebuiUrl', () => {
  it('reports the loopback address when the server binds loopback', () => {
    expect(formatWebuiUrl('ws', '127.0.0.1', 9100)).toBe('http://127.0.0.1:9100')
  })

  it('does not claim 0.0.0.0 for a loopback bind', () => {
    expect(formatWebuiUrl('ws', '127.0.0.1', 9100)).not.toContain('0.0.0.0')
  })

  it('reports a wildcard bind as the wildcard address', () => {
    expect(formatWebuiUrl('wss', '0.0.0.0', 9100)).toBe('https://0.0.0.0:9100')
  })

  it('uses https for wss', () => {
    expect(formatWebuiUrl('wss', 'localhost', 8443)).toBe('https://localhost:8443')
  })

  it('brackets IPv6 hosts', () => {
    expect(formatWebuiUrl('ws', '::1', 9100)).toBe('http://[::1]:9100')
    expect(formatWebuiUrl('ws', '::', 9100)).toBe('http://[::]:9100')
  })

  it('does not double-bracket an already bracketed host', () => {
    expect(formatWebuiUrl('ws', '[::1]', 9100)).toBe('http://[::1]:9100')
  })
})
