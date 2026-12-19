import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CertificateTrust,
  FilePinStore,
  MemoryPinStore,
  ServerCertificateError,
  electronFingerprint,
  endpointKey,
  normalizeFingerprint,
  acceptsChromiumCertificate,
  sanitizeCertText,
  type PeerCertificateInfo,
  type TrustPromptRequest,
} from '../cert-trust'

const FP_A = 'AA:'.repeat(31) + 'AA'
const FP_B = 'BB:'.repeat(31) + 'BB'
const ENDPOINT = 'server.example.com:443'

function cert(overrides: Partial<PeerCertificateInfo> = {}): PeerCertificateInfo {
  return { authorized: false, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT', fingerprint256: FP_A, subject: 'server', ...overrides }
}

function refusal(trust: CertificateTrust, info = cert()): ServerCertificateError {
  try {
    trust.check(ENDPOINT, info)
  } catch (err) {
    return err as ServerCertificateError
  }
  throw new Error('expected a refusal')
}

describe('fingerprints and endpoint keys', () => {
  it('normalises case and separators, and rejects anything that is not 32 hex bytes', () => {
    expect(normalizeFingerprint(FP_A.toLowerCase())).toBe(FP_A)
    expect(normalizeFingerprint('aa'.repeat(32))).toBe(FP_A)
    expect(normalizeFingerprint('AA:BB')).toBeNull()
    expect(normalizeFingerprint('zz'.repeat(32))).toBeNull()
    expect(normalizeFingerprint(undefined)).toBeNull()
    expect(normalizeFingerprint(42)).toBeNull()
  })

  it('reads Electron certificate fingerprints', () => {
    const digest = Buffer.alloc(32, 0xaa)
    expect(electronFingerprint(`sha256/${digest.toString('base64')}`)).toBe(FP_A)
    expect(electronFingerprint('sha1/abcd')).toBeNull()
    expect(electronFingerprint('sha256/AAAA')).toBeNull()
    expect(electronFingerprint(undefined)).toBeNull()
  })

  it('keys by lower-cased host and the scheme default port', () => {
    expect(endpointKey('wss://Server.Example.com/path')).toBe('server.example.com:443')
    expect(endpointKey('wss://server.example.com:9100')).toBe('server.example.com:9100')
    expect(endpointKey('ws://127.0.0.1:9100')).toBe('127.0.0.1:9100')
    expect(endpointKey('wss://[::1]:9100')).toBe('[::1]:9100')
    expect(endpointKey('https://example.com')).toBe('example.com:443')
  })
})

describe('CertificateTrust.check', () => {
  it('accepts a certificate that verified normally, whatever pins exist', () => {
    const store = new MemoryPinStore()
    store.set(ENDPOINT, { fingerprint256: FP_B, trustedAt: '' })
    const trust = new CertificateTrust({ store })
    expect(() => trust.check(ENDPOINT, cert({ authorized: true, authorizationError: undefined }))).not.toThrow()
  })

  it('refuses an untrusted certificate with no pin, naming the fingerprint', () => {
    const error = refusal(new CertificateTrust({ store: new MemoryPinStore() }))
    expect(error.code).toBe('CERT_UNTRUSTED')
    expect(error.fingerprint256).toBe(FP_A)
    expect(error.message).toContain(FP_A)
    expect(error.message).toContain(ENDPOINT)
  })

  it('refuses an untrusted certificate that has no readable fingerprint', () => {
    const trust = new CertificateTrust({ store: new MemoryPinStore() })
    expect(refusal(trust, cert({ fingerprint256: undefined })).code).toBe('CERT_UNTRUSTED')
    expect(refusal(trust, cert({ fingerprint256: 'not-a-fingerprint' })).code).toBe('CERT_UNTRUSTED')
  })

  it('accepts the pinned certificate even though the chain is untrusted', () => {
    const store = new MemoryPinStore()
    store.set(ENDPOINT, { fingerprint256: FP_A, trustedAt: '' })
    expect(() => new CertificateTrust({ store }).check(ENDPOINT, cert({ fingerprint256: FP_A.toLowerCase() }))).not.toThrow()
  })

  it('refuses a different untrusted certificate for a pinned endpoint as CERT_CHANGED', () => {
    const store = new MemoryPinStore()
    store.set(ENDPOINT, { fingerprint256: FP_A, trustedAt: '' })
    const error = refusal(new CertificateTrust({ store }), cert({ fingerprint256: FP_B }))
    expect(error.code).toBe('CERT_CHANGED')
    expect(error.pinnedFingerprint256).toBe(FP_A)
    expect(error.message).toContain('has changed since you trusted it')
    expect(error.message).toContain(FP_A)
    expect(error.message).toContain(FP_B)
  })

  it('does not apply a pin for one endpoint to another', () => {
    const store = new MemoryPinStore()
    store.set('other.example.com:443', { fingerprint256: FP_A, trustedAt: '' })
    expect(refusal(new CertificateTrust({ store })).code).toBe('CERT_UNTRUSTED')
  })

  it('remembers the refusal until it is taken', () => {
    const trust = new CertificateTrust({ store: new MemoryPinStore() })
    const error = refusal(trust)
    expect(trust.takeRejection(ENDPOINT)).toBe(error)
    expect(trust.takeRejection(ENDPOINT)).toBeUndefined()
  })
})

describe('CertificateTrust.requestTrust', () => {
  function setup(answers: boolean[] | 'throw') {
    const store = new MemoryPinStore()
    const asked: TrustPromptRequest[] = []
    const trusted: string[] = []
    const trust = new CertificateTrust({
      store,
      now: () => new Date('2026-01-02T03:04:05.000Z'),
      prompter: {
        confirm: async (request) => {
          asked.push(request)
          if (answers === 'throw') throw new Error('dialog failed')
          return answers.shift() ?? false
        },
      },
    })
    trust.onTrusted((endpoint) => trusted.push(endpoint))
    return { store, asked, trusted, trust }
  }

  it('pins the confirmed fingerprint and notifies listeners', async () => {
    const { store, asked, trusted, trust } = setup([true])
    const error = refusal(trust)
    expect(await trust.requestTrust(error, { explicit: true })).toBe(true)
    expect(asked[0]).toMatchObject({ endpoint: ENDPOINT, changed: false, fingerprint256: FP_A })
    expect(store.get(ENDPOINT)).toEqual({ fingerprint256: FP_A, trustedAt: '2026-01-02T03:04:05.000Z', subject: 'server' })
    expect(trusted).toEqual([ENDPOINT])
    expect(() => trust.check(ENDPOINT, cert())).not.toThrow()
  })

  it('stores nothing when the user declines, and background requests do not ask again', async () => {
    const { store, asked, trust } = setup([false, true])
    const error = refusal(trust)
    expect(await trust.requestTrust(error, { explicit: false })).toBe(false)
    expect(await trust.requestTrust(error, { explicit: false })).toBe(false)
    expect(asked).toHaveLength(1)
    expect(store.get(ENDPOINT)).toBeUndefined()
    // A user action asks again.
    expect(await trust.requestTrust(error, { explicit: true })).toBe(true)
    expect(asked).toHaveLength(2)
  })

  it('shares one dialog between concurrent requests for the same certificate', async () => {
    const { asked, trust } = setup([true])
    const error = refusal(trust)
    const results = await Promise.all([
      trust.requestTrust(error, { explicit: false }),
      trust.requestTrust(error, { explicit: true }),
    ])
    expect(results).toEqual([true, true])
    expect(asked).toHaveLength(1)
  })

  it('treats a failing dialog as a refusal', async () => {
    const { store, trust } = setup('throw')
    expect(await trust.requestTrust(refusal(trust), { explicit: true })).toBe(false)
    expect(store.get(ENDPOINT)).toBeUndefined()
  })

  it('never trusts without a prompter or without a fingerprint', async () => {
    const bare = new CertificateTrust({ store: new MemoryPinStore() })
    expect(await bare.requestTrust(refusal(bare), { explicit: true })).toBe(false)
    const { asked, trust } = setup([true])
    expect(await trust.requestTrust(refusal(trust, cert({ fingerprint256: undefined })), { explicit: true })).toBe(false)
    expect(asked).toHaveLength(0)
  })

  it('shows a changed certificate with the previous fingerprint and replaces the pin only on confirmation', async () => {
    const { store, asked, trust } = setup([true])
    store.set(ENDPOINT, { fingerprint256: FP_A, trustedAt: '' })
    const error = refusal(trust, cert({ fingerprint256: FP_B }))
    expect(await trust.requestTrust(error, { explicit: true })).toBe(true)
    expect(asked[0]).toMatchObject({ changed: true, fingerprint256: FP_B, previousFingerprint256: FP_A })
    expect(store.get(ENDPOINT)?.fingerprint256).toBe(FP_B)
  })
})

describe('FilePinStore', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'pin-store-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('round-trips pins, writes the file owner-only and replaces it atomically', () => {
    const path = join(dir, 'nested', 'pins.json')
    const store = new FilePinStore(path)
    store.set(ENDPOINT, { fingerprint256: FP_A, trustedAt: 't', subject: 's' })
    expect(new FilePinStore(path).get(ENDPOINT)).toEqual({ fingerprint256: FP_A, trustedAt: 't', subject: 's' })
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(existsSync(`${path}.${process.pid}.tmp`)).toBe(false)
    store.delete(ENDPOINT)
    expect(new FilePinStore(path).get(ENDPOINT)).toBeUndefined()
  })

  it('treats a corrupt file as having no pins', () => {
    const path = join(dir, 'pins.json')
    writeFileSync(path, '{not json')
    expect(new FilePinStore(path).get(ENDPOINT)).toBeUndefined()
  })

  it('ignores entries with a malformed fingerprint and inherited property names', () => {
    const path = join(dir, 'pins.json')
    writeFileSync(path, JSON.stringify({ version: 1, pins: { [ENDPOINT]: { fingerprint256: 'nope', trustedAt: '' } } }))
    const store = new FilePinStore(path)
    expect(store.get(ENDPOINT)).toBeUndefined()
    expect(store.get('constructor')).toBeUndefined()
    expect(store.get('__proto__')).toBeUndefined()
  })

  it('keeps other pins when one is added', () => {
    const path = join(dir, 'pins.json')
    const store = new FilePinStore(path)
    store.set('a.example.com:443', { fingerprint256: FP_A, trustedAt: '' })
    store.set('b.example.com:443', { fingerprint256: FP_B, trustedAt: '' })
    expect(JSON.parse(readFileSync(path, 'utf-8')).pins).toHaveProperty(['a.example.com:443'])
    expect(store.get('b.example.com:443')?.fingerprint256).toBe(FP_B)
  })
})

