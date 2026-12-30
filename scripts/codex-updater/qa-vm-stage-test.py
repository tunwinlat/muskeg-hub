#!/usr/bin/env python3
"""Tests for exact tracked inputs and safe staged paths."""

import hashlib
import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("stage", Path(__file__).with_name("qa-vm-stage.py"))
stage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stage)


def blob(data):
    return hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()


class StageTests(unittest.TestCase):
    def test_install_does_not_start_when_staging_is_over_budget(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "one-byte").write_bytes(b"x")
            self.assertGreaterEqual(stage.staging_size(root, {"PATH": "/usr/bin:/bin"}), 1)
            with patch.object(stage, "STAGING_LIMIT", 0), patch.object(stage, "staging_size", return_value=1), \
                 patch.object(stage.subprocess, "Popen") as spawn:
                with self.assertRaisesRegex(ValueError, "budget"):
                    stage.install_dependencies(Path("/usr/bin/false"), root, root, {"PATH": "/usr/bin:/bin"})
                spawn.assert_not_called()

    def test_exact_content_modes_and_links(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            file = root / "file"
            file.write_bytes(b"tracked\n")
            file.chmod(0o644)
            (root / "link").symlink_to("file")
            entries = (f"100644 blob {blob(b'tracked' + bytes([10]))}\tfile\0"
                       f"120000 blob {blob(b'file')}\tlink\0").encode()
            stage.validate_tree(root)
            stage.verify_tracked(root, entries, "sha1")
            file.write_text("altered")
            with self.assertRaises(ValueError):
                stage.verify_tracked(root, entries, "sha1")

    def test_refuses_credential_paths_and_escape(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / ".npmrc").write_text("fixture")
            with self.assertRaises(ValueError):
                stage.validate_tree(root)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "escape").symlink_to("/etc/passwd")
            with self.assertRaises(ValueError):
                stage.validate_tree(root)

    def test_removes_only_regular_dependency_npmrc(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            package = root / "node_modules" / "fixture"
            package.mkdir(parents=True)
            (package / ".npmrc").write_text("package configuration")
            (package / "code.js").write_text("package code")
            (root / ".npmrc").write_text("source configuration")
            self.assertEqual(stage.remove_dependency_npmrc(root), 1)
            self.assertTrue((package / "code.js").is_file())
            self.assertTrue((root / ".npmrc").is_file())
            with self.assertRaises(ValueError):
                stage.validate_tree(root)

    def test_dependency_npmrc_symlink_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            package = root / "node_modules" / "fixture"
            package.mkdir(parents=True)
            target = root / "target"
            target.write_text("unchanged")
            (package / ".npmrc").symlink_to(target)
            with self.assertRaises(ValueError):
                stage.remove_dependency_npmrc(root)
            self.assertEqual(target.read_text(), "unchanged")

    def test_rejects_submodules_and_mode_changes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            f = root / "executable"
            f.write_text("x")
            f.chmod(0o755)
            entries = f"100644 blob {blob(b'x')}\texecutable\0".encode()
            with self.assertRaises(ValueError):
                stage.verify_tracked(root, entries, "sha1")
            with self.assertRaises(ValueError):
                stage.verify_tracked(root, b"160000 commit abc\tmodule\0", "sha1")


if __name__ == "__main__":
    unittest.main()
