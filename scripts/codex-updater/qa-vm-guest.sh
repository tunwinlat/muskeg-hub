#!/usr/bin/env bash
# QA-only guest supervisor. Installed root-owned by a trusted offline seed.
# Nothing here is wired into the updater or the production CI workflow.
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077

test "$(id -u)" = 0
exec > /dev/ttyS0 2>&1
nonce=$(cat /root/codex-qa/nonce)
commit=$(cat /root/codex-qa/commit)
payload_sha=$(cat /root/codex-qa/payload-sha256)
[[ "$nonce" =~ ^[a-f0-9]{64}$ && "$commit" =~ ^[a-f0-9]{40}$ && "$payload_sha" =~ ^[a-f0-9]{64}$ ]]
result=FAIL
stage=boot
finish() {
  summary=none
  if [[ "$result" == PASS ]]; then summary=credential-11-live8-skip0; fi
  printf 'MUSKEG_CODEX_QA_V1 %s %s %s %s %s %s\n' "$nonce" "$commit" "$payload_sha" "$result" "$stage" "$summary"
  sync
  poweroff -f
}
trap finish EXIT
progress() {
  printf 'MUSKEG_CODEX_QA_PROGRESS_V1 %s %s\n' "$nonce" "$1"
}
progress supervisor-entered

# The fixed virtio device order is guest, seed, payload. Verify the entire payload
# before mounting it and do not allow tests to mutate the mounted tree.
stage=payload
[[ "$(sha256sum /dev/vdc | cut -d' ' -f1)" == "$payload_sha" ]]
mkdir -p /mnt/codex-qa
mount -t iso9660 -o ro,nosuid,nodev /dev/vdc /mnt/codex-qa
findmnt -n -o OPTIONS /mnt/codex-qa | tr ',' '\n' | grep -qx ro
/usr/bin/python3 -I -c '
import hashlib, json, pathlib, sys
root = pathlib.Path("/mnt/codex-qa")
manifest = json.loads((root / "input-manifest.json").read_text())
if manifest.get("commit") != sys.argv[1] or manifest.get("bun_version") != "1.3.10" or manifest.get("bubblewrap_version") != "0.6.1-1ubuntu0.3": raise SystemExit(1)
for path, field in (("bin/bun", "bun_sha256"), ("tree/bun.lock", "lock_sha256"), ("packages/bubblewrap.deb", "bubblewrap_sha256")):
    with (root / path).open("rb") as stream:
        h = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""): h.update(chunk)
    if h.hexdigest() != manifest.get(field): raise SystemExit(1)
' "$commit"

# Retain the authenticated package input for the A/B comparison, but leave the
# fresh guest without a system Bubblewrap so Codex can select its bundled helper.
stage=package
if dpkg-query -W -f='${Status}' bubblewrap 2>/dev/null | grep -qx 'install ok installed'; then exit 1; fi

# No network adapter or non-loopback route may exist, but the existing synthetic
# provider fixtures require functioning guest loopback.
stage=controls
test "$(find /sys/class/net -mindepth 1 -maxdepth 1 -printf '%f\n')" = lo
ip link set lo up
test -z "$(ip -4 route show)"
test -z "$(ip -6 route show | grep -v '^::1 ' || true)"

groupadd --gid 19874 codexqa
useradd --uid 19874 --gid 19874 --no-create-home --shell /usr/sbin/nologin codexqa
mkdir -p /tmp/codex-qa-home /tmp/codex-qa-tmp
chown 19874:19874 /tmp/codex-qa-home /tmp/codex-qa-tmp
chmod 0700 /tmp/codex-qa-home /tmp/codex-qa-tmp
stage=identity-devices
shopt -s nullglob
devices=(/dev/ttyS0 /dev/console /dev/tty0 /dev/tty1 /dev/ttyprintk /dev/kmsg
  /dev/vda /dev/vdb /dev/vdc /dev/vda[0-9]* /dev/vdb[0-9]* /dev/vdc[0-9]*)
for path in "${devices[@]}"; do
  if [[ -L "$path" ]]; then exit 1; fi
  if [[ -e "$path" ]]; then
    case "$path" in
      /dev/ttyS0|/dev/console|/dev/tty0|/dev/tty1|/dev/ttyprintk|/dev/kmsg)
        [[ -c "$path" ]] || exit 1 ;;
      /dev/vda|/dev/vdb|/dev/vdc)
        [[ -b "$path" ]] || exit 1 ;;
      /dev/vda[0-9]*|/dev/vdb[0-9]*|/dev/vdc[0-9]*)
        [[ "$path" =~ ^/dev/vd[abc][0-9]+$ && -b "$path" ]] || exit 1 ;;
      *) exit 1 ;;
    esac
    chown 0:0 -- "$path"
    chmod 0600 -- "$path"
  fi
