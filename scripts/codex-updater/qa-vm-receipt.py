#!/usr/bin/env python3
"""Validate one bounded, supervisor-owned offline VM receipt.

This parser alone does not authenticate a guest. The VM launcher must keep the nonce
and serial device inaccessible to the test user and must not pass through guest output.
"""

import argparse
import re
import sys
from pathlib import Path

LIMIT = 1024 * 1024
MAGIC = "MUSKEG_CODEX_QA_V1"
HEX64 = re.compile(r"[0-9a-f]{64}\Z")
HEX40 = re.compile(r"[0-9a-f]{40}\Z")
FAIL_STAGES = {"boot", "payload", "package", "identity", "controls", "vendor-bwrap", "suite", "credential-skip", "credential-summary"}
FAIL_STAGES |= {"identity-devices", "identity-setup", "identity-drop"}
FAIL_STAGES |= {f"identity-{boundary}-{access}" for boundary in
                ("serial", "console", "kernel", "disk", "supervisor", "secret", "cloud", "seed")
                for access in ("read", "write")}
FAIL_STAGES |= {"credential-skip-unknown", "credential-skip-runtime-absent"}
FAIL_STAGES |= {f"credential-skip-{phase}-{category}" for phase in ("start", "control")
                for category in ("execvp", "loopback", "userns", "uid", "egress", "syscall", "permission", "other")}
SUMMARY = "credential-11-live8-skip0"


class NoReceiptError(ValueError):
    pass


def verify(path: Path, nonce: str, commit: str, payload: str) -> None:
    if not HEX64.fullmatch(nonce) or not HEX40.fullmatch(commit) or not HEX64.fullmatch(payload):
        raise ValueError("invalid expected receipt fields")
    with path.open("rb") as stream:
        data = stream.read(LIMIT + 1)
    if not data:
        raise NoReceiptError("missing receipt")
    if len(data) > LIMIT or not data.endswith(b"\n"):
        raise ValueError("oversized or incomplete serial receipt")
    try:
        text = data.decode("utf-8", errors="strict")
    except UnicodeDecodeError as exc:
        raise ValueError("invalid serial encoding") from exc
    # Count every line that starts with the magic, even malformed or wrong-nonce lines.
    # A candidate must not be able to inject a second plausible result.
    lines = [line for line in text.splitlines() if line.startswith(MAGIC)]
    if not lines:
        raise NoReceiptError("missing receipt")
    if len(lines) != 1:
        raise ValueError("missing or duplicate receipt")
    fields = lines[0].split(" ")
    if len(fields) != 7 or fields[:4] != [MAGIC, nonce, commit, payload]:
        raise ValueError("receipt mismatch")
    if fields[4:] == ["PASS", "complete", SUMMARY]:
        return
    if fields[4] == "FAIL" and fields[5] in FAIL_STAGES and fields[6] == "none":
        raise ValueError("guest gate failed at " + fields[5])
    raise ValueError("invalid receipt result")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("serial", type=Path)
    parser.add_argument("nonce")
    parser.add_argument("commit")
    parser.add_argument("payload")
    args = parser.parse_args()
    try:
        verify(args.serial, args.nonce, args.commit, args.payload)
    except (OSError, ValueError) as exc:
        print(f"offline VM receipt rejected: {exc}", file=sys.stderr)
        return 1
    print("offline VM receipt accepted")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
