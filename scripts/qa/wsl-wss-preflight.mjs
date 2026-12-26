const url = new URL(process.env.WSL_FIXTURE_URL)
if (url.origin !== `wss://127.0.0.1:${url.port}`) throw new Error('Expected Windows loopback WSS')

function check() {
  return new Promise((resolve) => {
    const ws = new WebSocket(url)
    const deadline = setTimeout(() => finish('TIMEOUT'), 2000)
    function finish(result) {
      clearTimeout(deadline)
      resolve(result)
      ws.close()
    }
    ws.addEventListener('error', (event) => {
      const code = event.error?.cause?.code ?? event.error?.code
      finish(typeof code === 'string' && /^[A-Z_0-9]+$/.test(code) ? code : 'WSS_ERROR')
    }, { once: true })
    ws.addEventListener('message', ({ data }) => {
      finish(data === 'disposable-linux-wsl2' ? 'PASS' : 'UNEXPECTED_PAYLOAD')
    }, { once: true })
  })
}

const attempts = []
for (let i = 0; i < 20; i++) {
  const result = await check()
  attempts.push(result)
  if (result === 'PASS' || result === 'UNEXPECTED_PAYLOAD') break
  await new Promise(resolve => setTimeout(resolve, 1000))
}
const verified = attempts.at(-1) === 'PASS'
console.log(JSON.stringify({ tls: verified ? 'verified' : 'failed', guest: verified ? 'disposable-linux-wsl2' : null, client: process.platform, attempts }))
if (!verified) process.exitCode = 1
