#!/usr/bin/env bun
import { lstatSync, readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { parseReleaseTag } from './check-release'

const FULL_INVENTORY = 'scripts/release/assets.txt'
const WINDOWS_LINUX_INVENTORY = 'scripts/release/assets-windows-linux.txt'

export function releasePlan(tag: string): { includeMacos: boolean; assetInventory: string } {
  if (tag !== tag.trim() || !parseReleaseTag(tag)) throw new Error('Expected an exact stable tag vX.Y.Z')
  const includeMacos = tag !== 'v1.0.5' && tag !== 'v1.0.6'
  return { includeMacos, assetInventory: includeMacos ? FULL_INVENTORY : WINDOWS_LINUX_INVENTORY }
}

export function checkInventory(tag: string, dir: string): void {
  const { assetInventory } = releasePlan(tag)
  const inventoryPath = join(import.meta.dir, '..', '..', assetInventory)
  const expected = readFileSync(inventoryPath, 'utf8').trimEnd().split('\n')
  const expectedSet = new Set(expected)
  if (expectedSet.size !== expected.length || !expectedSet.has('SHA256SUMS') ||
      expected.some((name) => !name || name.includes('/') || name.includes('\\'))) {
    throw new Error('Invalid release inventory')
  }
  const actual = readdirSync(dir)
  const missing = expected.filter((name) => !actual.includes(name))
  const extra = actual.filter((name) => !expectedSet.has(name))
  if (missing.length || extra.length) {
    throw new Error(`Asset set mismatch; missing: ${missing.join(', ') || '(none)'}; extra: ${extra.join(', ') || '(none)'}`)
  }
  for (const name of expected) {
    const stat = lstatSync(join(dir, name))
    if (!stat.isFile() || stat.size === 0) throw new Error(`${name} must be a nonempty regular file`)
  }
  const payloads = new Set(expected.filter((name) => name !== 'SHA256SUMS'))
  const seen = new Set<string>()
  const sums = readFileSync(join(dir, 'SHA256SUMS'), 'utf8')
  if (!sums.endsWith('\n')) throw new Error('SHA256SUMS must end with a newline')
  for (const line of sums.slice(0, -1).split('\n')) {
    const match = /^([0-9a-f]{64})  ([^/\\]+)$/.exec(line)
    if (!match) throw new Error('Invalid SHA256SUMS entry')
    const name = match[2]!
    if (!payloads.has(name)) throw new Error(`Unexpected SHA256SUMS entry: ${name}`)
    if (seen.has(name)) throw new Error(`Duplicate SHA256SUMS entry: ${name}`)
    seen.add(name)
  }
  const missingSums = [...payloads].filter((name) => !seen.has(name))
  if (missingSums.length) throw new Error(`Missing SHA256SUMS entries: ${missingSums.join(', ')}`)
}

export function main(args: string[]): number {
  try {
    if (args[0] === 'plan' && args.length === 2) {
      const plan = releasePlan(args[1]!)
      process.stdout.write(`include_macos=${plan.includeMacos}\nasset_inventory=${plan.assetInventory}\n`)
    } else if (args[0] === 'check' && args.length === 3 && args[2]) {
      checkInventory(args[1]!, args[2])
    } else {
      throw new Error('Usage: release-inventory.ts plan <tag> | check <tag> <directory>')
    }
    return 0
  } catch (error) {
    console.error(`release-inventory: ${(error as Error).message}`)
    return 1
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
