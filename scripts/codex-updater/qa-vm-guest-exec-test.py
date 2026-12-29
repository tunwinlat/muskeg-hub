#!/usr/bin/env python3
"""Verify the guest test launcher does not inherit the supervisor channel."""

import importlib.util
import subprocess
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import mock_open, patch

spec = importlib.util.spec_from_file_location("guestexec", Path(__file__).with_name("qa-vm-guest-exec.py"))
guest = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guest)


class GuestExecTests(unittest.TestCase):
    def test_fixed_command_and_disconnected_descriptors(self):
        with patch("builtins.open", mock_open()), patch.object(guest.subprocess, "run", return_value=SimpleNamespace(returncode=0)) as run:
            self.assertEqual(guest.main(), 0)
        args, options = run.call_args
        command = args[0]
        self.assertEqual(command[0], "/usr/bin/setpriv")
        self.assertIn("--no-new-privs", command)
        self.assertEqual(command[-2:], ["--offline", "0.180.0"])
        self.assertEqual(options["stdin"], subprocess.DEVNULL)
        self.assertTrue(options["close_fds"])
        self.assertTrue(options["start_new_session"])
        self.assertEqual(options["stderr"], subprocess.STDOUT)
        self.assertEqual(options["env"], {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"})

    def test_timeout_fails_closed(self):
        with patch("builtins.open", mock_open()), patch.object(guest.subprocess, "run", side_effect=subprocess.TimeoutExpired("test", 1)):
            self.assertEqual(guest.main(), 1)


if __name__ == "__main__":
    unittest.main()
