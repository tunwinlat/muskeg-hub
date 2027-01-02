import { expect, test } from 'bun:test'
import { windowsDirectChildEnvironment } from './runtime.ts'

test('direct Windows child inherits host paths without inheriting Hub or provider secrets', () => {
  expect(windowsDirectChildEnvironment({
    USERPROFILE: 'C:\\Users\\example',
    appdata: 'C:\\Users\\example\\AppData\\Roaming',
    SystemRoot: 'C:\\Windows',
    Path: 'C:\\Windows\\System32;.;relative;C:other;\\\\remote\\tools;D:\\Git\\bin',
    OPENAI_API_KEY: 'synthetic-secret',
    ANTHROPIC_API_KEY: 'synthetic-secret',
    MUSKEG_CONFIG_DIR: 'synthetic-profile',
    CODEX_HOME: 'synthetic-profile',
    NODE_OPTIONS: '--require=synthetic',
    BUN_OPTIONS: '--preload=synthetic',
  })).toEqual({
    USERPROFILE: 'C:\\Users\\example',
    APPDATA: 'C:\\Users\\example\\AppData\\Roaming',
    SYSTEMROOT: 'C:\\Windows',
    PATH: 'C:\\Windows\\System32;D:\\Git\\bin',
  })
})
