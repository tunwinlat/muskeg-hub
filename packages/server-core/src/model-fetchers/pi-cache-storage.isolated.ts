import { expect, it } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const configDir = mkdtempSync(join(tmpdir(), 'pi-cache-'))
process.env.CRAFT_CONFIG_DIR = configDir
const { loadPiCache, savePiCache } = await import('./pi-cache')

it('round trips an encrypted cache without creating the credential store', async () => {
  const connection = { slug: 'fixture', createdAt: 1, providerType: 'pi', authType: 'api_key', piAuthProvider: 'anthropic' } as any
  const models = [{ id: 'pi/synthetic', name: 'Synthetic', shortName: 'Synthetic', description: '', provider: 'pi', contextWindow: 1024 }] as any
  await savePiCache(connection, { apiKey: 'fixture-secret' }, models)
  expect(await loadPiCache(connection, { apiKey: 'fixture-secret' })).toEqual(models)
  expect(await loadPiCache(connection, { apiKey: 'other' })).toBeUndefined()
  const files = readdirSync(configDir)
  expect(files).not.toContain('credentials.enc')
  const cache = files.find(name => name.startsWith('credentials.enc.model-cache-'))!
  expect(cache).toBeDefined()
  expect(readFileSync(join(configDir, cache)).includes(Buffer.from('fixture-secret'))).toBe(false)
  expect(readFileSync(join(configDir, cache)).includes(Buffer.from('pi/synthetic'))).toBe(false)
})