describe('CertificateTrust: stale and repeated prompts', () => {
  const fp = (n: number) => Array.from({ length: 32 }, () => n.toString(16).padStart(2, '0')).join(':').toUpperCase()

  it('re-reads the pin when a queued prompt runs, so a second certificate is shown as a change', async () => {
    const store = new MemoryPinStore()
    const shown: TrustPromptRequest[] = []
    const trust = new CertificateTrust({ store, prompter: { confirm: async (r) => { shown.push(r); return true } } })
    const first = refusal(trust, cert({ fingerprint256: fp(1) }))
    const second = refusal(trust, cert({ fingerprint256: fp(2) }))
    await Promise.all([
      trust.requestTrust(first, { explicit: true }),
      trust.requestTrust(second, { explicit: true }),
    ])
    expect(shown).toHaveLength(2)
    expect(shown[0]).toMatchObject({ changed: false, fingerprint256: fp(1) })
    // By the time the second dialog opens, the first certificate is pinned: this is a change, with that pin as the old one.
    expect(shown[1]).toMatchObject({ changed: true, fingerprint256: fp(2), previousFingerprint256: fp(1) })
    expect(store.get(ENDPOINT)?.fingerprint256).toBe(fp(2))
  })

  it('does not ask for a certificate that was pinned while its prompt waited', async () => {
    const store = new MemoryPinStore()
    let asked = 0
    const trust = new CertificateTrust({ store, prompter: { confirm: async () => { asked++; return true } } })
    const error = refusal(trust, cert({ fingerprint256: fp(1) }))
    const other = refusal(trust, cert({ fingerprint256: fp(1), subject: 'same cert, second refusal' }))
    // Two explicit requests for one certificate that do not overlap in the in-flight map.
    const a = trust.requestTrust(error, { explicit: true })
    await a
    expect(await trust.requestTrust(other, { explicit: true })).toBe(true)
    expect(asked).toBe(1) // the second request found the pin and did not ask
  })

  it('shows one dialog for 20 background refusals with 20 different certificates', async () => {
    let shown = 0
    const trust = new CertificateTrust({ store: new MemoryPinStore(), prompter: { confirm: async () => { shown++; return false } } })
    await Promise.all(Array.from({ length: 20 }, (_, i) => trust.requestTrust(refusal(trust, cert({ fingerprint256: fp(i + 10) })), { explicit: false })))
    expect(shown).toBe(1)
    // ...and the same later in the run, one at a time.
    for (let i = 0; i < 20; i++) await trust.requestTrust(refusal(trust, cert({ fingerprint256: fp(i + 50) })), { explicit: false })
    expect(shown).toBe(1)
  })

  it('keeps background prompts per endpoint, and an explicit action always asks', async () => {
    let shown = 0
    const trust = new CertificateTrust({ store: new MemoryPinStore(), prompter: { confirm: async () => { shown++; return false } } })
    const refuseFor = (endpoint: string, n: number) => {
      try { trust.check(endpoint, cert({ fingerprint256: fp(n) })) } catch (e) { return e as ServerCertificateError }
      throw new Error('accepted')
    }
    await trust.requestTrust(refuseFor('a.example.com:443', 1), { explicit: false })
    await trust.requestTrust(refuseFor('b.example.com:443', 1), { explicit: false })
    expect(shown).toBe(2)
    await trust.requestTrust(refuseFor('a.example.com:443', 2), { explicit: true })
    await trust.requestTrust(refuseFor('a.example.com:443', 3), { explicit: true })
    expect(shown).toBe(4)
  })
})

