#!/usr/bin/env python3
"""Prepare read-only QA media from a clean tracked checkout and locked dependencies.

Package installation is intentionally online and runs with lifecycle scripts disabled
and a fresh environment. This tool is not wired into any updater workflow.
"""

import argparse
import hashlib
import importlib.util
import json
import os
import re
import resource
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import zipfile
from pathlib import Path

HEX40 = re.compile(r"[0-9a-f]{40}\Z")
BLOCKED_NAMES = {".git", ".npmrc", ".netrc", ".git-credentials", "credentials.enc", "auth.json"}
BUN_ARCHIVE_SHA256 = "41201a8c5ee74a9dcbb1ce25a1104f1f929838b57a845aa78d98379b0ce7cde2"
VENDOR_BWRAP_SHA256 = "91a245ea678a7ae642f383a22576c3c476d0d6d3e2321a553f3ed8d4d487ed74"
VENDOR_BWRAP_PATH = Path("node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/codex-resources/bwrap")
STAGING_LIMIT = 6 * 1024**3
PAYLOAD_LIMIT = 4 * 1024**3
FILE_LIMIT = 4 * 1024**3
INSTALL_LOG_LIMIT = 128 * 1024


def limit_file(size: int) -> None:
    resource.setrlimit(resource.RLIMIT_FSIZE, (size, size))


class SizeMonitorVanished(ValueError):
    def __init__(self, size: int):
        super().__init__("sampled entry disappeared")
        self.size = size


def staging_size(path: Path, env: dict[str, str]) -> int:
    with tempfile.TemporaryFile() as errors:
        result = subprocess.run(["/usr/bin/prlimit", "--fsize=65536:65536", "--",
                                 "/usr/bin/du", "--bytes", "--summarize", str(path)], check=False,
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=errors, env=env, timeout=60)
        summary = re.fullmatch(rb"([0-9]+)\t" + re.escape(os.fsencode(path)) + rb"\n", result.stdout)
        if summary is None:
            raise ValueError("invalid size summary")
        size = int(summary.group(1))
        if result.returncode:
            errors.seek(0)
            data = errors.read(64 * 1024)
            lines = data.splitlines()
            vanished = rb"(?:/usr/bin/)?du: (?:cannot access|cannot read directory) .+: No such file or directory"
            if result.returncode == 1 and data.endswith(b"\n") and lines and all(re.fullmatch(vanished, line) for line in lines):
                raise SizeMonitorVanished(size)
            raise subprocess.CalledProcessError(result.returncode, "du")
    return size


def install_dependencies(bun: Path, tree: Path, temp: Path, env: dict[str, str]) -> None:
    def fail(category: str) -> None:
        print("qa-dependency: " + category, file=sys.stderr, flush=True)
        raise ValueError("dependency staging failed")
    def check_size(running: subprocess.Popen | None = None) -> None:
        try:
            size = staging_size(temp, env)
        except SizeMonitorVanished as exc:
            if exc.size > STAGING_LIMIT:
                fail("budget")
            if running is None:
                fail("size-monitor-vanished")
            if running.poll() is None:
                size = exc.size
            else:
                try:
                    size = staging_size(temp, env)
                except SizeMonitorVanished:
                    fail("size-monitor-vanished")
                except (OSError, ValueError, subprocess.SubprocessError):
                    fail("size-monitor")
        except (OSError, ValueError, subprocess.SubprocessError):
            fail("size-monitor")
        if size > STAGING_LIMIT:
            fail("budget")
    check_size()
    argv = [str(bun), "install", "--frozen-lockfile", "--ignore-scripts", "--registry", "https://registry.npmjs.org"]
    try:
        process = subprocess.Popen(argv, cwd=tree, env=env, stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                   start_new_session=True, preexec_fn=lambda: limit_file(FILE_LIMIT))
    except OSError:
        fail("spawn")
    output = bytearray()
    drain_failed = threading.Event()
    def drain() -> None:
        try:
            while True:
                chunk = process.stdout.read(4096)
                if not chunk:
                    return
                output.extend(chunk[:max(0, INSTALL_LOG_LIMIT - len(output))])
        except OSError:
            drain_failed.set()
    reader = threading.Thread(target=drain, daemon=True)
    reader.start()
    deadline = time.monotonic() + 900
    try:
        while process.poll() is None:
            if time.monotonic() >= deadline:
                fail("deadline")
            check_size(process)
            time.sleep(1)
        reader.join(timeout=5)
        if reader.is_alive() or drain_failed.is_set():
            fail("output-drain")
        if process.returncode != 0:
            if -128 <= process.returncode <= 255:
                print(f"qa-dependency-exit: {process.returncode}", file=sys.stderr, flush=True)
            fail(classify_install_failure(bytes(output), process.returncode))
        check_size()
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()
        reader.join(timeout=5)
        if not reader.is_alive():
            process.stdout.close()


