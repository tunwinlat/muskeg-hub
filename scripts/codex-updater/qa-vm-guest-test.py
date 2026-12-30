#!/usr/bin/env python3
"""Exercise the supervisor's fixed denial categories using synthetic checks."""

import itertools
import subprocess
import tempfile
import unittest
from pathlib import Path


class GuestTests(unittest.TestCase):
    def test_denial_loop_reports_only_fixed_boundary_and_access(self):
        source = Path(__file__).with_name("qa-vm-guest.sh").read_text()
        loop = source.split('for check in "${checks[@]}"; do\n', 1)[1].split('\n# Validate IDs', 1)[0]
        with tempfile.TemporaryDirectory() as directory:
            helper = Path(directory) / "test-helper"
            helper.write_text('#!/bin/sh\n[ "$2" = "$FAIL_ACCESS" ]\n')
            helper.chmod(0o755)
            boundaries = ("serial", "console", "kernel", "disk", "supervisor", "secret", "cloud", "seed")
            for boundary, access in itertools.product(boundaries, ("-r", "-w")):
                with self.subTest(boundary=boundary, access=access):
                    script = ('set -euo pipefail\n'
                              'trap \'printf "%s\\n" "$stage"\' EXIT\n'
                              'stage=identity-setup\n'
                              'drop=("$1")\n'
                              f'checks=("{boundary}:/synthetic-private-path")\n'
                              'for check in "${checks[@]}"; do\n' + loop)
                    result = subprocess.run(["/usr/bin/bash", "-c", script, "fixture", str(helper)],
                                            env={"FAIL_ACCESS": access, "PATH": "/usr/bin:/bin"},
                                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                    self.assertEqual(result.returncode, 1)
                    expected = "read" if access == "-r" else "write"
                    self.assertEqual(result.stdout, f"identity-{boundary}-{expected}\n")
                    self.assertEqual(result.stderr, "")


if __name__ == "__main__":
    unittest.main()
