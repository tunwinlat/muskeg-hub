import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const chromium = process.env.PROJECT_LINKS_CHROMIUM

test.skipIf(!chromium)('manual reply and completion are operable with a keyboard at both sizes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'coord-keyboard-'))
  try {
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, 'fixtures/project-coordination-keyboard.tsx')], outdir: dir, target: 'browser',
      define: { 'process.env.NODE_ENV': '"development"' },
      plugins: [{ name: 'vite-pdf-worker-url', setup(build) {
        build.onResolve({ filter: /pdf[.]worker[.]min[.]mjs[?]url$/ }, args => ({ path: args.path, namespace: 'vite-pdf-worker-url' }))
        build.onLoad({ filter: /.*/, namespace: 'vite-pdf-worker-url' }, () => ({ contents: 'export default ""', loader: 'js' }))
      } }],
    })
    expect(build.success, build.logs.join('\n')).toBe(true)
    const page = join(dir, 'index.html')
    await Bun.write(page, '<!doctype html><div id="root"></div><script type="module" src="./project-coordination-keyboard.js"></script>')
    for (const [width, height] of [[390, 844], [1280, 900]]) {
      const profile = join(dir, `profile-${width}`)
      const proc = Bun.spawn([chromium!, '--headless', '--disable-gpu', '--no-first-run', '--no-sandbox', '--allow-file-access-from-files', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdout: 'ignore', stderr: 'ignore' })
      try {
        let port = ''
        for (let i = 0; i < 100 && !port; i++) {
          try { port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]! } catch { await Bun.sleep(100) }
        }
        expect(port).not.toBe('')
        const target = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(pathToFileURL(page).href)}`, { method: 'PUT' })).json() as { webSocketDebuggerUrl: string }
        const ws = new WebSocket(target.webSocketDebuggerUrl)
        await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error('CDP connection failed')) })
        let sequence = 0
        async function command(method: string, params: object = {}) {
          const id = ++sequence
          const response: any = await new Promise((resolve, reject) => {
            const cleanup = () => {
              ws.removeEventListener('message', onMessage)
              ws.removeEventListener('close', onClose)
              ws.removeEventListener('error', onError)
            }
            const onClose = () => { cleanup(); reject(new Error('CDP connection closed')) }
            const onError = () => { cleanup(); reject(new Error('CDP connection error')) }
            const onMessage = (event: MessageEvent) => {
              let message: any
              try { message = JSON.parse(String(event.data)) } catch { cleanup(); reject(new Error('Invalid CDP response')); return }
              if (!message || typeof message !== 'object' || !Number.isSafeInteger(message.id) || message.id !== id) return
              cleanup()
              resolve(message)
            }
            ws.addEventListener('message', onMessage)
            ws.addEventListener('close', onClose)
            ws.addEventListener('error', onError)
            try { ws.send(JSON.stringify({ id, method, params })) } catch (error) { cleanup(); reject(error) }
          })
          if (response.error) throw new Error(JSON.stringify(response.error))
          if (!Object.hasOwn(response, 'result')) throw new Error(`CDP response missing result for ${method}`)
          return response.result
        }
        async function evaluate(expression: string) { return (await command('Runtime.evaluate', { expression, returnByValue: true })).result.value }
        async function until(expression: string) {
          for (let i = 0; i < 100; i++) { if (await evaluate(expression)) return; await Bun.sleep(50) }
          throw new Error(`Timed out: ${expression}`)
        }
        async function key(key: string, code: string, keyCode: number) {
          for (const type of ['keyDown', 'keyUp']) await command('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, ...(type === 'keyDown' && key === 'Enter' ? { text: '\r' } : {}) })
        }
        async function tabTo(expression: string) {
          for (let i = 0; i < 40; i++) {
            if (await evaluate(expression)) return
            await key('Tab', 'Tab', 9)
          }
          throw new Error(`Cannot tab to ${expression}; focused: ${await evaluate('document.activeElement?.outerHTML')}`)
        }
        const activeText = (text: string) => `document.activeElement?.textContent?.trim() === ${JSON.stringify(text)}`
        await command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
        await until('document.querySelectorAll("details summary").length >= 2')
        await tabTo('document.activeElement?.tagName === "SUMMARY" && document.activeElement.parentElement.textContent.includes("Reply brief")')
        await key('Enter', 'Enter', 13)
        await tabTo('document.activeElement?.tagName === "TEXTAREA"')
        expect(await evaluate('document.activeElement.labels?.[0]?.textContent?.includes("Reply to Hub")')).toBe(true)
        await command('Input.insertText', { text: 'Keyboard reply' })
        await key('Tab', 'Tab', 9)
        expect(await evaluate(activeText('Review reply'))).toBe(true)
        await key('Enter', 'Enter', 13)
        await until(activeText('Edit'))
        expect(await evaluate('document.querySelector("pre")?.textContent')).toBe('Keyboard reply')
        await key('Enter', 'Enter', 13)
        await until('document.activeElement?.tagName === "TEXTAREA"')
        await key('Tab', 'Tab', 9)
        await key('Enter', 'Enter', 13)
        await until(activeText('Edit'))
        await key('Tab', 'Tab', 9)
        expect(await evaluate(activeText('Submit reply'))).toBe(true)
        await key('Enter', 'Enter', 13)
        await until('window.reply === "Keyboard reply"')
        await until('document.activeElement?.tagName === "SUMMARY" && document.activeElement.parentElement.textContent.includes("Reply brief")')
        await tabTo('document.activeElement?.tagName === "SUMMARY" && document.activeElement.parentElement.textContent.includes("Completion brief")')
        await key('Enter', 'Enter', 13)
        await tabTo(activeText('Complete run'))
        await key('Enter', 'Enter', 13)
        await until(activeText('Cancel'))
        await key('Enter', 'Enter', 13)
        await until('document.activeElement?.tagName === "SUMMARY" && document.activeElement.parentElement.textContent.includes("Completion brief")')
        await tabTo(activeText('Complete run'))
        await key('Enter', 'Enter', 13)
        await until(activeText('Cancel'))
        await key('Tab', 'Tab', 9)
        expect(await evaluate(activeText('Confirm completion'))).toBe(true)
        await key('Enter', 'Enter', 13)
        await until('window.completed === "complete"')
        await until('document.activeElement?.tagName === "SUMMARY" && document.activeElement.parentElement.textContent.includes("Completion brief")')
        ws.close()
      } finally { proc.kill(); await proc.exited }
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
}, 90000)
