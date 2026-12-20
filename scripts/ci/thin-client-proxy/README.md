# Thin client proxy verification

The hosted workflow runs the locked Electron binary on macOS and Windows. To run it locally with Node, Python 3.12, and OpenSSL on PATH:

```sh
bun install --frozen-lockfile
python -m pip install --require-hashes --only-binary=:all: --no-deps -r scripts/ci/thin-client-proxy/requirements.txt
node scripts/ci/thin-client-proxy/run.mjs
```

On Linux without a display, run the last command under `xvfb-run -a`.

- The default and explicit system-mode resolver probes report only whether Chromium returned DIRECT. A DIRECT result is a runner baseline. The workflow leaves OS settings alone and does not establish that Chromium discovers a configured OS proxy or WPAD.
- Fixed and PAC settings are injected into the test Electron session. The production WebSocket must send data through the loopback HTTP CONNECT and third-party pproxy listeners. Separate listeners exercise SOCKS4 with a documentation IPv4 address and SOCKS5 with a synthetic hostname, both mapped to the same loopback target. pproxy 2.7.9 does not implement SOCKS4a, which remains covered by the separate Node fixture.
- A Basic challenge must yield 407 in the production WebSocket, with no Chromium login event, no target connection and no application token. The standalone proxy agent receives 407, identifies Basic in its `onProxyAuth` callback, and retries once with synthetic credentials to complete a certificate-verified TLS WebSocket. Production uses the resolved proxy host and port to construct its agent and has no path for either Chromium prompt credentials or OS integrated credentials to reach that agent. The standalone test measures library capability only.

Each run uses a temporary Electron profile and generated trust anchor. The harness requires no proxy credentials or OS trust changes.
