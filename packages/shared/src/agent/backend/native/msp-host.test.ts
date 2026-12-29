import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Real stdio framing and subprocess lifecycle, no external account or API access.
test.skipIf(process.platform !== 'linux' || !existsSync('/usr/bin/bwrap'))('Muse device flow, model discovery, turn and revocation', () => {
  const home = mkdtempSync(join(tmpdir(), 'msp-test-'))
  for (const folder of ['.local/bin', '.local/share/muse', 'repo']) mkdirSync(join(home, folder), { recursive: true })
  writeFileSync(join(home, 'unmounted-marker'), 'synthetic')
  writeFileSync(join(home, '.local/bin/muse'), `#!/usr/bin/python3
import sys,os,json,time
assert sys.argv[1:] == ['serve'] and 'META_API_KEY' not in os.environ
assert not os.path.exists(os.path.expanduser('~/unmounted-marker'))
auth=os.path.expanduser('~/.local/share/muse/ready')
def emit(method,params):
  print(json.dumps(dict(jsonrpc='2.0',method=method,params=params)),flush=True)
for line in sys.stdin:
  r=json.loads(line)
  m=r['method']
  if m=='initialized': continue
  if m=='initialize': value=dict(experimentalApi=True)
  elif m=='account/read': value=dict(credentialRequired=True,state='accountLogin' if os.path.exists(auth) else 'loggedOut')
  elif m=='account/loginStart': value=dict(userCode='EXAMPLE',verificationUrl='https://auth.meta.com/device')
  elif m=='model/list': value=dict(models=[dict(modelId='mock',displayLabel='Mock')])
  elif m=='session/start':
    assert os.path.exists(auth)
    value=dict(session=dict(sessionId='s',modelId='mock',workspaceRoot=os.getcwd(),activeTurnId=None))
  elif m=='session/setApprovalMode': value=dict(status='accepted',applyOutcome='completed',effectiveMode=dict(mode='denyUnmatched'))
  elif m=='turn/start':
    value=dict(turnId='t',disposition='started')
    emit('item/completed',dict(sessionId='s',item=dict(turnId='t',itemId='i',kind='agentMessage',text='ok')))
    if r['params']['input'][0]['text']=='hold':
      open('waiting','w').close()
    else: emit('turn/completed',dict(sessionId='s',turnId='t',terminal='completed'))
  elif m=='turn/interrupt':
    open('interrupted','w').close()
    value={}
  else: raise AssertionError()
  print(json.dumps(dict(jsonrpc='2.0',id=r['id'],result=value)),flush=True)
  if m=='account/loginStart':
    while not os.path.exists(auth): time.sleep(0.01)
    emit('account/loginCompleted',dict(outcome='granted'))
`, { mode: 0o700 })
  const child = spawnSync(process.execPath, ['-e', `
    import assert from 'node:assert/strict'
    import { existsSync, writeFileSync, renameSync } from 'node:fs'
    import { supportsIsolation } from '${import.meta.dir}/process.ts'
    import { nativeSetup, nativeTurn } from '${import.meta.dir}/service.ts'
    if (!supportsIsolation()) process.exit(0)
    let loginId
    const setup = action => nativeSetup('muse', action, 'fixture', {loginMode:'device',loginId})
    const auth = process.env.HOME+'/.local/share/muse/ready'
    async function wait(check) {
      for (let i=0; i<150; i++) {
        if (await check()) return
        await Bun.sleep(10)
      }
      assert.fail('fixture timed out')
    }
    assert.equal((await setup('status')).state, 'signed-out')
    const login = await setup('login')
    assert.equal(login.state, 'pending')
    loginId = login.loginId
    assert(loginId)
    await wait(async () => (await setup('poll')).code === 'EXAMPLE')
    assert.equal((await nativeSetup('muse','poll','other',{loginId})).state, 'expired')
    writeFileSync(auth,'synthetic')
    await wait(async () => (await setup('poll')).models?.[0]?.id === 'mock')
    const cwd = process.env.HOME+'/repo'
    const events = []
    const turn = prompt => nativeTurn('muse',{cwd,prompt,model:'mock',permissionMode:'allow-all',
       signal:new AbortController().signal,onSession(){},onEvent:event=>events.push(event),approve:async()=>false})
    await turn('respond')
    assert.equal(events.at(-1).text, 'ok')
    const interrupted = assert.rejects(turn('hold'),/cancelled/)
    await wait(() => existsSync(cwd+'/waiting'))
    renameSync(auth,auth+'.expired')
    assert.equal((await setup('status')).state,'signed-out')
    await interrupted
    assert(existsSync(cwd+'/interrupted'))
  `], { env: { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin', META_API_KEY: 'dummy' },
    timeout: 6500, encoding: 'utf8' })
  expect(child.stderr).toBe('')
  expect(child.status).toBe(0)
}, 8000)
