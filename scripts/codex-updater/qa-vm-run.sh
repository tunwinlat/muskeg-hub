#!/usr/bin/env bash
# QA-only orchestrator. Run only on a disposable runner after independent review.
# Usage: qa-vm-run.sh <clean-source-checkout> <exact-commit>
set -euo pipefail
test "$#" = 2
source_root=$1
commit=$2
[[ "$commit" =~ ^[a-f0-9]{40}$ ]]
script_dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
scratch=$(mktemp -d)
chmod 0700 "$scratch"
echo 'qa-stage: host-preflight'
/usr/bin/python3 -I -c 'import shutil,sys; available=shutil.disk_usage(sys.argv[1]).free; print("host free-space budget: >=12 GiB" if available >= 12 * 1024**3 else "host free-space budget unavailable"); sys.exit(0 if available >= 12 * 1024**3 else 1)' "$scratch"
identity=$(/usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 /usr/bin/python3 -I "$script_dir/qa-vm-identity.py")
read -r uid gid kvm_gid original_netns <<< "$identity"
for tool in /usr/bin/qemu-system-x86_64 /usr/bin/qemu-img /usr/bin/genisoimage /usr/bin/gpgv /usr/bin/git /usr/bin/curl; do
  test -x "$tool"
done
test -r /usr/share/keyrings/ubuntu-cloudimage-keyring.gpg
test -r /usr/share/keyrings/ubuntu-archive-keyring.gpg
/usr/bin/qemu-system-x86_64 --version | /usr/bin/head -n 1
/usr/bin/qemu-img --version | /usr/bin/head -n 1
/usr/bin/sha256sum /usr/bin/qemu-system-x86_64 /usr/bin/qemu-img /usr/bin/genisoimage

# The source and npm downloads occur before the offline VM starts. No ambient
# token, user configuration, npm credential or lifecycle script is passed to Bun.
image_base=https://cloud-images.ubuntu.com/minimal/releases/jammy/release-20261216
archive_base=https://archive.ubuntu.com/ubuntu
echo 'qa-stage: input-download'
fetch() {
  (
    ulimit -f "$((($3 + 1023) / 1024))"
    /usr/bin/env -i HOME="$scratch" PATH=/usr/bin:/bin LANG=C.UTF-8 \
      /usr/bin/curl -q -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 20 --max-time 600 --max-filesize "$3" "$1" -o "$2"
  )
  /usr/bin/python3 -I -c 'import os,sys; sys.exit(0 if os.path.getsize(sys.argv[1]) <= int(sys.argv[2]) else 1)' "$2" "$3"
}
fetch "$image_base/SHA256SUMS" "$scratch/SHA256SUMS" 2097152
fetch "$image_base/SHA256SUMS.gpg" "$scratch/SHA256SUMS.gpg" 16384
fetch "$image_base/ubuntu-22.04-minimal-cloudimg-amd64.img" "$scratch/image.img" 402653184
fetch "$archive_base/dists/jammy-updates/InRelease" "$scratch/InRelease" 2097152
fetch "$archive_base/dists/jammy-updates/main/binary-amd64/Packages.xz" "$scratch/Packages.xz" 67108864
fetch "$archive_base/pool/main/b/bubblewrap/bubblewrap_0.6.1-1ubuntu0.3_amd64.deb" "$scratch/bubblewrap.deb" 4194304
fetch https://github.com/oven-sh/bun/releases/download/bun-v1.3.10/bun-linux-x64-baseline.zip "$scratch/bun.zip" 67108864

echo 'qa-stage: image-verification'
/usr/bin/env -i HOME="$scratch" TMPDIR="$scratch" PATH=/usr/bin:/bin LANG=C.UTF-8 \
  /usr/bin/python3 -I "$script_dir/qa-vm-image.py" --manifest "$scratch/SHA256SUMS" \
  --signature "$scratch/SHA256SUMS.gpg" --image "$scratch/image.img"
echo 'qa-stage: media-staging'
stage=$(/usr/bin/env -i HOME="$scratch" TMPDIR="$scratch" PATH=/usr/bin:/bin LANG=C.UTF-8 \
  /usr/bin/python3 -I "$script_dir/qa-vm-stage.py" --source "$source_root" --commit "$commit" \
  --bun-archive "$scratch/bun.zip" --inrelease "$scratch/InRelease" --index "$scratch/Packages.xz" \
  --package "$scratch/bubblewrap.deb" --output "$scratch/payload.iso" | /usr/bin/tail -n 1)
printf 'offline VM input manifest: %s\n' "$stage"
payload_sha=$(printf '%s\n' "$stage" | /usr/bin/python3 -I -c 'import json,sys; print(json.load(sys.stdin)["payload_sha256"])')

# The only temporary privilege is a process-only supplemental kvm group. There are
# no device, udev, account or global runner changes. QEMU itself runs unprivileged,
# capability-free, no-new-privs, in a fresh host network namespace without a NIC.
echo 'qa-stage: vm-launch'
/usr/bin/sudo -n /usr/bin/env -i PATH=/usr/bin:/bin LANG=C.UTF-8 \
  /usr/bin/unshare --net -- /usr/bin/setpriv --reuid="$uid" --regid="$gid" --groups="$kvm_gid" \
    --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs \
    /usr/bin/python3 -I "$script_dir/qa-vm-launch.py" --image "$scratch/image.img" \
      --image-manifest "$scratch/SHA256SUMS" --image-signature "$scratch/SHA256SUMS.gpg" \
      --payload "$scratch/payload.iso" --payload-sha256 "$payload_sha" --commit "$commit" \
      --expected-uid "$uid" --expected-gid "$gid" --expected-kvm-gid "$kvm_gid" \
      --original-netns "$original_netns"
