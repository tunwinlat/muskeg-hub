import tls from 'node:tls'

const url = new URL(process.env.QA_WSS_URL)
if (url.protocol !== 'wss:' || url.hostname !== '127.0.0.1' || !url.port) throw new Error('Expected a loopback WSS endpoint')

function probe() {
  return new Promise((resolve) => {
    const socket = tls.connect({ host: url.hostname, port: Number(url.port), rejectUnauthorized: true })
    const finish = (result) => {
      socket.destroy()
      resolve(result)
    }
    socket.setTimeout(1500, () => finish('TIMEOUT'))
    socket.once('error', (error) => {
      finish(typeof error.code === 'string' && /^[A-Z_0-9]+$/.test(error.code) ? error.code : 'TLS_ERROR')
    })
    socket.once('secureConnect', () => finish(socket.authorized ? 'VERIFIED' : 'UNAUTHORIZED'))
  })
}

const attempts = []
for (let i = 0; i < 45; i++) {
  const result = await probe()
  attempts.push(result)
  if (result === 'VERIFIED') break
  await new Promise(resolve => setTimeout(resolve, 1000))
}
const verified = attempts.at(-1) === 'VERIFIED'
console.log(JSON.stringify({ verified, attempts }))
if (!verified) process.exitCode = 1
