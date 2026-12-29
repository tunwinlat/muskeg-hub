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


def observe_exit(process):
    try:
        code = process.wait(timeout=20)
        if code < 0:
            return "signal"
        return "expected" if code == 1 else "unexpected"
    except subprocess.TimeoutExpired:
        return "timeout"
    finally:
        stop(process)


def path_state(path):
    if path.is_symlink():
        return "populated"
    if not path.exists():
        return "absent"
    if path.is_dir() and next(path.iterdir(), None) is None:
        return "empty"
    return "populated"


def immediate_exit_control(executable, case, electron_version):
    env = isolated_environment(case)
    app = case / "app"
    app.mkdir()
    (app / "package.json").write_text('{"main":"main.cjs"}\n')
    entry = app / "main.cjs"
    entry.write_text(
        'require("node:fs").writeSync(2, "immediate exit " + process.versions.electron + "\\n");\n'
        'process.exit(1);\n'
    )
    outcome = observe_exit(launch(executable, case, env, str(app)))
    stderr = (case / "stderr.log").read_bytes().splitlines()
    version_ok = f"immediate exit {electron_version}".encode() in stderr
    return outcome, version_ok, path_state(case / "electron-data")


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
    outcome = observe_exit(launch(executable, case, env))
    stderr = (case / "stderr.log").read_bytes().splitlines()
    home = Path(env["HOME"])
    app_paths = {
        "default-config": home / ".craft-agent",
        "current-app-data": home / "Library/Application Support/Muskeg Hub",
        "legacy-app-data": home / "Library/Application Support/Craft Agents",
        "current-app-logs": home / "Library/Logs/Muskeg Hub",
        "legacy-app-logs": home / "Library/Logs/Craft Agents",
    }
    return outcome, REFUSAL in stderr, profile.exists() and snapshot(profile) == before, {
        "electron-data": path_state(case / "electron-data"),
        **{label: path_state(path) for label, path in app_paths.items()},
    }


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
        def report(label, value):
            print(f"{label}={value}", file=results, flush=True)

        try:
            control_exit, control_version, control_data = immediate_exit_control(
                electron, root / "immediate-exit", electron_version,
            )
        except Exception:
            control_exit, control_version, control_data = "observation-error", False, "unavailable"
        report("control.exit", control_exit)
        report("control.exact-version", "pass" if control_version else "fail")
        report("control.electron-data", control_data)
        control_ok = control_exit == "expected" and control_version and control_data != "populated"
        all_pass = control_ok
        for mode in ("embedded", "thin"):
            for name, marker, from_shell in (
                ("fence", FENCE, False),
                ("directory", DIRECTORY, False),
                ("spaced-shell", FENCE, True),
            ):
                case = f"{mode}-{name}"
                try:
                    outcome, refused, unchanged, paths = refused_before_writes(
                        executable, root / case, marker, mode == "thin", from_shell,
                    )
                except Exception:
                    report(case, "observation-error")
                    all_pass = False
                    continue
                report(f"{case}.exit", outcome)
                report(f"{case}.exact-refusal", "pass" if refused else "fail")
                report(f"{case}.protected-profile", "unchanged" if unchanged else "changed")
                for label, state in paths.items():
                    report(f"{case}.{label}", state)
                electron_data = paths.pop("electron-data")
                electron_ok = electron_data == "absent" or (
                    electron_data == "empty" and control_ok and control_data == "empty"
                )
                passed = (
                    outcome == "expected" and refused and unchanged and electron_ok
                    and all(state == "absent" for state in paths.values())
                )
                report(case, "pass" if passed else "fail")
                all_pass = all_pass and passed
        try:
            default_startup(executable, root / "default", helper, version)
        except Exception:
            report("default-startup", "fail")
            all_pass = False
        else:
            report("default-startup", "pass")
        if not all_pass:
            raise RuntimeError("startup qualification failed; see the sanitized receipt")


if __name__ == "__main__":
    main()
