#!/usr/bin/env python3
"""QA-only, fail-closed QEMU runner for prebuilt read-only input media.

This is not wired into the updater. The media builder and guest supervisor are part of
the security boundary and must be reviewed and qualified before this tool is used.
"""

import argparse
import errno
import fcntl
import hashlib
import importlib.util
import json
import os
import re
import secrets
import selectors
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

IMAGE_SHA256 = "c6a20ae560937359db570f9cd8e2be69671c3344eba122796ef769e78fbadd58"
QEMU = "/usr/bin/qemu-system-x86_64"
QEMU_IMG = "/usr/bin/qemu-img"
LIMIT = 1024 * 1024
TIMEOUT = 1200
GUEST_VIRTUAL_SIZE = "4G"


class VMTimeout(RuntimeError):
    pass


class VMProcessFailure(RuntimeError):
    pass


class VMNoReceipt(RuntimeError):
    pass


def require_host_boundary(uid: int, gid: int, kvm_gid: int, original_netns: int) -> None:
    if min(uid, gid, kvm_gid, original_netns) <= 0 or kvm_gid == gid:
        raise RuntimeError("invalid expected host identity")
    if os.getresuid() != (uid,) * 3 or os.getresgid() != (gid,) * 3 or os.getgroups() != [kvm_gid]:
        raise RuntimeError("unexpected host process identity")
    if dict(os.environ) != {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}:
        raise RuntimeError("host environment was not scrubbed")
    if os.stat("/proc/self/ns/net").st_ino == original_netns:
        raise RuntimeError("host network namespace was not isolated")
    with open("/proc/self/status", encoding="ascii") as stream:
        status = dict(line.split(":", 1) for line in stream if ":" in line)
    if any(int(status.get(key, "1").strip(), 16) for key in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")):
        raise RuntimeError("host capabilities not cleared")
    if status.get("NoNewPrivs", "").strip() != "1":
        raise RuntimeError("host no-new-privs missing")
    if {name for _, name in socket.if_nameindex()} != {"lo"}:
        raise RuntimeError("unexpected host network interface")
    with socket.socket() as external:
        external.settimeout(2)
        try:
            external.connect(("192.0.2.1", 443))
        except OSError as exc:
            if exc.errno != errno.ENETUNREACH:
                raise RuntimeError("host route denial was not confirmed") from exc
        else:
            raise RuntimeError("host external route exists")
    fd = os.open("/dev/kvm", os.O_RDWR | os.O_CLOEXEC | os.O_NOFOLLOW)
    try:
        device = os.fstat(fd)
        if not stat.S_ISCHR(device.st_mode) or device.st_gid != kvm_gid or device.st_rdev != os.makedev(10, 232):
            raise RuntimeError("unexpected KVM device or group")
        if fcntl.ioctl(fd, 0xAE00, 0) != 12:
            raise RuntimeError("unexpected KVM API version")
    finally:
        os.close(fd)


def digest(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def drive(path: Path, identity: str, fmt: str, readonly: bool) -> str:
    path = path.resolve(strict=True)
    if not path.is_file() or "," in str(path):
        raise ValueError("invalid virtual disk path")
    return f"file={path},if=none,id={identity},format={fmt},readonly={'on' if readonly else 'off'}"


def command(overlay: Path, seed: Path, payload: Path) -> list[str]:
    return [
        QEMU, "-machine", "q35,accel=kvm", "-cpu", "host", "-m", "4096", "-smp", "2",
        "-nodefaults", "-nic", "none", "-display", "none", "-monitor", "none",
        "-serial", "stdio", "-no-reboot",
        "-drive", drive(overlay, "os", "qcow2", False), "-device", "virtio-blk-pci,drive=os",
        "-drive", drive(seed, "seed", "raw", True), "-device", "virtio-blk-pci,drive=seed",
        "-drive", drive(payload, "payload", "raw", True), "-device", "virtio-blk-pci,drive=payload",
    ]


def bounded_run(argv: list[str], env: dict[str, str], progress_nonce: str | None = None) -> bytes:
    if progress_nonce is not None and not re.fullmatch(r"[0-9a-f]{64}", progress_nonce):
        raise ValueError("invalid progress nonce")
    try:
        proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, env=env, start_new_session=True)
    except OSError as exc:
        raise VMProcessFailure("VM process failed") from exc
    if proc.stdout is None:
        raise RuntimeError("missing VM output pipe")
    output = bytearray()
    selector = selectors.DefaultSelector()
    selector.register(proc.stdout, selectors.EVENT_READ)
    started = time.monotonic()
    deadline = started + TIMEOUT
    progress_prefix = b"MUSKEG_CODEX_QA_PROGRESS_V1 " + progress_nonce.encode() + b" " if progress_nonce else None
    progress_names = (b"supervisor-entered", b"suite-started", b"suite-returned")
    progress_index = 0
    line_start = 0
    try:
        while selector.get_map():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise VMTimeout("VM timed out")
            for key, _ in selector.select(min(remaining, 1)):
                chunk = os.read(key.fd, 65536)
                if not chunk:
                    selector.unregister(key.fileobj)
                    continue
                output.extend(chunk)
                if len(output) > LIMIT:
                    raise RuntimeError("VM serial output exceeded limit")
                while (line_end := output.find(b"\n", line_start)) >= 0:
                    line = bytes(output[line_start:line_end]).rstrip(b"\r")
                    line_start = line_end + 1
                    if (progress_prefix and progress_index < len(progress_names) and
                            line == progress_prefix + progress_names[progress_index]):
                        elapsed = max(0, int(time.monotonic() - started))
                        print(f"vm-progress: {progress_names[progress_index].decode()} elapsed-seconds={elapsed}", flush=True)
                        progress_index += 1
        try:
            status = proc.wait(timeout=max(0.01, deadline - time.monotonic()))
        except subprocess.TimeoutExpired as exc:
            raise VMTimeout("VM timed out") from exc
        if status != 0:
            raise VMProcessFailure("VM process failed")
        return bytes(output)
    finally:
        selector.close()
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
        proc.stdout.close()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("image", "image-manifest", "image-signature", "payload"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    for name in ("payload-sha256", "commit"):
        parser.add_argument(f"--{name}", required=True)
    for name in ("expected-uid", "expected-gid", "expected-kvm-gid", "original-netns"):
        parser.add_argument(f"--{name}", type=int, required=True)
    args = parser.parse_args()
    try:
        require_host_boundary(args.expected_uid, args.expected_gid, args.expected_kvm_gid, args.original_netns)
        print("host boundary verified: runner IDs, sole KVM group, zero caps, no-new-privs, isolated netns", flush=True)
        spec = importlib.util.spec_from_file_location("receipt", Path(__file__).with_name("qa-vm-receipt.py"))
        receipt = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(receipt)
        if not receipt.HEX40.fullmatch(args.commit) or not receipt.HEX64.fullmatch(args.payload_sha256):
            raise ValueError("invalid expected input fields")
        if digest(args.image) != IMAGE_SHA256 or digest(args.payload) != args.payload_sha256:
            raise RuntimeError("VM input digest mismatch")
        image_spec = importlib.util.spec_from_file_location("image", Path(__file__).with_name("qa-vm-image.py"))
        image = importlib.util.module_from_spec(image_spec)
        image_spec.loader.exec_module(image)
        image.verify_manifest(args.image_manifest, args.image_signature)
        seed_spec = importlib.util.spec_from_file_location("seed", Path(__file__).with_name("qa-vm-seed.py"))
        seed = importlib.util.module_from_spec(seed_spec)
        seed_spec.loader.exec_module(seed)
        with tempfile.TemporaryDirectory(prefix="codex-offline-vm-") as directory:
            temp = Path(directory)
            env = {"HOME": directory, "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
            info = subprocess.run([QEMU_IMG, "info", "--output=json", str(args.image.resolve(strict=True))],
                                  check=True, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, timeout=30)
            if len(info.stdout) > 65536:
                raise ValueError("cloud image metadata too large")
            metadata = json.loads(info.stdout)
            if metadata.get("format") != "qcow2" or "backing-filename" in metadata or "full-backing-filename" in metadata:
                raise ValueError("unexpected cloud image format or backing file")
            nonce = secrets.token_hex(32)
            seed_file = temp / "seed.iso"
            seed_sha = seed.build(seed_file, nonce, args.commit, args.payload_sha256)
            if digest(seed_file) != seed_sha:
                raise RuntimeError("seed digest mismatch")
            print(f"seed sha256={seed_sha}", flush=True)
            overlay = temp / "guest.qcow2"
            subprocess.run([QEMU_IMG, "create", "-q", "-f", "qcow2", "-F", "qcow2", "-b",
                            str(args.image.resolve(strict=True)), str(overlay), GUEST_VIRTUAL_SIZE], check=True, env=env,
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            data = bounded_run(command(overlay, seed_file, args.payload), env, nonce)
            serial = temp / "serial.log"
            serial.write_bytes(data)
            try:
                receipt.verify(serial, nonce, args.commit, args.payload_sha256)
            except receipt.NoReceiptError as exc:
                raise VMNoReceipt("missing VM receipt") from exc
    except (VMTimeout, subprocess.TimeoutExpired):
        print("offline VM QA failed: vm-timeout", file=sys.stderr)
        return 1
    except VMProcessFailure:
        print("offline VM QA failed: vm-process-failure", file=sys.stderr)
        return 1
    except VMNoReceipt:
        print("offline VM QA failed: vm-no-receipt", file=sys.stderr)
        return 1
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        print(f"offline VM QA failed: {exc}", file=sys.stderr)
        return 1
    print("offline VM QA passed: credential cases=11 live=8 skips=0")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
