// Installed Privacy observations. The caller owns package/target qualification,
// the disposable workspace, exclusive attachment and the bounded CDP connection.
// This module does not create eligibility, configure a provider, or open a gate.
import { readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { assertChildPath } from './windows-standalone-provider-smoke.mjs'
const warningIds = ['private.warning.pointer', 'private.warning.keyboard', 'private.warning.touch']
const privacyIds = [...warningIds, 'private.acknowledgement', 'private.move', 'private.mixed-policies', 'private.legacy-default', 'private.cli-file-disclosure', 'private.unencrypted-session-disclosure', 'private.pin-restrictions', 'private.strict-refusal-no-dispatch']
const historyText = ['Provider history and retention are not guaranteed.', 'This provider may save history or logs.']
const outsideText = ['Access outside the workspace is not guaranteed to be prevented.', 'This provider may access files outside the workspace.']

export function expectedWarning(providerHistory, outsideWorkspace) {
  if (typeof providerHistory !== 'boolean' || typeof outsideWorkspace !== 'boolean') throw new Error('missing provider warning policy')
  return `${historyText[Number(providerHistory)]} ${outsideText[Number(outsideWorkspace)]}`
}

export function blockedPrivacyResults() {
  return Object.fromEntries(privacyIds.map(id => [id, { status: 'blocked', evidence: 'Required installed observation is unavailable.' }]))
}

// Retain the actual attachment witness only in process memory. Each observation
// rechecks it before and after the authoritative RPC; reconnect invalidates it.
export async function createAcknowledgmentObserver(cdp, workspaceId, connectionSlug, providerName, providerHistory, outsideWorkspace) {
  if (!cdp || typeof cdp.evaluate !== 'function' || typeof workspaceId !== 'string' || !workspaceId || workspaceId.length > 256 || typeof connectionSlug !== 'string' || !connectionSlug || connectionSlug.length > 256 || typeof providerName !== 'string' || !providerName || providerName.length > 128) throw new Error('invalid policy observer contract')
  expectedWarning(providerHistory, outsideWorkspace)
  const workspace = JSON.stringify(workspaceId), slug = JSON.stringify(connectionSlug)
  const witness = await cdp.evaluate(`(async () => { const s=await window.electronAPI.getTransportConnectionState(); return s?.status==='connected' && s.nativeSetupWorkspaceId===${workspace} && typeof s.nativeSetupAttachment==='string' && s.nativeSetupAttachment ? s.nativeSetupAttachment : null })()`)
  if (typeof witness !== 'string' || !witness || witness.length > 4096) throw new Error('workspace attachment unavailable')
  const attachment = JSON.stringify(witness)
  return async () => cdp.evaluate(`(async () => {
    const a=window.electronAPI, expected=${attachment}, workspace=${workspace};
    const matches=s=>s?.status==='connected' && s.nativeSetupWorkspaceId===workspace && s.nativeSetupAttachment===expected;
    if (!matches(await a.getTransportConnectionState())) return null;
    const policy=await a.getWorkspacePrivacyPolicy(expected, workspace);
    if (!matches(await a.getTransportConnectionState()) || !Array.isArray(policy?.providers)) return null;
    const found=policy.providers.filter(p=>p?.connectionSlug===${slug});
    return found.length===1 && found[0].name===${JSON.stringify(providerName)} && found[0].availability==='limited' && found[0].providerHistory===${providerHistory} && found[0].outsideWorkspace===${outsideWorkspace} && typeof found[0].acknowledged==='boolean' ? found[0].acknowledged : null;
  })()`)
}

// The observer must read the current attachment's real policy, never a cached UI
// value. A missing, changed or already acknowledged fixture cannot prove the test.
export async function observeWarningInputs({ cdp, workspaceId, connectionSlug, providerName, providerHistory, outsideWorkspace }) {
  if (!cdpValid(cdp) || typeof providerName !== 'string' || !providerName.trim() || providerName.length > 128) throw new Error('invalid privacy probe contract')
  const expectedText = expectedWarning(providerHistory, outsideWorkspace)
  const readAcknowledged = await createAcknowledgmentObserver(cdp, workspaceId, connectionSlug, providerName, providerHistory, outsideWorkspace)
  const results = blockedPrivacyResults()
  const button = `Array.from(document.querySelectorAll('button')).filter(e => e.getAttribute('aria-label') === ${JSON.stringify(`Privacy warning for ${providerName}`)})`
  // aria-describedby binds the exact warning to the control, not any other tooltip.
  const state = `(() => { const a=${button}; if(a.length!==1) return null; const e=a[0], id=e.getAttribute('aria-describedby'); if(!id) return null; const t=document.getElementById(id); if(!t || t.getAttribute('role')!=='tooltip') return null; const r=e.getBoundingClientRect(), tr=t.getBoundingClientRect(), s=getComputedStyle(t), hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2); return { x:r.left+r.width/2, y:r.top+r.height/2, target:r.width>0 && r.height>0 && (hit===e || e.contains(hit)), open:e.getAttribute('aria-expanded')==='true' && s.visibility==='visible' && s.display!=='none' && tr.width>0 && tr.height>0, text:t.innerText.trim(), focused:document.activeElement===e }; })()`
  const key = async (key, code, windowsVirtualKeyCode) => { for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode }) }
  const wait = () => new Promise(resolve => setTimeout(resolve, 400))
  const reset = async () => {
    await key('Escape', 'Escape', 27)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })
    await cdp.evaluate('document.activeElement instanceof HTMLElement && document.activeElement.blur()')
    await wait()
    const s = await cdp.evaluate(state)
    return s && !s.open && s.target ? s : null
  }
  const check = async (id, action) => {
    const before = await reset()
    if (!before || await readAcknowledged() !== false) return
    const reached = await action(before)
    await wait()
    const after = await cdp.evaluate(state)
    const ack = await readAcknowledged()
    if (ack === true) results[id] = { status: 'fail', evidence: 'Warning discovery changed the authoritative acknowledgment without an affirmative action.' }
    else if (ack === false && after) results[id] = reached !== false && after.open && after.text === expectedText
      ? { status: 'pass', evidence: 'The control-bound warning opened with exact expected content; acknowledgment remained absent.' }
      : { status: 'fail', evidence: 'The control-bound warning did not open with exact expected content.' }
  }
  try {
    await check(warningIds[0], s => cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: s.x, y: s.y }))
    await check(warningIds[1], async () => {
      const deadline = Date.now() + 15000
      for (let i = 0; i < 100 && Date.now() < deadline; i++) {
        await key('Tab', 'Tab', 9)
        if ((await cdp.evaluate(state))?.focused) return true
      }
      return false
    })
    await check(warningIds[2], async s => {
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
      try {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: s.x, y: s.y }] })
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      } finally { await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }) }
    })
  } finally { await reset() }
  return Object.fromEntries(warningIds.map(id => [id, results[id]]))
}

