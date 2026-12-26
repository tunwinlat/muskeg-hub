"""Validate both Mac artifact archives before moving their payloads into assembly."""
import shutil
import stat
import sys
import zipfile
from contextlib import ExitStack
from pathlib import Path


def stage(source, destination):
    inputs = []
    with ExitStack() as stack:
        for arch in ("arm64", "x64"):
            staging = source / arch
            if staging.is_symlink():
                raise ValueError(f"Unexpected staging directory link: {staging}")
            archives = list(staging.iterdir())
            if len(archives) != 1 or archives[0].is_symlink() or not archives[0].is_file():
                raise ValueError(f"Expected one regular artifact archive in {staging}")
            archive = stack.enter_context(zipfile.ZipFile(archives[0]))
            entries = archive.infolist()
            expected = [f"Muskeg-Hub-{arch}.{ext}" for ext in ("dmg", "zip")]
            if sorted(entry.orig_filename for entry in entries) != expected:
                raise ValueError(f"Unexpected or duplicate entries in the {arch} artifact")
            for entry in entries:
                unix_type = stat.S_IFMT(entry.external_attr >> 16)
                if unix_type not in (0, stat.S_IFREG) or entry.external_attr & 0x18 or entry.file_size <= 0:
                    raise ValueError(f"Expected a nonempty regular file: {entry.filename}")
                target = destination / entry.filename
                if target.exists() or target.is_symlink():
                    raise ValueError(f"Assembly asset already exists: {target}")
                inputs.append((archive, entry, target))

        for archive, entry, target in inputs:
            with archive.open(entry) as payload, target.open("xb") as output:
                shutil.copyfileobj(payload, output)


if __name__ == "__main__":
    stage(Path(sys.argv[1]), Path(sys.argv[2]))
