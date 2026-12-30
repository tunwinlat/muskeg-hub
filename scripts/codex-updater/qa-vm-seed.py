#!/usr/bin/env python3
"""Build a credential-free NoCloud seed for the QA-only offline VM."""

import argparse
import base64
import hashlib
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

HEX64 = re.compile(r"[0-9a-f]{64}\Z")
HEX40 = re.compile(r"[0-9a-f]{40}\Z")
GENISOIMAGE = "/usr/bin/genisoimage"


def cloud_config(supervisor: bytes, executor: bytes, fixture: bytes, nonce: str, commit: str, payload: str) -> str:
    if not HEX64.fullmatch(nonce) or not HEX40.fullmatch(commit) or not HEX64.fullmatch(payload):
        raise ValueError("invalid seed fields")
    def root_file(name: str, data: bytes, mode: str) -> dict[str, str]:
        return {"path": "/root/codex-qa/" + name, "owner": "root:root", "permissions": mode,
                "encoding": "b64", "content": base64.b64encode(data).decode("ascii")}
    config = {
        "users": [], "disable_root": True, "ssh_pwauth": False,
        "ssh_deletekeys": True, "ssh_genkeytypes": [],
        "package_update": False, "package_upgrade": False,
        "write_files": [root_file("supervisor.sh", supervisor, "0700"),
                        root_file("executor.py", executor, "0700"),
                        root_file("fixture.py", fixture, "0700"),
                        root_file("nonce", (nonce + "\n").encode(), "0400"),
                        root_file("commit", (commit + "\n").encode(), "0400"),
                        root_file("payload-sha256", (payload + "\n").encode(), "0400")],
        "runcmd": [["/usr/bin/bash", "/root/codex-qa/supervisor.sh"]],
    }
    return "#cloud-config\n" + json.dumps(config, separators=(",", ":")) + "\n"


def build(output: Path, nonce: str, commit: str, payload_sha256: str) -> str:
    if output.exists():
        raise ValueError("seed output already exists")
    supervisor = Path(__file__).with_name("qa-vm-guest.sh").read_bytes()
    executor = Path(__file__).with_name("qa-vm-guest-exec.py").read_bytes()
    fixture = Path(__file__).with_name("qa-vm-fixture.py").read_bytes()
    data = cloud_config(supervisor, executor, fixture, nonce, commit, payload_sha256)
    with tempfile.TemporaryDirectory(prefix="codex-qa-seed-") as directory:
        root = Path(directory)
        (root / "user-data").write_text(data, encoding="utf-8")
        (root / "meta-data").write_text("instance-id: codex-qa-v1\nlocal-hostname: codex-qa\n", encoding="utf-8")
        (root / "network-config").write_text("version: 2\nethernets: {}\n", encoding="utf-8")
        subprocess.run([GENISOIMAGE, "-quiet", "-output", str(output.resolve()), "-volid", "cidata",
                        "-joliet", "-rock", "-uid", "0", "-gid", "0", "-file-mode", "0600",
                        "-dir-mode", "0700", str(root)], check=True, stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"})
    h = hashlib.sha256()
    with output.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--nonce", required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--payload-sha256", required=True)
    args = parser.parse_args()
    try:
        print(build(args.output, args.nonce, args.commit, args.payload_sha256))
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"offline VM seed failed: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
