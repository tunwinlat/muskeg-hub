#!/usr/bin/env python3
"""Fail closed unless the pinned Linux credential fixture reports all 11 cases."""

import re
import sys
from pathlib import Path

HEADER = "packages/shared/src/agent/backend/codex/credential-sandbox.test.ts:"
LIVE = "#20 credential protection, live against the bundled Codex (linux) > "
EXPECTED = {
    "alias listing classification accepts only exact metadata",
    "#20 profile mapping > Explore and Ask/Guarded use the two sandboxed profiles; Execute is the unsandboxed one",
    "staging stays denied with broad, descendant and aliased writable roots",
    LIVE + "#203 denies new backup and WhatsApp files on a second shell command in the same turn",
    LIVE + "safe (muskeg-explore): commands can't read auth.json or Craft's secrets; ordinary paths stay readable",
    LIVE + "ask (muskeg-workspace): commands can't read auth.json or Craft's secrets; ordinary paths stay readable",
    LIVE + "guarded (muskeg-workspace): commands can't read auth.json or Craft's secrets; ordinary paths stay readable",
    LIVE + "both sandboxed profiles block Private file reads and listings, including aliases",
    LIVE + "both profiles deny staged upload writes and allow ordinary plans writes",
    LIVE + "known residual, by design: Execute (no sandbox) can read auth.json",
    LIVE + "a thread started with Craft's config applies its profile, and CODEX_HOME is not in command envs",
}
LIMIT = 2 * 1024 * 1024
SKIP_MARKER = "[credential-sandbox.test] skipped: "


def classify_skip(path: Path) -> str:
    """Classify a bounded fixture message without returning its contents."""
    with path.open("rb") as stream:
        data = stream.read(LIMIT + 1)
    if len(data) > LIMIT:
        return "unknown"
    text = data.decode("utf-8", errors="replace")
    if text.count(SKIP_MARKER) != 1:
        return "unknown"
    message = text.split(SKIP_MARKER, 1)[1][:2048].lower()
    if message.startswith("no bundled codex runtime for "):
        return "runtime-absent"
    if message.startswith("the codex sandbox can't run here (control exit "):
        phase = "control"
    elif message.startswith("the bundled codex app-server didn't start or refused command/exec ("):
        phase = "start"
    else:
        return "unknown"
    start = message.find("(")
    depth = 0
    end = None
    for index in range(start, len(message)):
        if message[index] == "(":
            depth += 1
        elif message[index] == ")":
            depth -= 1
            if depth == 0:
                end = index + 1
                break
    if end is None:
        return "unknown"
    message = message[:end]
    clues = (
        ("execvp", ("execvp",)),
        ("loopback", ("rtm_newaddr", "loopback")),
        ("userns", ("user namespace", "user namespaces", "newuidmap", "newgidmap")),
        ("uid", ("setresuid", "setresgid", "setuid", "setgid", "uid_map", "gid_map")),
        ("egress", ("enetunreach", "network is unreachable")),
        ("syscall", ("seccomp", "bad system call", "sigsys")),
        ("permission", ("operation not permitted", "permission denied", "eperm", "eacces")),
    )
    for category, needles in clues:
        if any(needle in message for needle in needles):
            return phase + "-" + category
    return phase + "-other"


def verify(path: Path) -> None:
    with path.open("rb") as stream:
        data = stream.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise ValueError("fixture log exceeds limit")
    text = data.decode("utf-8", errors="strict")
    if text.count(HEADER) != 1:
        raise ValueError("fixture header missing or duplicated")
    section = text.split(HEADER, 1)[1]
    if "[credential-sandbox.test] skipped:" in section or re.search(r"(?m)^\(skip\)|^\s*[1-9][0-9]* skip\s*$", section):
        raise ValueError("credential fixture skipped")
    passed = []
    for line in section.splitlines():
        if line.startswith("(pass) "):
            passed.append(re.sub(r" \[[0-9.]+(?:ms|s)\]$", "", line[len("(pass) "):]))
    if len(passed) != 11 or set(passed) != EXPECTED:
        raise ValueError("unexpected credential fixture cases")
    if len(re.findall(r"(?m)^\s*11 pass\s*$", section)) != 1 or len(re.findall(r"(?m)^\s*0 fail\s*$", section)) != 1:
        raise ValueError("unexpected credential fixture summary")
    if len(re.findall(r"(?m)^Ran 11 tests across 1 file\.", section)) != 1:
        raise ValueError("missing credential fixture completion")


def main() -> int:
    if len(sys.argv) == 3 and sys.argv[1] == "--classify-skip":
        try:
            print(classify_skip(Path(sys.argv[2])))
        except OSError:
            print("unknown")
        return 0
    if len(sys.argv) != 2:
        return 1
    try:
        verify(Path(sys.argv[1]))
    except (OSError, ValueError, UnicodeError):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
