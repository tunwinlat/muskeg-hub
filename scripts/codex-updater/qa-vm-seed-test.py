#!/usr/bin/env python3
"""Tests for root-owned, offline guest seed configuration."""

import base64
import importlib.util
import json
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("seed", Path(__file__).with_name("qa-vm-seed.py"))
seed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(seed)


class SeedTests(unittest.TestCase):
    def test_fixed_offline_config(self):
        raw = seed.cloud_config(b"#!/bin/sh\n", b"executor", b"fixture", "a" * 64, "b" * 40, "c" * 64)
        self.assertTrue(raw.startswith("#cloud-config\n"))
        data = json.loads(raw.split("\n", 1)[1])
        self.assertEqual(data["users"], [])
        self.assertFalse(data["ssh_pwauth"])
        self.assertFalse(data["package_update"])
        self.assertTrue(all(item["owner"] == "root:root" for item in data["write_files"]))
        files = {item["path"]: item for item in data["write_files"]}
        self.assertEqual(files["/root/codex-qa/nonce"]["permissions"], "0400")
        self.assertEqual(base64.b64decode(files["/root/codex-qa/nonce"]["content"]), b"a" * 64 + b"\n")

    def test_reject_invalid_input(self):
        with self.assertRaises(ValueError):
            seed.cloud_config(b"x", b"executor", b"fixture", "not-a-nonce", "b" * 40, "c" * 64)


if __name__ == "__main__":
    unittest.main()
