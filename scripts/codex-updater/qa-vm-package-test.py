#!/usr/bin/env python3
"""Tests for the pinned guest package metadata and digest checks."""

import hashlib
import importlib.util
import lzma
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("package", Path(__file__).with_name("qa-vm-package.py"))
package = importlib.util.module_from_spec(spec)
spec.loader.exec_module(package)


class PackageTests(unittest.TestCase):
    def make(self, root):
        data = b"synthetic package"
        deb = root / "bubblewrap.deb"
        deb.write_bytes(data)
        stanza = (f"Package: bubblewrap\nVersion: {package.VERSION}\nArchitecture: amd64\n"
                  f"Filename: pool/main/b/bubblewrap/test.deb\nSize: {len(data)}\n"
                  f"SHA256: {hashlib.sha256(data).hexdigest()}\n\n").encode()
        index = root / "Packages.xz"
        compressed = lzma.compress(stanza)
        index.write_bytes(compressed)
        release = root / "InRelease"
        release.write_text(f"\nOrigin: Ubuntu\nSuite: jammy-updates\nSHA256:\n "
                           f"{hashlib.sha256(compressed).hexdigest()} {len(compressed)} {package.INDEX_PATH}\n")
        return release, index, deb

    def test_digest_chain_and_package_tamper(self):
        with tempfile.TemporaryDirectory() as directory:
            release, index, deb = self.make(Path(directory))
            expected = hashlib.sha256(deb.read_bytes()).hexdigest()
            with patch.object(package, "PACKAGE_SHA256", expected):
                self.assertEqual(package.verify_files(release, index, deb), expected)
                deb.write_bytes(b"tampered")
                with self.assertRaises(ValueError):
                    package.verify_files(release, index, deb)

    def test_index_tamper_and_duplicate_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            release, index, deb = self.make(Path(directory))
            index.write_bytes(index.read_bytes() + b"x")
            with self.assertRaises(ValueError):
                package.verify_files(release, index, deb)
        with self.assertRaises(ValueError):
            package.parse_package(b"Package: bubblewrap\nPackage: bubblewrap\n")

    def test_reject_wrong_release_and_ambiguous_index(self):
        with self.assertRaises(ValueError):
            package.parse_release(b"\nOrigin: Ubuntu\nSuite: other\n")
        line = f" {'a' * 64} 1 {package.INDEX_PATH}\n"
        with self.assertRaises(ValueError):
            package.parse_release(("\nOrigin: Ubuntu\nSuite: jammy-updates\nSHA256:\n" + line * 2).encode())


if __name__ == "__main__":
    unittest.main()