function cdpValid(cdp) { return !!cdp && typeof cdp.send === 'function' && typeof cdp.evaluate === 'function' }

// Only the runner-owned seeded session is mutated. The move is the pre-policy
// Legacy operation; it is never evidence of a Standard policy transition.
export async function probePrivacy({ cdp, evaluate, home, seed } = {}) {
  const rows = blockedPrivacyResults()
  const output = () => Object.entries(rows).map(([id, row]) => ({ id, ...row }))
  if (!cdpValid(cdp) || typeof evaluate !== 'function' || typeof home !== 'string' ||
      typeof seed?.workspace?.id !== 'string' || typeof seed.workspace.rootPath !== 'string' ||
      typeof seed?.session?.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(seed.session.id) ||
      seed.session.workspaceId !== seed.workspace.id || typeof seed.session.name !== 'string' || !seed.session.name || typeof seed.marker !== 'string' || !/^verify-[a-f0-9-]{36}$/.test(seed.marker)) return output()
  let root
  try {
    const base = await realpath(home)
    root = await realpath(seed.workspace.rootPath)
    if (!(await stat(base)).isDirectory() || !(await stat(root)).isDirectory()) return output()
    assertChildPath(base, root)
  } catch { return output() }
  const workspace = JSON.stringify(seed.workspace.id), session = JSON.stringify(seed.session.id)
  const note = JSON.stringify(`notes ${seed.marker}`)
  // Check both attachment and gate before touching the fresh workspace. Avoid
  // enabling Private on an existing profile, even if the caller supplied it.
  let preflight
  try {
    preflight = await evaluate(`(async () => {
      const a=window.electronAPI, w=${workspace}, id=${session};
      const t=await a.getTransportConnectionState();
      if(t?.status!=='connected' || t.nativeSetupWorkspaceId!==w || typeof t.nativeSetupAttachment!=='string' || !t.nativeSetupAttachment) return null;
      const all=await a.getWorkspaces(), settings=await a.getWorkspaceSettings(w), meta=await a.getSessionMetadata(id);
      const policy=await a.getWorkspacePrivacyPolicy(t.nativeSetupAttachment,w), end=await a.getTransportConnectionState();
      const selected=Array.isArray(all) ? all.filter(x=>x?.id===w) : [];
      if(end?.status!=='connected' || end.nativeSetupWorkspaceId!==w || end.nativeSetupAttachment!==t.nativeSetupAttachment || !Array.isArray(all) || all.some(x=>!x || x.remoteServer!=null) || selected.length!==1 || selected[0].rootPath!==${JSON.stringify(seed.workspace.rootPath)} || settings?.privateSessionsEnabled!==false || meta?.id!==id || meta.workspaceId!==w || meta.isPrivate || meta.privacyMode!==undefined || await a.getSessionNotes(id)!==${note} || policy?.admissionAvailable!==false) return null;
      return t.nativeSetupAttachment;
    })()`)
  } catch { return output() }
  if (typeof preflight !== 'string' || !preflight) return output()
  const attachment = JSON.stringify(preflight)
  const ids = ['private.legacy-default', 'private.pin-restrictions']
  const mark = (id, status, evidence) => { rows[id] = { status, evidence, path: 'renderer.electronAPI; local session.jsonl', observation: { criterion: id, scope: 'seeded-local-workspace', mode: 'legacy' } } }
  let result
  try {
    result = await evaluate(`(async () => {
      const a=window.electronAPI,w=${workspace},id=${session},token=${attachment},pin='314159';
      const same=async()=>{const t=await a.getTransportConnectionState(); if(t?.status!=='connected'||t.nativeSetupWorkspaceId!==w||t.nativeSetupAttachment!==token) throw Error('attachment changed')};
      const call=async(fn)=>{await same(); const value=await fn(); await same(); return value};
      const locked=async()=>{try {await call(()=>a.getSessionNotes(id)); return false} catch(e) {await same(); return /PRIVATE_LOCKED/.test(String(e?.code||'')+' '+String(e?.message||''))}};
      let phase='pin';
      try {
        const bad=await call(()=>a.enablePrivateSessions(w,'12'));
        if(bad?.ok!==false || bad.code!=='invalid_format') throw Error('invalid PIN accepted');
        if((await call(()=>a.enablePrivateSessions(w,pin)))?.ok!==true) throw Error('enable failed');
        if((await call(()=>a.unlockPrivateSessions(w,'271828')))?.code!=='wrong_pin') throw Error('wrong PIN accepted');
        if((await call(()=>a.unlockPrivateSessions(w,pin)))?.ok!==true) throw Error('unlock failed');
        phase='legacy';
        await call(()=>a.sessionCommand(id,{type:'setPrivate',isPrivate:true}));
        const metadata=await call(()=>a.getSessionMetadata(id));
        if(metadata?.id!==id || metadata.workspaceId!==w || metadata.name!==${JSON.stringify(seed.session.name)} || metadata.isPrivate!==true || metadata.privacyMode!==undefined) throw Error('legacy metadata mismatch');
        await call(()=>a.lockPrivateSessions(w));
        if(!await locked()) throw Error('locked read allowed');
        if((await call(()=>a.unlockPrivateSessions(w,'271828')))?.code!=='wrong_pin' || !await locked()) throw Error('wrong PIN unlocked');
        if((await call(()=>a.unlockPrivateSessions(w,pin)))?.ok!==true || await call(()=>a.getSessionNotes(id))!==${note}) throw Error('notes recovery failed');
        await call(()=>a.lockPrivateSessions(w));
        if(!await locked()) throw Error('relock read allowed');
        return {ok:true,metadata};
      } catch {return {ok:false,phase}} finally {try {await same(); await a.lockPrivateSessions(w)} catch {}}
    })()`)
  } catch { result = { ok: false, phase: 'unknown' } }
  if (!result?.ok) {
    for (const id of ids) mark(id, 'fail', 'The attempted Legacy PIN or session observation failed or the attachment changed.')
    return output()
  }
  try {
    const file = await realpath(path.join(root, 'sessions', seed.session.id, 'session.jsonl'))
    assertChildPath(root, file)
    const header = JSON.parse((await readFile(file, 'utf8')).split('\n', 1)[0])
    if (header.id !== result.metadata.id || header.name !== result.metadata.name || header.isPrivate !== true || header.privacyMode !== undefined) throw Error('persisted metadata mismatch')
  } catch {
    mark(ids[0], 'fail', 'Returned Legacy metadata was not verified in persisted session metadata.')
    mark(ids[1], 'pass', 'Invalid and wrong PINs were refused; locked reads failed, synthetic PIN recovered the unique notes, and re-lock denied reads.')
    return output()
  }
  mark(ids[0], 'pass', 'With policy admission unavailable, the Legacy move returned canonical Private metadata without a policy mode and the session header persisted it.')
  mark(ids[1], 'pass', 'Invalid and wrong PINs were refused; locked reads failed, synthetic PIN recovered the unique notes, and re-lock denied reads.')
  return output()
}
