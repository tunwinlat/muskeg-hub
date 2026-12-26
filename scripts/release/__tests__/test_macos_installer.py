import base64
import hashlib
from pathlib import Path
import subprocess
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[2] / "install-app.sh"
DIGEST = base64.b64encode(hashlib.sha512(b"synthetic ZIP").digest()).decode()
ARM, INTEL = "Muskeg-Hub-arm64.zip", "Muskeg-Hub-x64.zip"

STUB = """#!/bin/bash
case "@{0##*/}" in
uname) if [ "$1" = -s ]; then echo Darwin; else echo x86_64; fi ;;
sysctl) echo "$TEST_ROSETTA" ;;
yq) exit 99 ;;
curl)
    if [[ "@{!#}" == */latest-mac.yml ]]; then cat "$TEST_MANIFEST"
    else
        echo "@{!#}" >> "$TEST_LOG"
        while [ "$1" != -o ]; do shift; done
        printf %s 'synthetic ZIP' > "$2"
    fi ;;
ditto)
    [ "$1" = --qtn ] || exit 99
    mkdir -p "@{!#}/Muskeg Hub.app"
    echo new > "@{!#}/Muskeg Hub.app/marker" ;;
codesign)
    if [ "$1" = -dv ]; then
        if [[ "@{!#}" == */new/* ]]; then echo TeamIdentifier=NEWTEAM123
        else echo TeamIdentifier=OLDTEAM123; fi
    elif [[ "@{!#}" == */new/* ]]; then
        [ "$TEST_FAILURE" != signature ]
    else
        [ "$TEST_FAILURE" = signer ]
    fi ;;
plutil) if [ "$TEST_FAILURE" = bundle ]; then echo wrong; else echo ca.pocotech.muskeg-hub; fi ;;
xcrun) [ "$TEST_FAILURE" != staple ] ;;
spctl) [ "$TEST_FAILURE" != gatekeeper ] ;;
lipo) if [ "$TEST_ROSETTA" = 1 ]; then echo arm64; else echo x86_64; fi ;;
pgrep) exit 1 ;;
mv)
    if [ "$TEST_FAILURE" = move ] && [[ "$1" == */new/* ]]; then exit 1; fi
    exec /bin/mv "$@" ;;
esac
""".replace("@{", "${")


class MacInstaller(unittest.TestCase):
    def install(self, entries=None, rosetta=False, yq=False, fail=""):
        if entries is None:
            entries = [(ARM, DIGEST), (INTEL, DIGEST)]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            bin_dir = root / "bin"
            dest = root / "Applications"
            old_app = dest / "Muskeg Hub.app"
            log = root / "downloads"
            manifest = root / "manifest"
            installer = root / "install.sh"
            bin_dir.mkdir()
            old_app.mkdir(parents=True)
            marker = old_app / "marker"
            marker.write_text("old")
            log.touch()
            files = "".join(f"  - url: {name}\n    sha512: {digest}\n    size: 13\n" for name, digest in entries)
            manifest.write_text(f"version: 1.2.3\nfiles: \n{files}path: {ARM}\nsha512: {DIGEST}\n")
            commands = ["uname", "sysctl", "curl", "ditto", "codesign", "plutil", "xcrun", "spctl", "lipo", "pgrep", "mv"]
            for cmd in commands + (["yq"] if yq else []):
                path = bin_dir / cmd
                path.write_text(STUB)
                path.chmod(0o755)
            # Redirect the destination to a fixture with all native operations mocked.
            installer.write_text(SOURCE.read_text().replace('INSTALL_DIR="/Applications"', 'INSTALL_DIR="$TEST_DEST"'))
            run = subprocess.run(["bash", str(installer)], capture_output=True, text=True, env={
                "PATH": f"{bin_dir}:/usr/bin:/bin", "HOME": directory,
                "TEST_DEST": str(dest), "TEST_MANIFEST": str(manifest), "TEST_LOG": str(log),
                "TEST_ROSETTA": "1" if rosetta else "0", "TEST_FAILURE": fail,
            })
            self.assertFalse((dest / ".muskeg-install.lock").exists(), run.stderr)
            return run, marker.read_text().strip(), log.read_text().strip()

    def test_intel_with_yq_and_rosetta_without_yq(self):
        for rosetta, yq, expected in [(False, True, INTEL), (True, False, ARM)]:
            run, marker, url = self.install(rosetta=rosetta, yq=yq)
            self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
            self.assertEqual(marker, "new")
            self.assertTrue(url.endswith("/" + expected), url)

    def test_missing_or_duplicate_exact_entry_fails_before_download(self):
        for entries in [[(ARM, DIGEST)], [(INTEL, DIGEST), (INTEL, DIGEST)]]:
            run, marker, url = self.install(entries=entries)
            self.assertEqual((run.returncode, marker, url), (1, "old", ""))

    def test_selected_zip_digest_is_checked(self):
        run, marker, url = self.install(entries=[(ARM, DIGEST), (INTEL, "A" * 86 + "==")])
        self.assertEqual((run.returncode, marker), (1, "old"))
        self.assertTrue(url.endswith("/" + INTEL))
        self.assertIn("Checksum verification failed", run.stdout)

    def test_failed_checks_or_replacement_keep_prior_app(self):
        for failure in ["signature", "bundle", "signer", "staple", "gatekeeper", "move"]:
            with self.subTest(failure=failure):
                run, marker, _ = self.install(fail=failure)
                self.assertEqual((run.returncode, marker), (1, "old"), run.stdout)


if __name__ == "__main__":
    unittest.main()
