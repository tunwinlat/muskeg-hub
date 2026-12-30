#!/usr/bin/env python3
"""Exercise the single dropped identity and access-check child with synthetic inputs."""

import contextlib
import io
import itertools
import os
import subprocess
import stat
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, mock_open, patch

SOURCE = Path(__file__).with_name("qa-vm-guest.sh").read_text()
CHILD = SOURCE.split("# IDENTITY_CHILD_BEGIN\n", 1)[1].split("# IDENTITY_CHILD_END", 1)[0]
STATUS = "Uid:\t19874 19874 19874 19874\nGid:\t19874 19874 19874 19874\n" + \
    "".join(f"{name}:\t0\n" for name in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb")) + "NoNewPrivs:\t1\n"


class GuestTests(unittest.TestCase):
    def run_child(self, arguments, access, uid=(19874,) * 3):
        output = io.StringIO()
        with patch("os.getresuid", return_value=uid), patch("os.getresgid", return_value=(19874,) * 3), \
             patch("os.getgroups", return_value=[]), patch("builtins.open", mock_open(read_data=STATUS)), \
             patch("os.access", side_effect=access) as probe, patch("sys.argv", ["child", *arguments]), \
             contextlib.redirect_stdout(output):
            try:
                exec(compile(CHILD, "<identity-fixture>", "exec"), {})
                status = 0
            except SystemExit as exc:
                status = exc.code
        return status, output.getvalue(), probe.call_count

    def test_same_child_proves_identity_before_access_checks(self):
        status, output, calls = self.run_child(["kernel:/synthetic-private"], lambda *a, **k: True, uid=(0, 0, 0))
        self.assertEqual((status, output, calls), (1, "", 0))
        status, output, calls = self.run_child(["kernel:/synthetic-private"], lambda *a, **k: False)
        self.assertEqual((status, output, calls), (0, "identity-pass\n", 2))

    def test_access_failure_reports_only_fixed_category(self):
        boundaries = ("serial", "console", "kernel", "disk", "supervisor", "secret", "cloud", "seed")
        for boundary, access in itertools.product(boundaries, (os.R_OK, os.W_OK)):
            with self.subTest(boundary=boundary, access=access):
                status, output, _ = self.run_child([boundary + ":/synthetic-private"],
                                                    lambda path, flag, **kwargs: flag == access)
                category = "read" if access == os.R_OK else "write"
                self.assertEqual((status, output), (1, f"identity-{boundary}-{category}\n"))
        self.assertEqual(self.run_child(["unlisted:/synthetic-private"], lambda *a, **k: True)[:2], (1, ""))

    def test_drop_failure_is_not_treated_as_denied_access(self):
        block = SOURCE.split("# The same dropped child proves its identity and performs every access check.\n", 1)[1].split("\n# Validate IDs", 1)[0]
        script = ('set -euo pipefail\ntrap \'printf "%s\\n" "$stage"\' EXIT\n'
                  'drop=(/usr/bin/false)\nchecks=("disk:/synthetic")\n' + block)
        result = subprocess.run(["/usr/bin/bash", "-c", script], stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True)
        self.assertEqual((result.returncode, result.stdout, result.stderr), (1, "identity-drop\n", ""))

    def test_vendor_check_requires_absent_system_helper_and_pinned_readonly_helper(self):
        code = SOURCE.split("# VENDOR_CHECK_BEGIN\n", 1)[1].split("# VENDOR_CHECK_END", 1)[0]
        expected = "91a245ea678a7ae642f383a22576c3c476d0d6d3e2321a553f3ed8d4d487ed74"
        def run(exists=False, mode=0o700, digest=expected, help_text=b"--argv0 --ro-bind-fd"):
            fake_stat = SimpleNamespace(st_mode=stat.S_IFREG | mode, st_uid=19874, st_gid=19874)
            with patch("os.path.lexists", return_value=exists), patch("os.lstat", return_value=fake_stat), \
                 patch("os.listdir", return_value=["x86_64-unknown-linux-musl"]), \
                 patch("json.load", return_value={"entrypoint": "bin/codex", "pathDir": "codex-path"}), \
                 patch("builtins.open", mock_open(read_data=b"fixture")), \
                 patch("hashlib.sha256", return_value=Mock(hexdigest=Mock(return_value=digest))), \
                 patch("subprocess.run", return_value=SimpleNamespace(stdout=help_text)):
                exec(compile(code, "<vendor-check-fixture>", "exec"), {})
        run()
        for kwargs in ({"exists": True}, {"mode": 0o777}, {"digest": "0" * 64}, {"help_text": b"--argv0"}, {"help_text": b"--ro-bind-fd"}):
            with self.subTest(kwargs=kwargs), self.assertRaises(SystemExit):
                run(**kwargs)

    def test_fixed_device_types_and_symlink_rejection(self):
        block = SOURCE.split('  if [[ -L "$path" ]]; then exit 1; fi\n', 1)[1].split("    esac\n", 1)[0]
        block = 'if [[ -L "$path" ]]; then exit 1; fi\n' + block + "    esac\nfi\n"
        with tempfile.TemporaryDirectory() as directory:
            link = Path(directory) / "link"
            link.symlink_to("/dev/null")
            cases = [("/dev/tty0", "/dev/null", 0), ("/dev/vda", "/dev/null", 1),
                     ("/dev/tty0", str(link), 1)]
            for original, fixture, expected in cases:
                with self.subTest(original=original, expected=expected):
                    script = 'path="$1"\n' + block.replace(original, fixture)
                    result = subprocess.run(["/usr/bin/bash", "-c", script, "fixture", fixture],
                                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    self.assertEqual(result.returncode, expected)


if __name__ == "__main__":
    unittest.main()
