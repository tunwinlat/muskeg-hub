#!/usr/bin/env python3
"""Fail-closed tests for the pinned 11-case credential fixture summary."""

import importlib.util
import subprocess
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("fixture", Path(__file__).with_name("qa-vm-fixture.py"))
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


def good() -> str:
    live = "#20 credential protection, live against the bundled Codex (linux) > "
    names = [
        "alias listing classification accepts only exact metadata",
        "#20 profile mapping > Explore and Ask/Guarded use the two sandboxed profiles; Execute is the unsandboxed one",
        "staging stays denied with broad, descendant and aliased writable roots",
        live + "#203 denies new backup and WhatsApp files on a second shell command in the same turn",
        live + "safe (muskeg-explore): commands can't read auth.json or Craft's secrets; ordinary paths stay readable",
        live + "ask (muskeg-workspace): commands can't read auth.json or Craft's secrets; ordinary paths stay readable",
        live + "guarded (muskeg-workspace): commands can't read auth.json or Craft's secrets; ordinary paths stay readable",
        live + "both sandboxed profiles block Private file reads and listings, including aliases",
        live + "both profiles deny staged upload writes and allow ordinary plans writes",
        live + "known residual, by design: Execute (no sandbox) can read auth.json",
        live + "a thread started with Craft's config applies its profile, and CODEX_HOME is not in command envs",
    ]
    lines = [fixture.HEADER, *["(pass) " + name + " [1.00ms]" for name in names],
             " 11 pass", " 0 fail", "Ran 11 tests across 1 file. [20.00ms]"]
    return "\n".join(lines) + "\n"


class FixtureTests(unittest.TestCase):
    def check(self, text, accepted=False):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "log"
            path.write_text(text)
            if accepted:
                fixture.verify(path)
            else:
                with self.assertRaises(ValueError):
                    fixture.verify(path)

    def test_exact_all_cases(self):
        self.check("prior output\n" + good(), accepted=True)

    def test_missing_duplicate_or_extra_case(self):
        lines = good().splitlines()
        self.check("\n".join(lines[:1] + lines[2:]) + "\n")
        self.check(good() + "(pass) extra\n")
        self.check(good() + "(pass) " + sorted(fixture.EXPECTED)[0] + "\n")

    def test_skip_truncation_and_duplicate_header(self):
        self.check(good() + "(skip) live control\n")
        self.check(good() + "[credential-sandbox.test] skipped: unavailable\n")
        self.check(good().replace(" 11 pass\n", " 10 pass\n"))
        self.check(good().replace("Ran 11 tests", "Ran 10 tests"))
        self.check(good() + fixture.HEADER + "\n")

    def test_oversize(self):
        self.check("x" * (fixture.LIMIT + 1) + good())

    def test_skip_classifier_returns_only_fixed_categories(self):
        phases = {
            "control": "the Codex sandbox can't run here (control exit 1: ",
            "start": "the bundled Codex app-server didn't start or refused command/exec (",
        }
        clues = {"execvp": "bwrap: execvp failed", "loopback": "RTM_NEWADDR operation not permitted",
                 "userns": "creating user namespace failed", "uid": "setresuid failed",
                 "egress": "Network is unreachable", "syscall": "Bad system call",
                 "permission": "Operation not permitted", "other": "unrecognized"}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "log"
            for phase, prefix in phases.items():
                for category, clue in clues.items():
                    with self.subTest(phase=phase, category=category):
                        path.write_text(fixture.SKIP_MARKER + prefix + clue + " PRIVATE-DATA)\n")
                        self.assertEqual(fixture.classify_skip(path), phase + "-" + category)
            path.write_text(fixture.SKIP_MARKER + "no bundled Codex runtime for linux-x64\n")
            self.assertEqual(fixture.classify_skip(path), "runtime-absent")
            path.write_text(fixture.SKIP_MARKER + phases["control"] + "\nbwrap: execvp failed)\n")
            self.assertEqual(fixture.classify_skip(path), "control-execvp")
            path.write_text(fixture.SKIP_MARKER + phases["control"] + "unrecognized)\nexecvp in unrelated output\n")
            self.assertEqual(fixture.classify_skip(path), "control-other")
            path.write_text(fixture.SKIP_MARKER + phases["control"] + "unterminated execvp\n")
            self.assertEqual(fixture.classify_skip(path), "unknown")
            path.write_text(fixture.SKIP_MARKER + "unknown PRIVATE-DATA\n")
            result = subprocess.run(["/usr/bin/python3", "-I", str(Path(fixture.__file__)), "--classify-skip", str(path)],
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, check=True)
            self.assertEqual((result.stdout, result.stderr), ("unknown\n", ""))
            path.write_text((fixture.SKIP_MARKER + "unknown\n") * 2)
            self.assertEqual(fixture.classify_skip(path), "unknown")
            path.write_text("x" * (fixture.LIMIT + 1))
            self.assertEqual(fixture.classify_skip(path), "unknown")


if __name__ == "__main__":
    unittest.main()
