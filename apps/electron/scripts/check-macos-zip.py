"""Check the expected Electron Builder ZIP layout before extracting it on macOS."""
import posixpath
import stat
import sys
import unicodedata
import zipfile

APP = "Muskeg Hub.app"


def validate(path):
    names = set()
    nondirectories = set()
    has_info_plist = False
    ancestors = set()
    with zipfile.ZipFile(path) as archive:
        for entry in archive.infolist():
            name = entry.orig_filename.rstrip("/")
            parts = name.split("/")
            if parts[0] != APP or any(
                part in ("", ".", "..") or "\\" in part or
                any(ord(char) < 32 or ord(char) == 127 for char in part)
                for part in parts
            ):
                raise ValueError("unexpected archive member path")
            key = unicodedata.normalize("NFD", name).casefold()
            if key in names:
                raise ValueError("duplicate archive member path")
            # Opening checks that each local header and central-directory path agree.
            archive.open(entry).close()
            names.add(key)
            key_parts = key.split("/")
            ancestors.update("/".join(key_parts[:index]) for index in range(1, len(key_parts)))
            kind = stat.S_IFMT(entry.external_attr >> 16)
            if kind == stat.S_IFLNK:
                if entry.file_size > 4096:
                    raise ValueError("unexpected symlink target length")
                target = archive.read(entry).decode("utf-8")
                resolved = posixpath.normpath(posixpath.join(posixpath.dirname(name), target))
                if (not target or target.startswith("/") or "\\" in target or
                    any(ord(char) < 32 or ord(char) == 127 for char in target) or
                    not (resolved == APP or resolved.startswith(APP + "/"))):
                    raise ValueError("archive symlink leaves the app bundle")
            elif kind not in (0, stat.S_IFREG, stat.S_IFDIR):
                raise ValueError("unexpected archive member type")
            if not entry.is_dir():
                nondirectories.add(key)
                if name == APP + "/Contents/Info.plist" and kind in (0, stat.S_IFREG):
                    has_info_plist = True
            elif kind not in (0, stat.S_IFDIR):
                raise ValueError("archive directory has inconsistent type")
    if nondirectories & ancestors or APP.casefold() in nondirectories:
        raise ValueError("archive contains an entry beneath a file or symlink")
    if not has_info_plist:
        raise ValueError("archive is missing the app Info.plist")


if __name__ == "__main__":
    try:
        validate(sys.argv[1])
    except (ValueError, OSError, zipfile.BadZipFile) as error:
        sys.exit(f"Invalid macOS release ZIP: {error}")
