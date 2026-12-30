#!/usr/bin/env python3
"""Contract checks for the qualified VM's bounded, dynamic-commit receipt."""

import json
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("vm-receipt.py")
COMMIT = "a" * 40
SHA = "b" * 64
IMAGE = "c6a20ae560937359db570f9cd8e2be69671c3344eba122796ef769e78fbadd58"
BUN = "41201a8c5ee74a9dcbb1ce25a1104f1f929838b57a845aa78d98379b0ce7cde2"
BWRAP = "706763714e5d19fc7ab2572a6418506e3a4a5d5960e99309707b58117e6b40cb"
LOCK = "359c13699c04740e6a28914db7f5cfe3aec1a030cecd714755d44aef5e4c824a"
STAGES = ["qa-stage: host-preflight", "qa-stage: input-download", "qa-stage: image-verification",
          "qa-stage: media-staging", "qa-stage: vm-launch"]
FIXED = ["host free-space budget: >=12 GiB",
         "host boundary verified: runner IDs, sole KVM group, zero caps, no-new-privs, isolated netns",
         "offline VM QA passed: credential cases=11 live=8 skips=0"]


def good():
    manifest = {"commit": COMMIT, "payload_sha256": SHA, "bun_archive_sha256": BUN,
                "bun_sha256": SHA, "lock_sha256": LOCK, "bubblewrap_sha256": BWRAP,
                "bun_version": "1.3.10", "bubblewrap_version": "0.6.1-1ubuntu0.3"}
    return "\n".join([*STAGES, *FIXED, "verified official cloud image sha256=" + IMAGE,
                      "seed sha256=" + SHA, "offline VM input manifest: " + json.dumps(manifest)]) + "\n"


class ReceiptTests(unittest.TestCase):
    def invoke(self, data, status="0", commit=COMMIT):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "receipt"
            path.write_text(data)
            return subprocess.run(["/usr/bin/python3", "-I", str(SCRIPT), str(path), status, commit],
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def test_exact_dynamic_commit_and_fixed_success(self):
        result = self.invoke(good() + "private-output\n")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("private-output", result.stdout)
        self.assertIn("commit=" + COMMIT, result.stdout)

    def test_rejects_missing_duplicate_or_wrong_inputs(self):
        for data in (good().replace(FIXED[-1] + "\n", ""), good() + FIXED[-1] + "\n",
                     good().replace(COMMIT, "c" * 40), good().replace(BUN, "d" * 64), good().replace(LOCK, "e" * 64),
                     good().replace("seed sha256=" + SHA + "\n", "")):
            with self.subTest(data=data[-90:]):
                self.assertNotEqual(self.invoke(data).returncode, 0)

    def test_failure_categories_do_not_echo_untrusted_text(self):
        data = "qa-stage: vm-launch\noffline VM QA failed: vm-timeout\noffline VM QA failed: vm-timeout private\n"
        result = self.invoke(data, status="1")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.splitlines(), ["qa-stage: vm-launch", "offline VM QA failed: vm-timeout"])


if __name__ == "__main__":
    unittest.main()