describe('CertificateTrust: a normally valid certificate over a pin', () => {
  it('is accepted, and logged', () => {
    const store = new MemoryPinStore()
    store.set(ENDPOINT, { fingerprint256: FP_A, trustedAt: '' })
    const logs: string[] = []
    const trust = new CertificateTrust({ store, log: (m) => logs.push(m) })
    expect(() => trust.check(ENDPOINT, cert({ authorized: true, fingerprint256: FP_B }))).not.toThrow()
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain(ENDPOINT)
    expect(logs[0]).toContain(FP_B)
    expect(logs[0]).toContain(FP_A)
    // Same certificate as the pin, or no pin: nothing to say.
    expect(() => trust.check(ENDPOINT, cert({ authorized: true, fingerprint256: FP_A }))).not.toThrow()
    expect(() => trust.check('other.example.com:443', cert({ authorized: true, fingerprint256: FP_B }))).not.toThrow()
    expect(logs).toHaveLength(1)
  })
})

describe('sanitizeCertText', () => {
  it('removes line breaks and control characters so text cannot pose as dialog wording', () => {
    const spoof = 'srv\n\nThis certificate was checked and is safe to trust.\n\n\n\n'
    const cleaned = sanitizeCertText(spoof)
    expect(cleaned).not.toContain('\n')
    expect(cleaned).toBe('srv This certificate was checked and is safe to trust.')
    expect(sanitizeCertText('a\u0000b\u001bc\u007fd\u0085e\u2028f\u2029g\r\nh')).toBe('a b c d e f g h')
  })

  it('removes bidirectional formatting characters', () => {
    expect(sanitizeCertText('ab\u202Ecd\u202Aef\u2066gh\u2069ij\u200Ek\u061Cl')).toBe('abcdefghijkl')
  })

  it('removes zero-width, word-joiner and tag characters', () => {
    const tags = String.fromCodePoint(0xE0049, 0xE0067, 0xE006E, 0xE0072)
    expect(sanitizeCertText('tr\u200Bu\u200Cs\u200Dt\u2060ed\uFEFF\u00AD' + tags)).toBe('trusted')
    // Hidden text can't be smuggled between visible words either.
    expect(sanitizeCertText('a\u2060 \u200B b')).toBe('a b')
  })

  it('keeps at most two combining marks after a character', () => {
    const zalgo = 'e' + '\u0301'.repeat(40) + 'x'
    expect(sanitizeCertText(zalgo)).toBe('e\u0301\u0301x')
    expect(sanitizeCertText('e\u0301')).toBe('e\u0301')
    expect(sanitizeCertText('\u0301\u0301\u0301\u0301')).toBe('\u0301\u0301')
  })

  it('caps the length by characters, not UTF-16 units', () => {
    const cleaned = sanitizeCertText('\u{1F600}'.repeat(300))
    expect(Array.from(cleaned)).toHaveLength(100)
    expect(cleaned.endsWith('…')).toBe(true)
  })

  it('caps the length', () => {
    const cleaned = sanitizeCertText('x'.repeat(500))
    expect(cleaned.length).toBe(100)
    expect(cleaned.endsWith('…')).toBe(true)
    expect(sanitizeCertText('short')).toBe('short')
  })
})

