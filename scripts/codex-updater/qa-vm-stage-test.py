#!/usr/bin/env python3
"""Tests for exact tracked inputs and safe staged paths."""

import hashlib
import importlib.util
import io
import os
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("stage", Path(__file__).with_name("qa-vm-stage.py"))
stage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(stage)


def blob(data):
    return hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()


class StageTests(unittest.TestCase):
    def test_vendor_bwrap_digest_mode_and_link(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "fixture"
            path.write_bytes(b"synthetic vendor helper")
            with patch.object(stage, "VENDOR_BWRAP_PATH", Path("fixture")), \
                 patch.object(stage, "VENDOR_BWRAP_SHA256", hashlib.sha256(path.read_bytes()).hexdigest()):
                stage.restrict_vendor_bwrap(root)
                self.assertEqual(path.stat().st_mode & 0o7777, 0o700)
                path.write_bytes(b"altered")
                with self.assertRaises(ValueError):
                    stage.restrict_vendor_bwrap(root)
                path.unlink()
                path.symlink_to("elsewhere")
                with self.assertRaises(ValueError):
                    stage.restrict_vendor_bwrap(root)

    def test_install_does_not_start_when_staging_is_over_budget(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "one-byte").write_bytes(b"x")
            self.assertGreaterEqual(stage.staging_size(root, {"PATH": "/usr/bin:/bin"}), 1)
            with patch.object(stage, "STAGING_LIMIT", 0), patch.object(stage, "staging_size", return_value=1), \
                 patch.object(stage.subprocess, "Popen") as spawn:
                with self.assertRaisesRegex(ValueError, "dependency staging"):
                    stage.install_dependencies(Path("/usr/bin/false"), root, root, {"PATH": "/usr/bin:/bin"})
                spawn.assert_not_called()

    def test_size_monitor_failure_is_distinct_and_hides_details(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            error = subprocess.CalledProcessError(1, "private path")
            output = io.StringIO()
            with redirect_stderr(output), patch.object(stage, "staging_size", side_effect=error):
                with self.assertRaises(ValueError):
                    stage.install_dependencies(Path("/usr/bin/false"), root, root, {})
            self.assertEqual(output.getvalue(), "qa-dependency: size-monitor\n")

    def test_vanished_sample_still_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            output = io.StringIO()
            with redirect_stderr(output), patch.object(stage, "staging_size", side_effect=stage.SizeMonitorVanished(1)):
                with self.assertRaises(ValueError):
                    stage.install_dependencies(Path("/usr/bin/false"), root, root, {})
            self.assertEqual(output.getvalue(), "qa-dependency: size-monitor-vanished\n")

    def test_du_vanished_and_other_errors_are_distinct(self):
        def run_with(error, summary=b"0\t.\n"):
            def fake_run(*args, **kwargs):
                self.assertEqual(args[0][:4], ["/usr/bin/prlimit", "--fsize=65536:65536", "--", "/usr/bin/du"])
                self.assertNotIn("preexec_fn", kwargs)
                kwargs["stderr"].write(error)
                return subprocess.CompletedProcess(args[0], 1, stdout=summary)
            with patch.object(stage.subprocess, "run", side_effect=fake_run):
                return stage.staging_size(Path("."), {})
        with self.assertRaises(stage.SizeMonitorVanished):
            run_with(b"du: cannot access fixture: No such file or directory\n")
        with self.assertRaises(subprocess.CalledProcessError):
            run_with(b"du: cannot access fixture: Permission denied\n")
        with self.assertRaises(ValueError):
            run_with(b"du: cannot access fixture: No such file or directory\n", b"0\t.\n1\t.\n")
        with self.assertRaises(subprocess.CalledProcessError):
            run_with(b"du: cannot access fixture: No such file or directory\nother error\n")

    def test_partial_sample_only_while_running_final_is_strict(self):
        def attempt(samples, polls=(None, None, 0, 0, 0)):
            process = Mock()
            process.stdout = io.BytesIO(b"")
            process.poll.side_effect = polls
            process.returncode = 0
            with tempfile.TemporaryDirectory() as directory, \
                 patch.object(stage, "staging_size", side_effect=samples), \
                 patch.object(stage.subprocess, "Popen", return_value=process), \
                 patch.object(stage.os, "killpg"), \
                 patch.object(stage.time, "sleep"), redirect_stderr(io.StringIO()):
                root = Path(directory)
                stage.install_dependencies(Path("/bin/true"), root, root, {})
        attempt([0, stage.SizeMonitorVanished(10), 11])
        with self.assertRaises(ValueError):
            attempt([0, stage.SizeMonitorVanished(10), stage.SizeMonitorVanished(11)])
        with self.assertRaises(ValueError):
            attempt([0, stage.SizeMonitorVanished(stage.STAGING_LIMIT + 1)])
        attempt([0, stage.SizeMonitorVanished(10), 11, 12], (None, 0, 0, 0))
        with self.assertRaises(ValueError):
            attempt([0, stage.SizeMonitorVanished(10), stage.SizeMonitorVanished(11)], (None, 0, 0))
        with self.assertRaises(ValueError):
            attempt([0, stage.SizeMonitorVanished(10), subprocess.CalledProcessError(1, "du")], (None, 0, 0))

    def test_installer_exit_is_classified_without_raw_output(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bun = root / "fixture"
            bun.write_text("#!/bin/sh\nprintf '%s\\n' 'error: GET https://example.invalid/private-token - 403'\nexit 7\n")
            bun.chmod(0o755)
            output = io.StringIO()
            with redirect_stderr(output):
                with self.assertRaises(ValueError):
                    stage.install_dependencies(bun, root, root, {"PATH": "/usr/bin:/bin"})
            self.assertEqual(output.getvalue(), "qa-dependency-exit: 7\nqa-dependency: http-403\n")

    def test_installer_failure_categories_are_fixed(self):
        for sample, status, expected in [
            (b"frozen lockfile mismatch", 1, "lockfile"),
            (b"TLS certificate", 1, "tls"),
            (b"EAI_AGAIN", 1, "dns"),
            (b"package not found", 1, "package-not-found"),
            (b"error: GET https://example.invalid/package - 403\n", 1, "http-403"),
            (b"error: HEAD https://example.invalid/package - 404\r\n", 1, "http-404"),
            (b"error: POST https://example.invalid/package - 403\n", 1, "installer-other"),
            (b"error: GET https://example.invalid/package - 418\n", 1, "installer-other"),
            (b"error: GET https://example.invalid/package - 403 private-data\n", 1, "installer-other"),
            (b"private unknown", 1, "installer-other"),
            (b"", -4, "illegal-instruction"),
        ]:
            with self.subTest(expected=expected):
                self.assertEqual(stage.classify_install_failure(sample, status), expected)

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
