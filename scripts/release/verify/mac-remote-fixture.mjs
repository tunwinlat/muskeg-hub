import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// All private key material remains inside the caller's private scratch directory.
export function createLoopbackTls(root) {
  const folder = join(root, 'tls')
  mkdirSync(folder, { mode: 0o700 })
  const path = name => join(folder, name)
  const command = (args) => {
    const run = spawnSync('openssl', args, { cwd: folder, stdio: 'ignore' })
    if (run.status !== 0) throw new Error('OpenSSL TLS fixture command failed')
  }
  writeFileSync(path('ca.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=ca\nprompt=no\n[dn]\nCN=QA ephemeral root\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n')
  writeFileSync(path('leaf.cnf'), 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n')
  command(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2', '-config', path('ca.cnf'), '-keyout', path('ca.key'), '-out', path('ca.pem')])
  command(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-subj', '/CN=localhost', '-keyout', path('server.key'), '-out', path('server.csr')])
  command(['x509', '-req', '-in', path('server.csr'), '-CA', path('ca.pem'), '-CAkey', path('ca.key'), '-CAcreateserial', '-out', path('server.pem'), '-days', '2', '-sha256', '-extfile', path('leaf.cnf')])
  command(['verify', '-CAfile', path('ca.pem'), '-verify_ip', '127.0.0.1', path('server.pem')])
  return { ca: path('ca.pem'), cert: path('server.pem'), key: path('server.key') }
}
