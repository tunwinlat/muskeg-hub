#!/usr/bin/env python3
"""Local tests for fail-closed QA VM command construction and output bounds."""

import importlib.util
import io
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("vm", Path(__file__).with_name("qa-vm-launch.py"))
vm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vm)


class VMTests(unittest.TestCase):
    def test_host_boundary_rejects_unexpected_group(self):
        with patch.object(vm.os, "getresuid", return_value=(1000, 1000, 1000)), \
             patch.object(vm.os, "getresgid", return_value=(1000, 1000, 1000)), \
             patch.object(vm.os, "getgroups", return_value=[108, 999]):
            with self.assertRaisesRegex(RuntimeError, "identity"):
                vm.require_host_boundary(1000, 1000, 108, 1)

    def test_host_boundary_rejects_inherited_network(self):
        with patch.object(vm.os, "getresuid", return_value=(1000, 1000, 1000)), \
             patch.object(vm.os, "getresgid", return_value=(1000, 1000, 1000)), \
             patch.object(vm.os, "getgroups", return_value=[108]), \
             patch.dict(vm.os.environ, {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}, clear=True), \
             patch.object(vm.os, "stat", return_value=SimpleNamespace(st_ino=123)):
            with self.assertRaisesRegex(RuntimeError, "network"):
                vm.require_host_boundary(1000, 1000, 108, 123)

    def test_host_boundary_rejects_nonzero_capability(self):
        status = "CapInh:\t0\nCapPrm:\t1\nCapEff:\t0\nCapBnd:\t0\nCapAmb:\t0\nNoNewPrivs:\t1\n"
        with patch.object(vm.os, "getresuid", return_value=(1000, 1000, 1000)), \
             patch.object(vm.os, "getresgid", return_value=(1000, 1000, 1000)), \
             patch.object(vm.os, "getgroups", return_value=[108]), \
             patch.dict(vm.os.environ, {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}, clear=True), \
             patch.object(vm.os, "stat", return_value=SimpleNamespace(st_ino=456)), \
             patch("builtins.open", return_value=io.StringIO(status)):
            with self.assertRaisesRegex(RuntimeError, "capabilities"):
                vm.require_host_boundary(1000, 1000, 108, 123)

    def test_fixed_device_configuration(self):
        with tempfile.TemporaryDirectory() as directory:
            files = [Path(directory) / name for name in ("overlay", "seed", "payload")]
            for path in files:
                path.touch()
            cmd = vm.command(*files)
            self.assertIn("q35,accel=kvm", cmd)
            self.assertEqual(cmd[cmd.index("-nic") + 1], "none")
            self.assertIn("-nodefaults", cmd)
            self.assertEqual(cmd[cmd.index("-monitor") + 1], "none")
            drives = [cmd[i + 1] for i, item in enumerate(cmd) if item == "-drive"]
            self.assertEqual(len(drives), 3)
            self.assertIn("readonly=off", drives[0])
            self.assertTrue(all("readonly=on" in value for value in drives[1:]))
            self.assertFalse(any("virtio-net" in value or "9p" in value or "virtiofs" in value for value in cmd))

    def test_rejects_ambiguous_drive_path(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "bad,name"
            path.touch()
            with self.assertRaises(ValueError):
                vm.drive(path, "data", "raw", True)

    def test_captures_bounded_success_and_failure(self):
        env = {"PATH": "/usr/bin:/bin"}
        self.assertEqual(vm.bounded_run(["/usr/bin/printf", "hello\n"], env), b"hello\n")
        with self.assertRaises(vm.VMProcessFailure):
            vm.bounded_run(["/usr/bin/false"], env)
        with self.assertRaises(vm.VMProcessFailure):
            vm.bounded_run(["/no-such-vm-executable"], env)
        limit = vm.LIMIT
        try:
            vm.LIMIT = 8
            with self.assertRaises(RuntimeError):
                vm.bounded_run(["/usr/bin/printf", "0123456789"], env)
        finally:
            vm.LIMIT = limit

    def test_timeout(self):
        timeout = vm.TIMEOUT
        try:
            vm.TIMEOUT = 0.05
            with self.assertRaises(vm.VMTimeout):
                vm.bounded_run(["/usr/bin/sleep", "2"], {"PATH": "/usr/bin:/bin"})
            with self.assertRaises(vm.VMTimeout):
                vm.bounded_run(["/usr/bin/bash", "-c", "exec 1>&- 2>&-; exec /usr/bin/sleep 2"], {"PATH": "/usr/bin:/bin"})
        finally:
            vm.TIMEOUT = timeout

    def test_progress_is_nonce_bound_ordered_and_never_prints_serial(self):
        nonce = "a" * 64
        prefix = "MUSKEG_CODEX_QA_PROGRESS_V1 " + nonce + " "
        raw = ("private serial\n" + prefix + "suite-started\n" +
               "MUSKEG_CODEX_QA_PROGRESS_V1 " + "b" * 64 + " supervisor-entered\n" +
               prefix + "supervisor-entered\n" + prefix + "supervisor-entered\n" +
               prefix + "suite-started\n" + prefix + "suite-returned\n")
        visible = io.StringIO()
        with redirect_stdout(visible):
            self.assertEqual(vm.bounded_run(["/usr/bin/printf", "%s", raw], {"PATH": "/usr/bin:/bin"}, nonce), raw.encode())
        lines = visible.getvalue().splitlines()
        self.assertEqual(len(lines), 3)
        for line, name in zip(lines, ("supervisor-entered", "suite-started", "suite-returned")):
            self.assertRegex(line, rf"^vm-progress: {name} elapsed-seconds=[0-9]+$")
        self.assertNotIn(nonce, visible.getvalue())
        self.assertNotIn("private", visible.getvalue())

    def test_progress_survives_timeout_without_authenticating_completion(self):
        nonce = "a" * 64
        marker = "MUSKEG_CODEX_QA_PROGRESS_V1 " + nonce + " supervisor-entered"
        visible = io.StringIO()
        with patch.object(vm, "TIMEOUT", 0.05), redirect_stdout(visible):
            with self.assertRaises(vm.VMTimeout):
                vm.bounded_run(["/usr/bin/bash", "-c", 'printf "%s\\n" "$1"; exec /usr/bin/sleep 2', "fixture", marker],
                               {"PATH": "/usr/bin:/bin"}, nonce)
        self.assertRegex(visible.getvalue(), r"^vm-progress: supervisor-entered elapsed-seconds=[0-9]+\n$")


if __name__ == "__main__":
    unittest.main()
