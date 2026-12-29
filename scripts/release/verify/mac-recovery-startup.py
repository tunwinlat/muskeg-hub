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


def exit_status(process):
    try:
        code = process.wait(timeout=20)
        return f"exit-{code}" if code >= 0 else f"signal-{-code}"
    except subprocess.TimeoutExpired:
        return "timeout"
    finally:
        stop(process)


def user_data_state(case):
    path = case / "electron-data"
    if path.is_symlink():
        return "unexpected"
    if not path.exists():
        return "absent"
    if not path.is_dir():
        return "unexpected"
    return "populated" if any(path.iterdir()) else "empty"


def immediate_exit_control(electron, case, version, report):
    env = isolated_environment(case)
    app = case / "minimal-app"
    app.mkdir()
    (app / "package.json").write_text('{"main":"main.cjs"}\n')
    (app / "main.cjs").write_text(
        "require('node:fs').writeSync(2, `immediate-exit ${process.versions.electron}\\n`)\n"
        "process.exit(1)\n"
    )
    status = exit_status(launch(electron, case, env, str(app)))
    marker = f"immediate-exit {version}".encode()
    same_version = marker in (case / "stderr.log").read_bytes().splitlines()
    state = user_data_state(case)
    report("electron-control.exit", status)
    report("electron-control.version", "pass" if same_version else "fail")
    report("electron-control.user-data", state)
    if status != "exit-1" or not same_version or state not in ("absent", "empty"):
        raise RuntimeError("same-version Electron control failed")
    return state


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
    status = exit_status(launch(executable, case, env))
    stderr = (case / "stderr.log").read_bytes().splitlines()
    home = Path(env["HOME"])
    checks = {
        "exit": status,
        "refusal": "pass" if REFUSAL in stderr else "fail",
        "profile": "unchanged" if profile.is_dir() and snapshot(profile) == before else "changed",
        "user-data": user_data_state(case),
    }
    for label, path in (
        ("legacy-profile", home / ".craft-agent"),
        ("app-home", home / "Library/Application Support/Muskeg Hub"),
        ("legacy-app-home", home / "Library/Application Support/Craft Agents"),
        ("app-logs", home / "Library/Logs/Muskeg Hub"),
    ):
        checks[label] = "present" if path.exists() or path.is_symlink() else "absent"
    return checks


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
    executable, scratch, helper, version, receipt, electron, electron_version = sys.argv[1:]
    root = Path(scratch).resolve()
    root.mkdir(mode=0o700)
    with Path(receipt).open("a") as results:
        def report(key, value):
            print(f"{key}={value}", file=results, flush=True)

        control = None
        try:
            control = immediate_exit_control(electron, root / "control", electron_version, report)
        except Exception:
            report("electron-control", "fail")
        else:
            report("electron-control", "pass")
        failed = control is None
        for mode in ("embedded", "thin"):
            for name, marker, from_shell in (
                ("fence", FENCE, False),
                ("directory", DIRECTORY, False),
                ("spaced-shell", FENCE, True),
            ):
                case = f"{mode}-{name}"
                try:
                    checks = refused_before_writes(executable, root / case, marker, mode == "thin", from_shell)
                except Exception:
                    report(f"{case}.fixture", "error")
                    report(case, "fail")
                    failed = True
                    continue
                for key, value in checks.items():
                    report(f"{case}.{key}", value)
                passed = (
                    checks["exit"] == "exit-1"
                    and checks["refusal"] == "pass"
                    and checks["profile"] == "unchanged"
                    and all(checks[key] == "absent" for key in ("legacy-profile", "app-home", "legacy-app-home", "app-logs"))
                    and (checks["user-data"] == "absent" or (checks["user-data"] == "empty" and control == "empty"))
                )
                report(case, "pass" if passed else "fail")
                failed |= not passed
        try:
            default_startup(executable, root / "default", helper, version)
        except Exception:
            report("default-startup", "fail")
            failed = True
        else:
            report("default-startup", "pass")
        if failed:
            raise SystemExit(1)


if __name__ == "__main__":
    main()
