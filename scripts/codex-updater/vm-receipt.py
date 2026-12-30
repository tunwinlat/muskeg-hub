#!/usr/bin/env python3
"""Sanitize the qualified offline VM receipt for an exact checkout."""

import json, re, sys
from pathlib import Path
if len(sys.argv) != 4 or not re.fullmatch(r"[0-9a-f]{40}", sys.argv[3]) or not re.fullmatch(r"(?:0|[1-9][0-9]{0,2})", sys.argv[2]) or int(sys.argv[2]) > 255:
    raise SystemExit("invalid receipt arguments")
path = Path(sys.argv[1])
with path.open("rb") as stream: data = stream.read(4 * 1024 * 1024 + 1)
if len(data) > 4 * 1024 * 1024: raise SystemExit("host receipt exceeds limit")
lines = data.decode("utf-8", errors="replace").splitlines()
stages = ["qa-stage: host-preflight", "qa-stage: input-download", "qa-stage: image-verification", "qa-stage: media-staging", "qa-stage: vm-launch"]
media = {"input", "package-signature", "package-digest", "bun-archive", "checkout", "bun-version", "tracked-archive", "tracked-verify", "dependencies", "dependency-config", "installed-tree-verify", "iso"}
fixed = {"host free-space budget: >=12 GiB", "host boundary verified: runner IDs, sole KVM group, zero caps, no-new-privs, isolated netns", "offline VM QA passed: credential cases=11 live=8 skips=0"}
observed_stages = []
manifests = 0
for line in lines:
    if line in stages:
        observed_stages.append(line); print(line)
    elif line in fixed: print(line)
    elif any(line == "qa-media: " + item or line == "qa-media-failed: " + item for item in media): print(line)
    elif re.fullmatch(r"qa-media-npmrc-removed: (0|[1-9][0-9]{0,3})", line): print(line)
    elif re.fullmatch(r"qa-dependency: (size-monitor|size-monitor-vanished|budget|spawn|deadline|output-drain|illegal-instruction|lockfile|tls|dns|package-not-found|http-(401|403|404|429|500|502|503|504)|installer-other)", line): print(line)
    elif re.fullmatch(r"qa-dependency-exit: (-1[0-1][0-9]|-12[0-8]|-[1-9][0-9]?|0|[1-9][0-9]{0,2})", line) and -128 <= int(line.split(": ")[1]) <= 255: print(line)
    elif re.fullmatch(r"verified official cloud image sha256=[0-9a-f]{64}", line): print(line)
    elif re.fullmatch(r"seed sha256=[0-9a-f]{64}", line): print(line)
    elif line in {"offline VM QA failed: vm-timeout", "offline VM QA failed: vm-process-failure", "offline VM QA failed: vm-no-receipt"}: print(line)
    elif re.fullmatch(r"vm-progress: (supervisor-entered|suite-started|suite-returned) elapsed-seconds=(0|[1-9][0-9]{0,4})", line): print(line)
    elif re.fullmatch(r"offline VM QA failed: guest gate failed at (boot|payload|package|identity|identity-(devices|setup|drop|(serial|console|kernel|disk|supervisor|secret|cloud|seed)-(read|write))|controls|vendor-bwrap|suite|credential-skip(-((unknown|runtime-absent)|(start|control)-(execvp|loopback|userns|uid|egress|syscall|permission|other)))?|credential-summary)", line): print(line)
    elif line.startswith("offline VM input manifest: "):
        obj = json.loads(line.split(": ", 1)[1])
        keys = ("commit", "payload_sha256", "bun_archive_sha256", "bun_sha256", "lock_sha256", "bubblewrap_sha256")
        if obj.get("commit") != sys.argv[3] or any(not re.fullmatch(r"[0-9a-f]{64}", str(obj.get(k, ""))) for k in keys[1:]): raise SystemExit("invalid input manifest")
        if obj.get("bun_version") != "1.3.10" or obj.get("bun_archive_sha256") != "41201a8c5ee74a9dcbb1ce25a1104f1f929838b57a845aa78d98379b0ce7cde2" or obj.get("lock_sha256") != "359c13699c04740e6a28914db7f5cfe3aec1a030cecd714755d44aef5e4c824a" or obj.get("bubblewrap_version") != "0.6.1-1ubuntu0.3" or obj.get("bubblewrap_sha256") != "706763714e5d19fc7ab2572a6418506e3a4a5d5960e99309707b58117e6b40cb": raise SystemExit("unexpected pinned inputs")
        manifests += 1
        print("input receipt:", " ".join(k + "=" + obj[k] for k in keys))
if int(sys.argv[2]) == 0:
    image = "verified official cloud image sha256=c6a20ae560937359db570f9cd8e2be69671c3344eba122796ef769e78fbadd58"
    if observed_stages != stages or manifests != 1 or lines.count(image) != 1 or any(lines.count(item) != 1 for item in fixed) or len([line for line in lines if re.fullmatch(r"seed sha256=[0-9a-f]{64}", line)]) != 1: raise SystemExit("incomplete success receipt")
