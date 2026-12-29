#!/usr/bin/env python3
"""Verify the pinned official cloud image's signed checksum and full bytes."""

import argparse
import hashlib
import subprocess
import sys
import tempfile
from pathlib import Path

IMAGE = "ubuntu-22.04-minimal-cloudimg-amd64.img"
EXPECTED = "c6a20ae560937359db570f9cd8e2be69671c3344eba122796ef769e78fbadd58"
KEY = "D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81"
KEYRING = "/usr/share/keyrings/ubuntu-cloudimage-keyring.gpg"


def verify_manifest(manifest: Path, signature: Path, keyring: str = KEYRING) -> None:
    with tempfile.TemporaryDirectory(prefix="codex-qa-gpg-") as home:
        result = subprocess.run(["/usr/bin/gpgv", "--homedir", home, "--status-fd", "1", "--keyring", keyring,
                                 str(signature), str(manifest)], check=True, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": home})
    signatures = [line.split() for line in result.stdout.decode("ascii").splitlines()
                  if line.startswith("[GNUPG:] VALIDSIG ")]
    if len(signatures) != 1 or signatures[0][2] != KEY:
        raise ValueError("unexpected cloud image signing key")
    lines = manifest.read_text(encoding="ascii").splitlines()
    matches = [line.split() for line in lines if len(line.split()) == 2 and line.split()[1].lstrip("*") == IMAGE]
    if len(matches) != 1 or matches[0][0] != EXPECTED:
        raise ValueError("unexpected cloud image checksum")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--signature", type=Path, required=True)
    parser.add_argument("--image", type=Path, required=True)
    args = parser.parse_args()
    try:
        verify_manifest(args.manifest, args.signature)
        h = hashlib.sha256()
        with args.image.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                h.update(chunk)
        if h.hexdigest() != EXPECTED:
            raise ValueError("cloud image bytes do not match")
    except (OSError, ValueError, UnicodeError, subprocess.SubprocessError) as exc:
        print(f"offline VM image verification failed: {exc}", file=sys.stderr)
        return 1
    print(f"verified official cloud image sha256={EXPECTED}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
