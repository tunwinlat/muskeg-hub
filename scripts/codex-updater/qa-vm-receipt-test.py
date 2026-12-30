#!/usr/bin/env python3
"""Tests for the offline VM's bounded, fail-closed receipt parser."""

import importlib.util
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("receipt", Path(__file__).with_name("qa-vm-receipt.py"))
receipt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(receipt)
NONCE = "a" * 64
COMMIT = "b" * 40
PAYLOAD = "c" * 64
GOOD = f"{receipt.MAGIC} {NONCE} {COMMIT} {PAYLOAD} PASS complete {receipt.SUMMARY}\n".encode()


class ReceiptTests(unittest.TestCase):
    def check(self, data, accepted=False, nonce=NONCE, commit=COMMIT, payload=PAYLOAD):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "serial"
            path.write_bytes(data)
            if accepted:
                receipt.verify(path, nonce, commit, payload)
            else:
                with self.assertRaises(ValueError):
                    receipt.verify(path, nonce, commit, payload)

    def test_complete_receipt(self):
        self.check(b"boot\n" + GOOD, accepted=True)

    def test_missing_duplicate_and_unterminated(self):
        for data in (b"boot\n", GOOD + GOOD, GOOD[:-1]):
            self.check(data)

    def test_missing_receipt_is_distinct_from_invalid_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "serial"
            for data in (b"", b"boot\n", f"MUSKEG_CODEX_QA_PROGRESS_V1 {NONCE} suite-returned\n".encode()):
                path.write_bytes(data)
                with self.assertRaises(receipt.NoReceiptError):
                    receipt.verify(path, NONCE, COMMIT, PAYLOAD)
            path.write_bytes(GOOD + GOOD)
            with self.assertRaises(ValueError) as error:
                receipt.verify(path, NONCE, COMMIT, PAYLOAD)
            self.assertNotIsInstance(error.exception, receipt.NoReceiptError)

    def test_wrong_fields_failure_and_malformed(self):
        for data in (GOOD.replace(b"PASS complete credential-11-live8-skip0", b"FAIL package none"), GOOD.replace(b"PASS complete credential-11-live8-skip0", b"FAIL vendor-bwrap none"), GOOD.replace(b"a" * 64, b"d" * 64),
                     GOOD.replace(b"b" * 40, b"e" * 40), GOOD.replace(b"c" * 64, b"f" * 64),
                     GOOD + f"{receipt.MAGIC} malformed\n".encode()):
            self.check(data)

    def test_failure_stage_is_allowlisted(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "serial"
            path.write_bytes(GOOD.replace(b"PASS complete credential-11-live8-skip0", b"FAIL credential-skip none"))
            with self.assertRaisesRegex(ValueError, "credential-skip"):
                receipt.verify(path, NONCE, COMMIT, PAYLOAD)
            path.write_bytes(GOOD.replace(b"PASS complete credential-11-live8-skip0", b"FAIL arbitrary-output none"))
            with self.assertRaisesRegex(ValueError, "invalid receipt result"):
                receipt.verify(path, NONCE, COMMIT, PAYLOAD)

    def test_identity_failure_categories_are_fixed(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "serial"
            for category in ("identity-devices", "identity-setup", "identity-drop",
                             "identity-kernel-read", "identity-seed-write", "identity-supervisor-read"):
                with self.subTest(category=category):
                    path.write_bytes(GOOD.replace(b"PASS complete credential-11-live8-skip0", f"FAIL {category} none".encode()))
                    with self.assertRaisesRegex(ValueError, f"guest gate failed at {category}"):
                        receipt.verify(path, NONCE, COMMIT, PAYLOAD)
            path.write_bytes(GOOD.replace(b"PASS complete credential-11-live8-skip0", b"FAIL identity-kernel-read-private none"))
            with self.assertRaisesRegex(ValueError, "invalid receipt result"):
                receipt.verify(path, NONCE, COMMIT, PAYLOAD)

    def test_skip_failure_categories_are_fixed(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "serial"
            for category in ("credential-skip-unknown", "credential-skip-runtime-absent",
                             "credential-skip-control-loopback", "credential-skip-start-execvp"):
                with self.subTest(category=category):
                    path.write_bytes(GOOD.replace(b"PASS complete credential-11-live8-skip0", f"FAIL {category} none".encode()))
                    with self.assertRaisesRegex(ValueError, f"guest gate failed at {category}"):
                        receipt.verify(path, NONCE, COMMIT, PAYLOAD)
            path.write_bytes(GOOD.replace(b"PASS complete credential-11-live8-skip0", b"FAIL credential-skip-control-private none"))
            with self.assertRaisesRegex(ValueError, "invalid receipt result"):
                receipt.verify(path, NONCE, COMMIT, PAYLOAD)

    def test_bad_size_encoding_and_expected_fields(self):
        self.check(b"x" * receipt.LIMIT + GOOD)
        self.check(b"\xff\n" + GOOD)
        self.check(GOOD, nonce="0")


if __name__ == "__main__":
    unittest.main()
