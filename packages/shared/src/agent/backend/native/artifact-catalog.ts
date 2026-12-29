import type { NativeProvider } from './types.ts'

export interface NativeArtifact {
  platform: NodeJS.Platform
  arch: NodeJS.Architecture
  version: string
  url: string
  size: number
  algorithm: 'sha256' | 'sha512'
  digest: string
  format: 'executable' | 'antigravity-tar'
}

// Pinned from the official Antigravity platform manifests and Meta's versioned
// release manifest. Catalog changes are reviewed with the matching protocol probe.
const googleVersion = '1.6.4'
const googleStorage = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512/'
function google(platform: NodeJS.Platform, arch: NodeJS.Architecture, artifact: string, size: number, digest: string): NativeArtifact {
  return {
    platform, arch, version: googleVersion, url: googleStorage + artifact, size, digest,
    algorithm: 'sha512', format: platform === 'win32' ? 'executable' : 'antigravity-tar',
  }
}

const museVersion = '1.5.5-R11585.1'
function meta(platform: NodeJS.Platform, arch: NodeJS.Architecture, artifact: string, size: number, digest: string): NativeArtifact {
  return {
    platform, arch, version: museVersion,
    url: 'https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=' + museVersion + '&file=' + artifact,
    size, digest, algorithm: 'sha256', format: 'executable',
  }
}

const catalog: Record<NativeProvider, readonly NativeArtifact[]> = {
  antigravity: [
    google('linux', 'x64', 'linux-x64/cli_linux_x64.tar.gz', 133361554, 'ec5844c3130cd78b9ccdb10ec9bf6f6ec960933b4cc3efe7c23c6a80b4635591d2a4b3cc9d8e25c5afe0b60adddca3452cbea67112bade42f09240ad5e1d3272'),
    google('win32', 'x64', 'windows-x64/cli_windows_x64.exe', 335365632, '23a63ac81eac53b55b62f41638b684a38c80a961a875999e71a14279e6e338582264a270c1fa09871006522839c3af8dd1e22a980f14e6e6728c90fced14bb2c'),
    google('darwin', 'arm64', 'darwin-arm/cli_mac_arm64.tar.gz', 113847356, 'e250fdfbb7203499e66f1516668378a42695ce4500808cfc2bed571579c0f567d66fd7918c60782021685642cf4ac1ccb371f8785e5b3c69b6ea97b6b43c31e9'),
    google('darwin', 'x64', 'darwin-x64/cli_mac_x64.tar.gz', 122288085, '722eef2cb110c311eda0ea161cc87234d87591f52c3af3c87f4f1c64071fd4cbcf273ac4f4670f06d2f17dfc2dfaa493c0eccf3b672d58e97453da4eddc68d3e'),
  ],
  muse: [
    meta('linux', 'x64', 'muse-x86-linux', 562870904, 'cd34211ca3e22a1847108c0ea2631a54f5e682b5c4ccda2312443685cde409af'),
    meta('win32', 'x64', 'muse-x86-windows.exe', 424959224, '99312f8592c9cc94ff487e289b81b4828487a3832cbc926ccb214e3dec9445a4'),
    meta('darwin', 'arm64', 'muse-aarch64-macos', 574962384, '5912277c370f588216b182d2df9b747cf0cfe019cb68d4b3ea5b4a4642bde272'),
    meta('darwin', 'x64', 'muse-x86-macos', 603233152, '090887eea7ddd74cad650fb4974d35492e21fcb2daabfda57f93570dcdfec41e'),
  ],
}

export function nativeArtifact(provider: NativeProvider): NativeArtifact | undefined {
  return catalog[provider].find(candidate => candidate.platform === process.platform && candidate.arch === process.arch)
}
