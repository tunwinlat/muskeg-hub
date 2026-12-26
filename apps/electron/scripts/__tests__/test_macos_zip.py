import importlib.util
from pathlib import Path
import stat
import tempfile
import unittest
import zipfile

script = Path(__file__).resolve().parents[1] / "check-macos-zip.py"
spec = importlib.util.spec_from_file_location("check_macos_zip", script)
validator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(validator)


class ZipLayoutTest(unittest.TestCase):
    def validate(self, entries):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "app.zip"
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr("Muskeg Hub.app/Contents/Info.plist", "fixture")
                for name, value, is_link in entries:
                    member = zipfile.ZipInfo(name)
                    if is_link:
                        member.create_system = 3
                        member.external_attr = (stat.S_IFLNK | 0o777) << 16
                    archive.writestr(member, value)
            validator.validate(path)

    def test_relative_framework_symlink(self):
        self.validate([
            ("Muskeg Hub.app/Contents/Versions/Current", "A", True),
            ("Muskeg Hub.app/Contents/Versions/A/helper", "fixture", False),
        ])

    def test_rejects_escaping_paths_links_and_collisions(self):
        for entries in [
            [("Muskeg Hub.app/../../outside", "fixture", False)],
            [("extra", "fixture", False)],
            [("Muskeg Hub.app/Contents/link", "../../../outside", True)],
            [("Muskeg Hub.app/Contents/info.plist", "duplicate", False)],
            [
                ("Muskeg Hub.app/Contents/link", "safe", True),
                ("Muskeg Hub.app/Contents/link/file", "fixture", False),
            ],
        ]:
            with self.subTest(entries=entries), self.assertRaises(ValueError):
                self.validate(entries)


if __name__ == "__main__":
    unittest.main()
