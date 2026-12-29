#!/usr/bin/env python3
"""Verify the guest Bubblewrap package against the signed Ubuntu Jammy index."""

import argparse
import hashlib
import lzma
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ARCHIVE_KEYRING = "/usr/share/keyrings/ubuntu-archive-keyring.gpg"
INDEX_PATH = "main/binary-amd64/Packages.xz"
VERSION = "0.6.1-1ubuntu0.3"
PACKAGE_SHA256 = "706763714e5d19fc7ab2572a6418506e3a4a5d5960e99309707b58117e6b40cb"
HEX64 = re.compile(r"[0-9a-f]{64}\Z")


def bounded(path: Path, limit: int) -> bytes:
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError("input too large")
    return data


def parse_release(data: bytes) -> tuple[str, int]:
    text = data.decode("utf-8", errors="strict")
    if text.count("\nOrigin: Ubuntu\n") != 1 or text.count("\nSuite: jammy-updates\n") != 1:
        raise ValueError("unexpected Ubuntu release")
    match = re.search(r"(?m)^SHA256:\s*\n((?:[ \t]+[^\n]+\n)+)", text)
    if not match:
        raise ValueError("missing signed SHA256 index")
    records = []
    for line in match.group(1).splitlines():
        fields = line.split()
        if len(fields) == 3 and fields[2] == INDEX_PATH:
            records.append((fields[0], int(fields[1])))
    if len(records) != 1 or not HEX64.fullmatch(records[0][0]):
        raise ValueError("ambiguous signed package index")
    return records[0]


def parse_package(data: bytes) -> tuple[str, int]:
    text = data.decode("utf-8", errors="strict")
    matches = []
    for paragraph in text.split("\n\n"):
        fields = {}
        for line in paragraph.splitlines():
            if line[:1].isspace() or ": " not in line:
                continue
            key, value = line.split(": ", 1)
            if key in fields:
                raise ValueError("duplicate package field")
            fields[key] = value
        if fields.get("Package") == "bubblewrap" and fields.get("Version") == VERSION and fields.get("Architecture") == "amd64":
            matches.append(fields)
    if len(matches) != 1:
        raise ValueError("pinned Bubblewrap package not uniquely present")
    entry = matches[0]
    if not entry.get("Filename", "").startswith("pool/main/b/bubblewrap/") or not HEX64.fullmatch(entry.get("SHA256", "")):
        raise ValueError("invalid Bubblewrap metadata")
    return entry["SHA256"], int(entry["Size"])


def verify_files(release: Path, index: Path, package: Path) -> str:
    release_data = bounded(release, 2 * 1024 * 1024)
    expected, size = parse_release(release_data)
    compressed = bounded(index, 64 * 1024 * 1024)
    if len(compressed) != size or hashlib.sha256(compressed).hexdigest() != expected:
        raise ValueError("package index digest mismatch")
    with lzma.open(index, "rb") as stream:
        data = stream.read(256 * 1024 * 1024 + 1)
    if len(data) > 256 * 1024 * 1024:
        raise ValueError("decompressed package index too large")
    package_sha, package_size = parse_package(data)
    package_data = bounded(package, 4 * 1024 * 1024)
    if (package_sha != PACKAGE_SHA256 or len(package_data) != package_size
            or hashlib.sha256(package_data).hexdigest() != package_sha):
        raise ValueError("Bubblewrap package digest mismatch")
    return package_sha


def verify_signature(release: Path) -> None:
    with tempfile.TemporaryDirectory(prefix="codex-qa-gpg-") as home:
        check = subprocess.run(["/usr/bin/gpgv", "--homedir", home, "--status-fd", "1", "--keyring", ARCHIVE_KEYRING,
                                str(release)], check=True, stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": home})
    if b"[GNUPG:] VALIDSIG " not in check.stdout:
        raise ValueError("missing valid Ubuntu archive signature")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inrelease", type=Path, required=True)
    parser.add_argument("--index", type=Path, required=True)
    parser.add_argument("--package", type=Path, required=True)
    args = parser.parse_args()
    try:
        verify_signature(args.inrelease)
        package_sha = verify_files(args.inrelease, args.index, args.package)
    except (OSError, ValueError, UnicodeError, lzma.LZMAError, subprocess.SubprocessError) as exc:
        print(f"offline VM package verification failed: {exc}", file=sys.stderr)
        return 1
    print(f"bubblewrap {VERSION} sha256={package_sha}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
