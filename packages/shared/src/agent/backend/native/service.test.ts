import { test, expect } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Launch Bun with HOME set before startup. Neither setup nor turns can use the developer's CLI.
test.skipIf(process.platform !== 'linux' || !existsSync('/usr/bin/bwrap'))('setup uses fake host CLI, scopes challenges and cancels the process', () => {
  const home = mkdtempSync(join(tmpdir(), 'native-account-'))
  mkdirSync(join(home, 'repo'))
  writeFileSync(join(home, 'repo', 'marker'), 'ok')
  writeFileSync(join(home, 'unmounted-marker'), 'synthetic')
  const bin = join(home, '.local/bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'agy'), `#!/usr/bin/python3
import os, json, sys
assert sys.argv[1:] == ["acp"]
assert "GOOGLE_API_KEY" not in os.environ
for line in sys.stdin:
  req = json.loads(line)
  msg = {"jsonrpc":"2.0", "id":req["id"]}
  if req["method"] == "initialize":
    msg["result"] = {"protocolVersion":1,"authMethods":[{"id":"oauth-personal"}]}
  elif req["method"] == "session/new":
    if "DISPLAY" not in os.environ:
      assert not os.path.exists(os.path.join(os.environ["HOME"], "unmounted-marker"))
    assert req["params"]["cwd"] == os.getcwd()
    if os.path.exists("marker"):
      assert not os.path.exists(os.path.join(os.environ["HOME"],"login.pid"))
      msg["result"] = {"sessionId":"new-acp-session"}
    else: msg["error"] = {"code":-32000,"message":"fixture-only"}
  elif req["method"] == "session/prompt":
    assert req["params"]["sessionId"] == "new-acp-session"
    print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"new-acp-session","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"fixture"}}}}),flush=True)
    msg["result"] = {"stopReason":"end_turn"}
  elif req["method"] == "authenticate":
    assert os.environ["DISPLAY"] == "fixture-display"
    with open(os.path.join(os.environ["HOME"], "login.pid"),"w") as f:
      f.write(str(os.getpid()))
    continue
  else: raise AssertionError()
  print(json.dumps(msg), flush=True)
`, { mode: 0o700 })
  const child = spawnSync(process.execPath, ['-e', `
    import { supportsIsolation } from '${import.meta.dir}/process.ts'
    import { nativeSetup, nativeTurn } from '${import.meta.dir}/service.ts'
    import { existsSync, readFileSync, mkdirSync, writeFileSync, linkSync } from 'node:fs'
    import assert from 'node:assert/strict'
    let loginId
    const setup = (action, owner='a') => nativeSetup('antigravity',action,owner,{loginMode:'interactive', loginId})
    if (!supportsIsolation()) {
      assert.equal((await setup('status')).state, 'unsupported')
      process.exit(0)
    }
    assert.equal((await setup('status')).state,'signed-out')
    const login = await setup('login')
    assert.equal(login.state,'pending')
    loginId = login.loginId
    assert(loginId)
    assert.equal((await setup('poll','b')).state,'expired')
    assert.equal((await setup('cancel','b')).state,'expired')
    const path = process.env.HOME + '/login.pid'
    for(let i=0; i<100 && !existsSync(path); i++) await Bun.sleep(10)
    const pid = Number(readFileSync(path,'utf8'))
    assert(pid > 1)
    assert.equal((await setup('cancel')).state,'cancelled')
    await Bun.sleep(150)
    assert.throws(() => process.kill(pid,0))
    assert.equal((await setup('poll')).state,'cancelled')
    const events = []
    const turn = {cwd:process.env.HOME+'/repo',prompt:'fixture',model:'',signal:new AbortController().signal,
      onSession: id => assert.equal(id,'new-acp-session'), onEvent: event => events.push(event),
      approve: async () => false}
    await assert.rejects(nativeTurn('antigravity',{...turn, permissionMode:'safe'}))
    await nativeTurn('antigravity',{...turn, permissionMode:'allow-all'})
    assert.equal(events.at(-1).text, 'fixture')
    const config = process.env.HOME + '/.craft-agent'
    mkdirSync(config, {recursive:true})
    writeFileSync(config+'/credentials.enc', 'synthetic')
    linkSync(config+'/credentials.enc', turn.cwd+'/aliased')
    await assert.rejects(nativeTurn('antigravity',{...turn, permissionMode:'allow-all'}), /isolate/)
    assert.equal((await setup('status')).state,'unsupported')
  `], { env: { HOME: home, PATH: '/usr/bin:/bin', GOOGLE_API_KEY: 'dummy', TMPDIR: home, DISPLAY: 'fixture-display' },
    encoding: 'utf8', timeout: 4000 })
  expect(child.stderr).toBe('')
  expect(child.status).toBe(0)
})
