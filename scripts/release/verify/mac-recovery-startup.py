"""Exercise the unmodified Electron entry point from a mounted QA DMG copy."""

import hashlib
import os
from pathlib import Path
import shlex
import signal
import socket
import stat
import subprocess
import sys


REFUSAL = b"Protected delegation recovery profile requires an operator. Legacy startup is unavailable."
FENCE = ".delegation-recovery-required"
DIRECTORY = ".delegation-recovery"


def snapshot(profile):
    entries = {}
    for path in [profile, *sorted(profile.rglob("*"))]:
        info = path.lstat()
        digest = hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None
        entries[path.relative_to(profile)] = (stat.S_IMODE(info.st_mode), info.st_ino, info.st_mtime_ns, digest)
    return entries


def isolated_environment(case):
    home = case / "home"
    temporary = case / "tmp"
    for path in (home, temporary):
        path.mkdir(parents=True)
    return {
        "HOME": str(home),
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        "TMPDIR": str(temporary),
        "SHELL": "/bin/zsh",
        "MUSKEG_DISABLE_UPDATES": "1",
    }


def launch(executable, case, env, *args):
    with (case / "stdout.log").open("wb") as stdout, (case / "stderr.log").open("wb") as stderr:
        return subprocess.Popen(
            [executable, f"--user-data-dir={case / 'electron-data'}", *args],
            cwd=case, env=env, stdout=stdout, stderr=stderr, start_new_session=True,
        )


def stop(process):
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        process.wait(timeout=8)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid, signal.SIGKILL)
        process.wait(timeout=5)


def refused_before_writes(executable, case, marker, thin, from_shell):
    env = isolated_environment(case)
    profile = case / "synthetic recovery profile"
    profile.mkdir()
    if marker == DIRECTORY:
        (profile / marker).mkdir()
        (profile / marker / "sentinel").write_text("synthetic prototype receipt\n")
    else:
        (profile / marker).write_text("synthetic startup fence\n")
    if thin:
        env["CRAFT_SERVER_URL"] = "ws://127.0.0.1:1"
    if from_shell:
        shell = case / "synthetic login shell"
        shell.write_text('#!/bin/sh\nexec /bin/zsh "$@"\n')
        shell.chmod(0o700)
        env["SHELL"] = str(shell)
        (Path(env["HOME"]) / ".zshenv").write_text(
            f"export MUSKEG_CONFIG_DIR={shlex.quote(str(profile))}\n"
        )
    else:
        env["MUSKEG_CONFIG_DIR"] = str(profile)

    before = snapshot(profile)
    process = launch(executable, case, env)
    try:
        exit_code = process.wait(timeout=20)
    finally:
        stop(process)
    stderr = (case / "stderr.log").read_bytes().splitlines()
    home = Path(env["HOME"])
    if exit_code != 1 or REFUSAL not in stderr:
        raise RuntimeError("expected the first-entry recovery refusal")
    if snapshot(profile) != before:
        raise RuntimeError("the protected profile changed")
    for path in (
        case / "electron-data", home / ".craft-agent",
        home / "Library/Application Support/Muskeg Hub",
        home / "Library/Application Support/Craft Agents",
        home / "Library/Logs/Muskeg Hub",
    ):
        if path.exists():
            raise RuntimeError("startup wrote outside the protected profile")


def default_startup(executable, case, helper, version):
    env = isolated_environment(case)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = str(listener.getsockname()[1])
    process = launch(
        executable, case, env,
        "--remote-debugging-address=127.0.0.1", f"--remote-debugging-port={port}",
    )
    try:
        cdp = ["node", helper, port]
        subprocess.run([*cdp, "wait-ready", "120"], check=True, timeout=185)
        subprocess.run(
            ["/usr/sbin/lsof", "-a", "-p", str(process.pid), "-iTCP:" + port, "-sTCP:LISTEN"],
            check=True, timeout=10, stdout=subprocess.DEVNULL,
        )
        actual = subprocess.check_output([*cdp, "version"], text=True, timeout=65).strip()
        if actual != version or process.poll() is not None:
            raise RuntimeError("unexpected packaged renderer identity")
        subprocess.run([*cdp, "codex-runtime", "ready"], check=True, timeout=65)
    finally:
        stop(process)


def main():
    executable, scratch, helper, version, receipt = sys.argv[1:]
    root = Path(scratch).resolve()
    root.mkdir(mode=0o700)
    with Path(receipt).open("a") as results:
        for mode in ("embedded", "thin"):
            for name, marker, from_shell in (
                ("fence", FENCE, False),
                ("directory", DIRECTORY, False),
                ("spaced-shell", FENCE, True),
            ):
                case = f"{mode}-{name}"
                try:
                    refused_before_writes(executable, root / case, marker, mode == "thin", from_shell)
                except Exception:
                    print(f"{case}=fail", file=results, flush=True)
                    raise
                print(f"{case}=pass", file=results, flush=True)
        try:
            default_startup(executable, root / "default", helper, version)
        except Exception:
            print("default-startup=fail", file=results, flush=True)
            raise
        print("default-startup=pass", file=results, flush=True)


if __name__ == "__main__":
    main()
