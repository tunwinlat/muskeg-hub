#!/usr/bin/env python3
"""Record only the trusted runner identity required for the scoped KVM launch."""

import grp
import os
import stat
import sys


def main() -> int:
    try:
        uid, gid = os.getuid(), os.getgid()
        if uid <= 0 or gid <= 0 or os.getresuid() != (uid,) * 3 or os.getresgid() != (gid,) * 3:
            raise ValueError("unexpected runner identity")
        kvm_gid = grp.getgrnam("kvm").gr_gid
        device = os.stat("/dev/kvm", follow_symlinks=False)
        if (kvm_gid <= 0 or kvm_gid == gid or not stat.S_ISCHR(device.st_mode)
                or device.st_gid != kvm_gid or device.st_rdev != os.makedev(10, 232)):
            raise ValueError("unexpected KVM device or group")
        netns = os.stat("/proc/self/ns/net").st_ino
        print(uid, gid, kvm_gid, netns)
    except (OSError, KeyError, ValueError) as exc:
        print(f"offline VM runner identity rejected: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
