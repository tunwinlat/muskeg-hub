import { expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const scenarios = ['fresh', 'existing', 'transient', 'symlink', 'shared-mode'] as const

// Real stdio and Bubblewrap with synthetic protocol replies.
function runMuseScenario(scenario: typeof scenarios[number]) {
  const home = mkdtempSync(join(tmpdir(), 'msp-test-'))
  for (const folder of ['.local/bin', 'repo']) mkdirSync(join(home, folder), { recursive: true })
  if (scenario === 'existing' || scenario === 'transient') {
    for (const profile of ['.config/muse', '.local/share/muse']) {
      mkdirSync(join(home, profile), { recursive: true, mode: 0o700 })
      writeFileSync(join(home, profile, 'existing'), 'preserved')
    }
  } else if (scenario === 'symlink') {
    mkdirSync(join(home, 'repo', 'unrelated'))
    symlinkSync(join(home, 'repo', 'unrelated'), join(home, '.config'))
  } else if (scenario === 'shared-mode') {
    mkdirSync(join(home, '.local/share/muse'), { recursive: true, mode: 0o700 })
    chmodSync(join(home, '.local/share/muse'), 0o750)
  }
  writeFileSync(join(home, 'unmounted-marker'), 'synthetic')
  writeFileSync(join(home, '.local/bin/muse'), `#!/usr/bin/python3
import sys,os,json,time
assert sys.argv[1:] == ['serve'] and 'META_API_KEY' not in os.environ
assert not os.path.exists(os.path.expanduser('~/unmounted-marker'))
auth=os.path.expanduser('~/.local/share/muse/ready')
approval=os.path.expanduser('~/.config/muse/approve')
transient=${scenario === 'transient' ? 'True' : 'False'}
in_memory_login=False
def emit(method,params):
  print(json.dumps(dict(jsonrpc='2.0',method=method,params=params)),flush=True)
for line in sys.stdin:
  r=json.loads(line)
  m=r['method']
  if m=='initialized': continue
  if m=='initialize': value=dict(experimentalApi=True)
  elif m=='account/read': value=dict(credentialRequired=True,state='accountLogin' if in_memory_login or os.path.exists(auth) else 'loggedOut')
  elif m=='account/loginStart': value=dict(userCode='EXAMPLE',verificationUrl='https://auth.meta.com/device')
  elif m=='model/list': value=dict(models=[dict(modelId='login-process' if in_memory_login else 'mock',displayLabel='Mock')])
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
    while not os.path.exists(approval): time.sleep(0.01)
    in_memory_login=True
    if not transient:
      with open(auth,'w') as marker: marker.write('synthetic')
    emit('account/loginCompleted',dict(outcome='granted'))
`, { mode: 0o700 })
  const child = spawnSync(process.execPath, ['-e', `
    import assert from 'node:assert/strict'
    import { existsSync, lstatSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
    import { supportsIsolation } from '${import.meta.dir}/process.ts'
    import { nativeSetup, nativeTurn } from '${import.meta.dir}/service.ts'
    if (!supportsIsolation()) process.exit(0)
    const scenario = ${JSON.stringify(scenario)}
    const existing = scenario === 'existing' || scenario === 'transient'
    let loginId
    const setup = action => nativeSetup('muse', action, 'fixture', {loginMode:'device',loginId})
    const configPath = process.env.HOME+'/.config/muse'
    const dataPath = process.env.HOME+'/.local/share/muse'
    const auth = dataPath+'/ready'
    async function wait(check) {
      for (let i=0; i<150; i++) {
        if (await check()) return
        await Bun.sleep(10)
      }
      assert.fail('fixture timed out')
    }
    const unsafe = scenario === 'symlink' || scenario === 'shared-mode'
    assert.equal((await setup('status')).state, unsafe ? 'unsupported' : 'signed-out')
    if (!existing) {
      assert(!existsSync(configPath))
      if (scenario !== 'shared-mode') assert(!existsSync(dataPath))
    }
    if (!unsafe) {
      assert.equal((await nativeSetup('muse', 'login', 'unauthorized')).state, 'unsupported')
      if (!existing) assert(!existsSync(configPath) && !existsSync(dataPath))
    }
    const login = await setup('login')
    assert.equal(login.state, 'pending')
    loginId = login.loginId
    assert(loginId)
    if (unsafe) {
      await wait(async () => (await setup('poll')).state === 'unsupported')
      assert(!existsSync(configPath))
      assert(!existsSync(auth))
      if (scenario === 'symlink') assert(!existsSync(dataPath))
      else assert.equal(lstatSync(dataPath).mode & 0o777, 0o750)
      process.exit(0)
    }
    await wait(async () => (await setup('poll')).code === 'EXAMPLE')
    assert.equal((await nativeSetup('muse','poll','other',{loginId})).state, 'expired')
    for (const path of [configPath, dataPath]) {
      assert.equal(lstatSync(path).mode & 0o777, 0o700)
      if (existing) assert.equal(readFileSync(path+'/existing','utf8'),'preserved')
    }
    assert(!existsSync(process.env.HOME+'/.cache/muse'))
    writeFileSync(configPath+'/approve','synthetic')
    if (scenario === 'transient') {
      await wait(async () => (await setup('poll')).state === 'signed-out')
      assert.equal((await setup('poll')).models, undefined)
      assert(!existsSync(auth))
      process.exit(0)
    }
    await wait(async () => (await setup('poll')).models?.[0]?.id === 'mock')
    assert.equal(readFileSync(auth,'utf8'),'synthetic')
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
}

for (const scenario of scenarios) {
  test.skipIf(process.platform !== 'linux' || !existsSync('/usr/bin/bwrap'))(
    `Muse device flow: ${scenario}`, () => runMuseScenario(scenario), 8000,
  )
}
