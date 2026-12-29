import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { ANTIGRAVITY_AUTHORIZATION_CALLBACK, isAntigravityAuthorizationUrl } from '../../../protocol/native-agent-login.ts'
import { antigravityAuthorizationCode, runAntigravityAuthorization } from './antigravity-authorization.ts'

const state = 'synthetic-state-012345'
const authorization = 'https://accounts.google.com/o/oauth2/auth?' + new URLSearchParams({
  client_id: 'fixture.apps.googleusercontent.com',
  redirect_uri: ANTIGRAVITY_AUTHORIZATION_CALLBACK,
  response_type: 'code',
  code_challenge_method: 'S256',
  code_challenge: 'a'.repeat(43),
  state,
})
const prompt = 'Paste the authorization code (or full callback URL) and press Enter:'
const submittedCode = '4/synthetic-authorization-code'

test('the Google link and callback require exact endpoints, PKCE and the matching challenge state', () => {
  expect(isAntigravityAuthorizationUrl(authorization)).toBe(true)
  for (const changed of [
    authorization.replace('accounts.google.com', 'accounts.google.com.example.test'),
    authorization + '&redirect_uri=https://example.test',
    authorization.replace('S256', 'plain'),
    authorization + '#fragment',
  ]) expect(isAntigravityAuthorizationUrl(changed)).toBe(false)
  expect(antigravityAuthorizationCode(submittedCode, authorization)).toBe(submittedCode)
  const query = new URLSearchParams({ code: submittedCode, state })
  const callback = ANTIGRAVITY_AUTHORIZATION_CALLBACK + '?' + query
  expect(antigravityAuthorizationCode(callback, authorization)).toBe(submittedCode)
  for (const changed of [callback.replace(state, 'other-state'), callback + '&code=duplicate', submittedCode + '\nmore',
    callback.replace('antigravity.google', 'antigravity.google.example.test'), callback + '#fragment',
  ]) expect(antigravityAuthorizationCode(changed, authorization)).toBeUndefined()
})

test('the fixed credential handoff writes one validated code only after the expected challenge', async () => {
  const child = spawn(process.execPath, ['-e', `
    process.stdout.write('Open this URL in a browser to sign in with Google:\\n  ' + ${JSON.stringify(authorization)} + '\\n')
    setTimeout(() => process.stdout.write(${JSON.stringify(prompt)}), 20)
    const code = await Bun.stdin.text()
    process.exit(code === ${JSON.stringify(submittedCode + '\n')} ? 0 : 2)
  `])
  const seen = Promise.withResolvers<(code: string) => boolean>()
  const completed = runAntigravityAuthorization(child, new AbortController().signal, (url, submit) => {
    if (url !== authorization) { seen.reject(new Error('Wrong fixture authorization endpoint')); return }
    seen.resolve(submit)
  })
  const submit = await seen.promise
  expect(submit('short')).toBe(false)
  expect(submit(submittedCode)).toBe(true)
  expect(submit(submittedCode)).toBe(false)
  expect(await completed).toBe(true)
})

test('cancellation and an invalid authorization link prevent input handoff', async () => {
  for (const url of [authorization, authorization.replace('accounts.google.com', 'example.test')]) {
    const controller = new AbortController()
    const child = spawn(process.execPath, ['-e', `
      console.log('  ' + ${JSON.stringify(url)})
      console.log(${JSON.stringify(prompt)})
      await Bun.stdin.text()
    `])
    let shown = false
    expect(await runAntigravityAuthorization(child, controller.signal, (_url, submit) => {
      shown = true
      controller.abort()
      expect(submit(submittedCode)).toBe(false)
    })).toBe(false)
    expect(shown).toBe(url === authorization)
  }
})
