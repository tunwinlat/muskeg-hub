import importlib.util
import stat
import tempfile
import unittest
import warnings
import zipfile
from pathlib import Path

SPEC = importlib.util.spec_from_file_location(
    "stage_macos_assets", Path(__file__).parents[1] / "stage-macos-assets.py"
)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class StageMacAssetsTest(unittest.TestCase):
    def setUp(self):
        scratch = self.enterContext(tempfile.TemporaryDirectory())
        self.source = Path(scratch) / "staging"
        self.destination = Path(scratch) / "assets"
        self.destination.mkdir()
        for arch in ("arm64", "x64"):
            (self.source / arch).mkdir(parents=True)
            self.write_archive(arch)

    def write_archive(self, arch, extra=None, dmg_type=stat.S_IFREG):
        with zipfile.ZipFile(self.source / arch / "download.zip", "w") as artifact:
            dmg = zipfile.ZipInfo(f"Muskeg-Hub-{arch}.dmg")
            dmg.create_system = 3
            dmg.external_attr = (dmg_type | 0o644) << 16
            artifact.writestr(dmg, b"dmg")
            artifact.writestr(f"Muskeg-Hub-{arch}.zip", b"zip")
            if extra is not None:
                with warnings.catch_warnings():
                    warnings.simplefilter("ignore", UserWarning)
                    artifact.writestr(extra, b"extra")

    def test_accepts_two_normal_files_per_architecture(self):
        MODULE.stage(self.source, self.destination)
        self.assertEqual(len(list(self.destination.iterdir())), 4)
        self.assertEqual((self.destination / "Muskeg-Hub-x64.zip").read_bytes(), b"zip")

    def test_rejects_duplicates_aliases_and_extra_nodes_before_combining(self):
        for entry in ("Muskeg-Hub-x64.dmg", "./Muskeg-Hub-x64.zip", "subdir/", ".hidden", "Muskeg-Hub-arm64.zip"):
            with self.subTest(entry=entry):
                self.write_archive("x64", extra=entry)
                with self.assertRaises(ValueError):
                    MODULE.stage(self.source, self.destination)
                self.assertFalse(list(self.destination.iterdir()))

    def test_rejects_symlink_and_special_file_members(self):
        for node_type in (stat.S_IFLNK, stat.S_IFIFO, stat.S_IFDIR):
            with self.subTest(node_type=node_type):
                self.write_archive("x64", dmg_type=node_type)
                with self.assertRaises(ValueError):
                    MODULE.stage(self.source, self.destination)
                self.assertFalse(list(self.destination.iterdir()))

    def test_rejects_collision_with_an_existing_assembly_file(self):
        existing = self.destination / "Muskeg-Hub-x64.zip"
        existing.write_bytes(b"existing")
        with self.assertRaises(ValueError):
            MODULE.stage(self.source, self.destination)
        self.assertEqual(list(self.destination.iterdir()), [existing])
        self.assertEqual(existing.read_bytes(), b"existing")


if __name__ == "__main__":
    unittest.main()
