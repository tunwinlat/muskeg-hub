import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeProvider, first, second, prompt } from './mac-chat-loopback.mjs'

test('loopback fixture sends a partial chunk before the final chunk and rejects other routes', async () => {
  const { server, state } = makeProvider()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const response = await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: prompt }] }) })
    const reader = response.body.getReader()
    const partial = new TextDecoder().decode((await reader.read()).value)
    assert.ok(partial.includes(first))
    assert.ok(!partial.includes(second))
    let rest = ''
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      rest += new TextDecoder().decode(chunk.value)
    }
    assert.ok(rest.includes(second))
    assert.ok(rest.includes('[DONE]'))
    assert.equal((await fetch(`${base}/unexpected`)).status, 404)
    assert.equal((await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: '{}' })).status, 400)
    const structured = await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: `synthetic session context\n\n${prompt}` }] }] }) })
    await structured.text()
    assert.deepEqual(state, { requests: 3, unexpected: 2, matchedPrompt: 2 })
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})
