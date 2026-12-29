#!/usr/bin/env python3
"""Tests for pinned cloud-image signer and manifest checks."""

import importlib.util
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("image", Path(__file__).with_name("qa-vm-image.py"))
image = importlib.util.module_from_spec(spec)
spec.loader.exec_module(image)


class ImageTests(unittest.TestCase):
    def test_pinned_signer_and_unique_checksum(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            manifest, signature = root / "SHA256SUMS", root / "SHA256SUMS.gpg"
            manifest.write_text(f"{image.EXPECTED} *{image.IMAGE}\n")
            signature.touch()
            result = SimpleNamespace(stdout=f"[GNUPG:] VALIDSIG {image.KEY} fields\n".encode())
            with patch.object(image.subprocess, "run", return_value=result):
                image.verify_manifest(manifest, signature, "test-keyring")
                manifest.write_text(f"{image.EXPECTED} *{image.IMAGE}\n" * 2)
                with self.assertRaises(ValueError):
                    image.verify_manifest(manifest, signature, "test-keyring")

    def test_reject_wrong_signer(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            manifest, signature = root / "SHA256SUMS", root / "SHA256SUMS.gpg"
            manifest.write_text(f"{image.EXPECTED} *{image.IMAGE}\n")
            signature.touch()
            result = SimpleNamespace(stdout=b"[GNUPG:] VALIDSIG WRONG fields\n")
            with patch.object(image.subprocess, "run", return_value=result):
                with self.assertRaises(ValueError):
                    image.verify_manifest(manifest, signature, "test-keyring")


if __name__ == "__main__":
    unittest.main()
