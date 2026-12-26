const url = new URL(process.env.QA_WSS_URL)
url.protocol = 'https:'
const attempts = []
for (let i = 0; i < 45; i++) {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(1200) })
    await response.body?.cancel()
    attempts.push(`HTTPS_${response.status}`)
    break
  } catch (error) {
    const code = error.cause?.code ?? error.code
    attempts.push(typeof code === 'string' && /^[A-Z_0-9]+$/.test(code) ? code : 'REQUEST_FAILED')
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
}
const verified = attempts.at(-1)?.startsWith('HTTPS_') ?? false
console.log(JSON.stringify({ verified, attempts }))
if (!verified) process.exitCode = 1
