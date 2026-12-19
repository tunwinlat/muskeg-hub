#!/usr/bin/env bash
# Make a disposable ubuntu-24.04 runner a "stock host" for scripts/release/verify/linux-stock-host.sh (#129):
# FUSE 3 and /dev/fuse available, libfuse2 absent, plus Xvfb. Run it with sudo rights available (CI runner).
#
# Fails if libfuse.so.2 is still resolvable afterwards, so the launch can't pass on a host that quietly
# kept libfuse2 (the runner image may ship libfuse2t64).
set -euo pipefail

sudo apt-get update -qq
sudo apt-get install -y -qq --no-install-recommends fuse3 xvfb
# Remove libfuse2 if the image ships it. Both names: 24.04 renamed it libfuse2t64. "Not installed" is fine.
sudo apt-get purge -y -qq libfuse2 libfuse2t64 2>/dev/null || true
command -v fusermount3
ls -l /dev/fuse

if ldconfig -p | grep -F 'libfuse.so.2'; then
  echo "::error::libfuse.so.2 is still resolvable; a stock-host check must run without libfuse2 (#129)"
  exit 1
fi
echo "stock host ready: fusermount3 present, libfuse.so.2 not resolvable"