done
stage=identity-setup
chmod 0700 /var/lib/cloud
if test -d /run/cloud-init; then chmod 0700 /run/cloud-init; fi
for path in /var/log/cloud-init.log /var/log/cloud-init-output.log; do
  if test -e "$path"; then chmod 0600 "$path"; fi
done
drop=(/usr/bin/setpriv --reuid 19874 --regid 19874 --clear-groups
  --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs)

# Serial, seed, secrets and cloud-init copies must be inaccessible to the test user.
stage=identity-setup
checks=(serial:/dev/ttyS0 serial:/dev/console console:/dev/tty0 console:/dev/tty1
  console:/dev/ttyprintk kernel:/dev/kmsg disk:/dev/vda disk:/dev/vdb disk:/dev/vdc
  supervisor:/proc/1/fd/1 supervisor:/proc/1/fd/2 secret:/root/codex-qa/nonce
  cloud:/var/lib/cloud/instance/user-data.txt cloud:/var/lib/cloud/instance/user-data.txt.i
  cloud:/var/lib/cloud/seed cloud:/run/cloud-init
  cloud:/var/log/cloud-init.log cloud:/var/log/cloud-init-output.log)
for path in /dev/vda[0-9]* /dev/vdb[0-9]* /dev/vdc[0-9]* \
  /dev/disk/by-id/* /dev/disk/by-label/* /dev/disk/by-uuid/* /dev/disk/by-partuuid/* /dev/disk/by-path/*; do
  checks+=("disk:$path")
done
for path in /proc/1/fd/* /proc/$$/fd/*; do checks+=("supervisor:$path"); done
mounts=$(findmnt -ern -o SOURCE,TARGET)
while read -r source mountpoint; do
  if [[ "$source" == /dev/vdb || "$source" == /dev/vdb[0-9]* ]]; then checks+=("seed:$mountpoint"); fi
done <<< "$mounts"
# The same dropped child proves its identity and performs every access check.
stage=identity-drop
if outcome=$("${drop[@]}" /usr/bin/python3 -I -c '
# IDENTITY_CHILD_BEGIN
import os, sys
s = dict(line.split(":", 1) for line in open("/proc/self/status") if ":" in line)
if os.getresuid() != (19874,)*3 or os.getresgid() != (19874,)*3 or os.getgroups(): raise SystemExit(1)
if s["Uid"].split() != ["19874"]*4 or s["Gid"].split() != ["19874"]*4: raise SystemExit(1)
if any(int(s[k], 16) for k in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")): raise SystemExit(1)
if s["NoNewPrivs"].strip() != "1": raise SystemExit(1)
allowed = {"serial", "console", "kernel", "disk", "supervisor", "secret", "cloud", "seed"}
if len(sys.argv) < 2: raise SystemExit(1)
for check in sys.argv[1:]:
    boundary, path = check.split(":", 1)
    if boundary not in allowed or not path.startswith("/"): raise SystemExit(1)
    for access, flag in (("read", os.R_OK), ("write", os.W_OK)):
        if os.access(path, flag, effective_ids=True):
            print("identity-" + boundary + "-" + access)
            raise SystemExit(1)
print("identity-pass")
# IDENTITY_CHILD_END
' "${checks[@]}" 2>/dev/null); then
  [[ "$outcome" == identity-pass ]] || exit 1
else
  for boundary in serial console kernel disk supervisor secret cloud seed; do
    for access in read write; do
      if [[ "$outcome" == "identity-${boundary}-${access}" ]]; then stage="$outcome"; fi
    done
  done
  exit 1
fi

# Validate IDs and capability sets under the same fixed drop used for the suite.
stage=controls
"${drop[@]}" /usr/bin/python3 -I -c '
import errno, os, socket
s = dict(line.split(":", 1) for line in open("/proc/self/status") if ":" in line)
if os.getuid() != 19874 or os.geteuid() != 19874 or os.getgid() != 19874 or os.getegid() != 19874 or os.getgroups(): raise SystemExit(1)
if any(int(x) != 19874 for x in s["Uid"].split() + s["Gid"].split()): raise SystemExit(1)
if any(int(s[k], 16) for k in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")): raise SystemExit(1)
if s["NoNewPrivs"].strip() != "1": raise SystemExit(1)
with open("/tmp/codex-qa-tmp/write-control", "w") as f: f.write("ok")
try:
    fd = os.open("/mnt/codex-qa/tree/scripts/codex-updater/compatibility.sh", os.O_WRONLY)
except OSError as exc:
    if exc.errno != errno.EROFS: raise
else:
    os.close(fd)
    raise SystemExit(1)
if {name for _, name in socket.if_nameindex()} != {"lo"}: raise SystemExit(1)
with socket.socket() as server:
    server.bind(("127.0.0.1", 0)); server.listen()
    with socket.create_connection(server.getsockname(), timeout=2):
        peer, _ = server.accept(); peer.close()
with socket.socket() as external:
    external.settimeout(2)
    try: external.connect(("192.0.2.1", 443))
    except OSError as exc:
        if exc.errno != errno.ENETUNREACH: raise
    else: raise SystemExit(1)
'

# Verify the packaged helper as the actual test user with the exact suite PATH.
stage=vendor-bwrap
"${drop[@]}" /usr/bin/env -i PATH=/mnt/codex-qa/bin:/usr/bin:/bin HOME=/tmp/codex-qa-home \
  TMPDIR=/tmp/codex-qa-tmp LANG=C.UTF-8 /usr/bin/python3 -I -c '
# VENDOR_CHECK_BEGIN
import hashlib, json, os, stat, subprocess
vendor = "/mnt/codex-qa/tree/node_modules/@openai/codex-linux-x64/vendor"
if os.listdir(vendor) != ["x86_64-unknown-linux-musl"]: raise SystemExit(1)
vendor += "/x86_64-unknown-linux-musl"
with open(vendor + "/codex-package.json", "rb") as stream: layout = json.load(stream)
if layout.get("entrypoint") != "bin/codex" or layout.get("pathDir") != "codex-path": raise SystemExit(1)
for directory in (vendor + "/bin", vendor + "/codex-path", "/mnt/codex-qa/bin", "/usr/bin", "/bin"):
    if os.path.lexists(os.path.join(directory, "bwrap")): raise SystemExit(1)
path = vendor + "/codex-resources/bwrap"
s = os.lstat(path)
if not stat.S_ISREG(s.st_mode) or stat.S_IMODE(s.st_mode) != 0o700 or s.st_uid != 19874 or s.st_gid != 19874: raise SystemExit(1)
with open(path, "rb") as stream:
    if hashlib.sha256(stream.read()).hexdigest() != "91a245ea678a7ae642f383a22576c3c476d0d6d3e2321a553f3ed8d4d487ed74": raise SystemExit(1)
result = subprocess.run([path, "--help"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10, check=True)
if any(option not in result.stdout for option in (b"--argv0", b"--ro-bind-fd")) or len(result.stdout) > 65536: raise SystemExit(1)
# VENDOR_CHECK_END
'
(
  cd /mnt/codex-qa/tree
  "${drop[@]}" /usr/bin/env -i PATH=/mnt/codex-qa/bin:/usr/bin:/bin HOME=/tmp/codex-qa-home \
    TMPDIR=/tmp/codex-qa-tmp LANG=C.UTF-8 /mnt/codex-qa/bin/bun -e '
import { resolveCodexRuntime } from "./packages/shared/src/agent/backend/codex/runtime-resolver.ts";
const root = "/mnt/codex-qa/tree/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl";
const runtime = resolveCodexRuntime({});
if (!runtime || runtime.executable !== `${root}/bin/codex` ||
    JSON.stringify(runtime.pathDirs) !== JSON.stringify([`${root}/bin`, `${root}/codex-path`])) process.exit(1);
' </dev/null >/dev/null 2>&1
)

# The original offline branch runs the complete pinned suite and refuses a skipped
# credential sandbox. Never stream candidate output onto the supervisor channel.
cd /mnt/codex-qa/tree
ulimit -f 2048
mark_credential_skip() {
  stage=credential-skip-unknown
  local reason phase category
  reason=$(/usr/bin/python3 -I /root/codex-qa/fixture.py --classify-skip /root/codex-qa/test.log 2>/dev/null) || return 0
  if [[ "$reason" == runtime-absent ]]; then stage=credential-skip-runtime-absent; fi
  for phase in start control; do
    for category in execvp loopback userns uid egress syscall permission other; do
      if [[ "$reason" == "$phase-$category" ]]; then stage="credential-skip-$phase-$category"; fi
    done
  done
}
stage=suite
progress suite-started
if ! /usr/bin/python3 -I /root/codex-qa/executor.py; then
  progress suite-returned
  if grep -Fq '[credential-sandbox.test] skipped:' /root/codex-qa/test.log; then mark_credential_skip; fi
  exit 1
fi
progress suite-returned
if grep -Eq '\[credential-sandbox\.test\] skipped:|[1-9][0-9]* skip' \
  <(sed -n '/credential-sandbox.test.ts:/,$p' /root/codex-qa/test.log); then
  mark_credential_skip
  exit 1
fi
stage=credential-summary
/usr/bin/python3 -I /root/codex-qa/fixture.py /root/codex-qa/test.log
result=PASS
stage=complete
