import os
import sys
from pathlib import Path

p = Path('/proc') / sys.argv[1]
status = dict(line.split(':', 1) for line in (p / 'status').read_text().splitlines() if ':' in line)

def require(ok, message):
    if not ok:
        raise RuntimeError(message)

for key, expected in (('Uid', os.getuid()), ('Gid', os.getgid())):
    values = list(map(int, status[key].split()))
    print(key, values)
    require(expected != 0 and values == [expected] * 4, key)
require(not status['Groups'].strip(), 'supplementary groups')
for key in ('CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb'):
    print(key, status[key].strip())
    require(int(status[key], 16) == 0, key)
print('NoNewPrivs', status['NoNewPrivs'].strip())
require(status['NoNewPrivs'].strip() == '1', 'no-new-privs')
try:
    print('AppArmor profile', (p / 'attr/current').read_text().strip())
except OSError:
    print('AppArmor profile unavailable')
require(os.stat(p / 'ns/user').st_ino == os.stat('/proc/self/ns/user').st_ino, 'unexpected user namespace')
for key in ('uid_map', 'gid_map'):
    mapping = (p / key).read_text().strip()
    print(key, mapping)
    require(mapping.split() == ['0', '0', '4294967295'], key)
