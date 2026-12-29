#!/usr/bin/env python3
"""Fail closed if the offline compatibility sandbox is not in effect."""
import errno
import os
import socket
import sys

def require(condition, message):
    if not condition:
        raise RuntimeError(message)

require(os.environ.get("HOME") == "/tmp/home" and not os.listdir("/tmp/home"), "home is not empty")
uid, gid = map(int, sys.argv[1:])
require(uid != 0 and gid != 0, "expected unprivileged identity")
require(os.getuid() == os.geteuid() == uid, "unexpected uid")
require(os.getgid() == os.getegid() == gid, "unexpected gid")
status = dict(line.split(":", 1) for line in open("/proc/self/status") if ":" in line)
require(all(int(x) == uid for x in status["Uid"].split()), "uid fields differ")
require(all(int(x) == gid for x in status["Gid"].split()), "gid fields differ")
require(not os.getgroups(), "supplementary groups present")
for name in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"):
    require(int(status[name].strip(), 16) == 0, name)
require(status["NoNewPrivs"].strip() == "1", "no-new-privs missing")
require({name for _, name in socket.if_nameindex()} == {"lo"}, "unexpected network interface")
with open("/tmp/offline-control-write", "w") as f:
    f.write("ok")
os.unlink("/tmp/offline-control-write")
try:
    fd = os.open(__file__, os.O_WRONLY)
    os.close(fd)
except OSError as exc:
    require(exc.errno == errno.EROFS, str(exc))
else:
    raise RuntimeError("root filesystem is writable")
with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    with socket.create_connection(listener.getsockname(), timeout=2) as client:
        conn, _ = listener.accept()
        conn.close()
with socket.socket() as external:
    external.settimeout(2)
    try:
        external.connect(("192.0.2.1", 443))
    except OSError as exc:
        require(exc.errno == errno.ENETUNREACH, str(exc))
    else:
        raise RuntimeError("external network reachable")