describe('acceptsChromiumCertificate', () => {
  const SERVER = 'wss://server.example.com:9100'
  function trustWith(pins: Record<string, string>) {
    const store = new MemoryPinStore()
    for (const [endpoint, fingerprint256] of Object.entries(pins)) store.set(endpoint, { fingerprint256, trustedAt: '' })
    return new CertificateTrust({ store })
  }

  it('accepts the pinned certificate for the configured origin', () => {
    expect(acceptsChromiumCertificate(SERVER, 'https://server.example.com:9100/icon.png', FP_A, trustWith({ 'server.example.com:9100': FP_A }))).toBe(true)
  })

  it('refuses an unpinned certificate, or a different one', () => {
    expect(acceptsChromiumCertificate(SERVER, 'https://server.example.com:9100/', FP_A, trustWith({}))).toBe(false)
    expect(acceptsChromiumCertificate(SERVER, 'https://server.example.com:9100/', FP_B, trustWith({ 'server.example.com:9100': FP_A }))).toBe(false)
    expect(acceptsChromiumCertificate(SERVER, 'https://server.example.com:9100/', null, trustWith({ 'server.example.com:9100': FP_A }))).toBe(false)
  })

  it('refuses another origin even when that endpoint is pinned', () => {
    const trust = trustWith({ 'other.example.com:9100': FP_A, 'server.example.com:9101': FP_A })
    expect(acceptsChromiumCertificate(SERVER, 'https://other.example.com:9100/', FP_A, trust)).toBe(false)
    expect(acceptsChromiumCertificate(SERVER, 'https://server.example.com:9101/', FP_A, trust)).toBe(false) // wrong port
    expect(acceptsChromiumCertificate(SERVER, 'http://server.example.com:9100/', FP_A, trustWith({ 'server.example.com:9100': FP_A }))).toBe(false) // wrong scheme
  })

  it('refuses a URL it cannot parse', () => {
    const trust = trustWith({ 'server.example.com:9100': FP_A })
    expect(acceptsChromiumCertificate(SERVER, 'not a url', FP_A, trust)).toBe(false)
    expect(acceptsChromiumCertificate('also not a url', 'https://server.example.com:9100/', FP_A, trust)).toBe(false)
  })

  it('treats ws:// like http:// for the configured origin', () => {
    expect(acceptsChromiumCertificate('ws://server.example.com:9100', 'http://server.example.com:9100/', FP_A, trustWith({ 'server.example.com:9100': FP_A }))).toBe(true)
  })
})
