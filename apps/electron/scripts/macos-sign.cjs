const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { sign } = require('app-builder-lib/out/codeSign/macCodeSign')

module.exports = async function signMac(options) {
  if (!options.identity || !options.keychain) {
    throw new Error('Protected signing requires an imported Developer ID identity')
  }
  const team = process.env.MACOS_SIGNING_TEAM_ID || ''
  if (!/^[A-Z0-9]{10}$/.test(team)) throw new Error('Missing expected signing Team ID')

  const claude = path.join(
    options.app,
    'Contents/Resources/app/node_modules/@anthropic-ai/claude-agent-sdk-binary/claude',
  )
  const defaultOptions = options.optionsForFile
  await sign({
    ...options,
    preAutoEntitlements: false,
    optionsForFile(file) {
      if (file === claude) {
        return {
          ...defaultOptions(file),
          entitlements: path.join(__dirname, '../build/entitlements.mac.claude.plist'),
        }
      }
      return defaultOptions(file)
    },
  })
  // Check the identity before the packager submits the app to Apple.
  const requirement = 'anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
  execFileSync('/usr/bin/codesign', [
    '--verify', '--strict',
    '--test-requirement=' + requirement + ' and certificate leaf[subject.OU] = "' + team + '"',
    options.app,
  ], { stdio: 'inherit' })
}
