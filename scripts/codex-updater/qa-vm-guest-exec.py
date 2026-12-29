#!/usr/bin/env python3
"""Root-owned guest test launcher: no inherited console or extra descriptors."""

import subprocess
import sys


def command() -> list[str]:
    return ["/usr/bin/setpriv", "--reuid", "19874", "--regid", "19874", "--clear-groups",
            "--inh-caps=-all", "--ambient-caps=-all", "--bounding-set=-all", "--no-new-privs",
            "/usr/bin/env", "-i", "PATH=/mnt/codex-qa/bin:/usr/bin:/bin", "HOME=/tmp/codex-qa-home",
            "TMPDIR=/tmp/codex-qa-tmp", "LANG=C.UTF-8", "/usr/bin/bash",
            "scripts/codex-updater/compatibility.sh", "--offline", "0.180.0"]


def main() -> int:
    try:
        with open("/root/codex-qa/test.log", "wb") as output:
            result = subprocess.run(command(), cwd="/mnt/codex-qa/tree", stdin=subprocess.DEVNULL,
                                    stdout=output, stderr=subprocess.STDOUT, close_fds=True,
                                    start_new_session=True,
                                    env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}, timeout=900)
        return 0 if result.returncode == 0 else 1
    except (OSError, subprocess.SubprocessError):
        return 1


if __name__ == "__main__":
    sys.exit(main())