def classify_install_failure(output: bytes, status: int) -> str:
    """Return fixed categories only; never emit the captured installer output."""
    if status == -signal.SIGILL:
        return "illegal-instruction"
    text = output.lower()
    if b"lockfile" in text and any(word in text for word in (b"frozen", b"changed", b"mismatch")):
        return "lockfile"
    if any(word in text for word in (b"certificate", b"tls", b"ssl")):
        return "tls"
    if any(word in text for word in (b"enotfound", b"eai_again", b"dns", b"could not resolve")):
        return "dns"
    if any(word in text for word in (b"package not found", b"not found in registry", b"no matching version")):
        return "package-not-found"
    for code in (401, 403, 404, 429, 500, 502, 503, 504):
        number = str(code).encode()
        if (re.search(rb"\b(?:http(?: status)?|status(?: code)?|response)\s*[:= ]\s*" + number + rb"\b", text)
                or re.search(rb"(?m)^error:[ \t]*(?:get|head)[ \t]+https?://[^\s]+[ \t]+-[ \t]+" + number + rb"[ \t]*\r?$", text)):
            return "http-" + str(code)
    return "installer-other"


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def restrict_vendor_bwrap(tree: Path) -> None:
    path = tree / VENDOR_BWRAP_PATH
    if not stat.S_ISREG(path.lstat().st_mode) or sha256(path) != VENDOR_BWRAP_SHA256:
        raise ValueError("unexpected vendor bubblewrap")
    path.chmod(0o700)


def validate_tree(root: Path) -> None:
    base = root.resolve(strict=True)
    for directory, subdirs, files in os.walk(base, followlinks=False):
        for name in subdirs + files:
            path = Path(directory) / name
            if name in BLOCKED_NAMES or name == ".env" or (name.startswith(".env.") and not name.endswith(".example")):
                raise ValueError("credential-like or git metadata path in staged tree")
            if path.is_symlink():
                try:
                    path.resolve(strict=True).relative_to(base)
                except (OSError, ValueError) as exc:
                    raise ValueError("dangling or escaping staged symlink") from exc
            elif not (path.is_file() or path.is_dir()):
                raise ValueError("special file in staged tree")


def remove_dependency_npmrc(root: Path) -> int:
    """Remove package-supplied npm configuration without following symlinks."""
    count = 0
    for directory, _subdirs, files in os.walk(root, followlinks=False):
        parent = Path(directory)
        if "node_modules" not in parent.relative_to(root).parts or ".npmrc" not in files:
            continue
        path = parent / ".npmrc"
        if not stat.S_ISREG(path.lstat().st_mode):
            raise ValueError("dependency npm configuration is not a regular file")
        path.unlink()
        count += 1
    return count


def verify_tracked(root: Path, entries: bytes, algorithm: str) -> None:
    if algorithm not in ("sha1", "sha256"):
        raise ValueError("unsupported Git object format")
    for entry in entries.split(b"\0"):
        if not entry:
            continue
        meta, name = entry.split(b"\t", 1)
        mode, kind, expected = meta.decode("ascii").split()
        relative = Path(name.decode("utf-8", errors="strict"))
        if relative.is_absolute() or ".." in relative.parts or kind != "blob" or mode not in ("100644", "100755", "120000"):
            raise ValueError("unsupported tracked entry")
        path = root / relative
        h = hashlib.new(algorithm)
        if mode == "120000":
            if not path.is_symlink():
                raise ValueError("tracked symlink missing")
            content = os.readlink(path).encode("utf-8")
            h.update(f"blob {len(content)}\0".encode())
            h.update(content)
        else:
            if path.is_symlink() or not path.is_file():
                raise ValueError("tracked file missing")
            if bool(path.stat().st_mode & 0o111) != (mode == "100755"):
                raise ValueError("tracked executable mode changed")
            h.update(f"blob {path.stat().st_size}\0".encode())
            with path.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    h.update(chunk)
        if h.hexdigest() != expected:
            raise ValueError("tracked content differs from Git commit")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--bun-archive", type=Path, required=True)
    parser.add_argument("--inrelease", type=Path, required=True)
    parser.add_argument("--index", type=Path, required=True)
    parser.add_argument("--package", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    phase = "input"
    def enter(value: str) -> None:
        nonlocal phase
        phase = value
        print("qa-media: " + value, file=sys.stderr, flush=True)
    try:
        enter("input")
        if not HEX40.fullmatch(args.commit) or args.output.exists():
            raise ValueError("invalid commit or existing output")
        enter("package-signature")
        spec = importlib.util.spec_from_file_location("package", Path(__file__).with_name("qa-vm-package.py"))
        package = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(package)
        package.verify_signature(args.inrelease)
        enter("package-digest")
        package_sha = package.verify_files(args.inrelease, args.index, args.package)
        enter("bun-archive")
        source = args.source.resolve(strict=True)
        if sha256(args.bun_archive) != BUN_ARCHIVE_SHA256:
            raise ValueError("Bun archive digest mismatch")
        with tempfile.TemporaryDirectory(prefix="codex-qa-stage-") as directory:
            temp = Path(directory)
            bun = temp / "bun"
            with zipfile.ZipFile(args.bun_archive) as archive:
                members = [item for item in archive.infolist() if item.filename == "bun-linux-x64-baseline/bun"]
                if len(members) != 1 or members[0].is_dir() or members[0].file_size > 256 * 1024 * 1024:
                    raise ValueError("invalid Bun archive entry")
                with archive.open(members[0]) as src, bun.open("wb") as dst:
                    shutil.copyfileobj(src, dst, 1024 * 1024)
            bun.chmod(0o755)
            env = {"HOME": str(temp), "TMPDIR": str(temp), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8",
                   "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
                   "BUN_INSTALL_CACHE_DIR": str(temp / "bun-cache")}
            def run(args: list[str], **kwargs):
                return subprocess.run(args, check=True, stdin=subprocess.DEVNULL, env=env, **kwargs)
            enter("checkout")
            git = ["/usr/bin/git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C", str(source)]
            head = run([*git, "rev-parse", "HEAD"], stdout=subprocess.PIPE).stdout.decode().strip()
            status = run([*git, "status", "--porcelain", "--untracked-files=no"], stdout=subprocess.PIPE).stdout
            if head != args.commit or status:
                raise ValueError("source checkout is not the exact clean tracked commit")
            object_format = run([*git, "rev-parse", "--show-object-format"], stdout=subprocess.PIPE).stdout.decode().strip()
            entries = run([*git, "ls-tree", "-rz", "--full-tree", args.commit], stdout=subprocess.PIPE).stdout
            enter("bun-version")
            if run([str(bun), "--version"], stdout=subprocess.PIPE).stdout.decode().strip() != "1.3.10":
                raise ValueError("unexpected Bun version")
            enter("tracked-archive")
            root = temp / "media"
            tree = root / "tree"
            tree.mkdir(parents=True)
            archive = temp / "tracked.tar"
            with archive.open("wb") as out:
                run([*git, "archive", "--format=tar", args.commit], stdout=out,
                    preexec_fn=lambda: limit_file(FILE_LIMIT))
            if archive.stat().st_size * 2 > STAGING_LIMIT:
                raise ValueError("tracked archive exceeds staging budget")
            with tarfile.open(archive, "r:") as tar:
                if any(not (member.isfile() or member.isdir() or member.issym()) for member in tar.getmembers()):
                    raise ValueError("unexpected tracked archive entry")
                tar.extractall(tree, filter="data")
            enter("tracked-verify")
            validate_tree(tree)
            verify_tracked(tree, entries, object_format)
            if staging_size(temp, env) > STAGING_LIMIT:
                raise ValueError("staging budget exceeded")
            enter("dependencies")
            install_dependencies(bun, tree, temp, env)
            enter("dependency-config")
            removed = remove_dependency_npmrc(tree)
            print(f"qa-media-npmrc-removed: {removed}", file=sys.stderr, flush=True)
            enter("installed-tree-verify")
            validate_tree(tree)
            restrict_vendor_bwrap(tree)
            verify_tracked(tree, entries, object_format)
            (root / "bin").mkdir()
            (root / "packages").mkdir()
            shutil.copy2(bun, root / "bin" / "bun")
            shutil.copy2(args.package, root / "packages" / "bubblewrap.deb")
            if sha256(root / "packages" / "bubblewrap.deb") != package_sha:
                raise ValueError("staged Bubblewrap changed after verification")
            manifest = {"commit": args.commit, "bun_version": "1.3.10", "bun_archive_sha256": BUN_ARCHIVE_SHA256,
                        "bun_sha256": sha256(bun),
                        "lock_sha256": sha256(tree / "bun.lock"), "bubblewrap_version": package.VERSION,
                        "bubblewrap_sha256": package_sha}
            (root / "input-manifest.json").write_text(json.dumps(manifest, sort_keys=True) + "\n", encoding="utf-8")
            enter("iso")
            run(["/usr/bin/genisoimage", "-quiet", "-iso-level", "3", "-rock", "-uid", "19874", "-gid", "19874",
                 "-output", str(args.output.resolve()), "-volid", "CODEXQA", str(root)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, preexec_fn=lambda: limit_file(PAYLOAD_LIMIT))
            if args.output.stat().st_size > PAYLOAD_LIMIT:
                raise ValueError("payload budget exceeded")
        print(json.dumps({"commit": args.commit, "payload_sha256": sha256(args.output), **manifest}, sort_keys=True))
    except (OSError, ValueError, UnicodeError, tarfile.TarError, zipfile.BadZipFile, subprocess.SubprocessError):
        print("qa-media-failed: " + phase, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
