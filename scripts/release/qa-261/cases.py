"""Retain only named fixture outcomes, including tests which did not execute."""
import json
import re
import sys
from pathlib import Path

log, receipt = map(Path, sys.argv[1:])
cases = {"installed_prerequisites": "unavailable"}
for profile in ("explore", "workspace"):
    for operation in ("read", "normalized_read", "list", "alias_read", "alias_list"):
        cases[f"{profile}_deny_{operation}"] = "unavailable"
    for control in ("readable", "authorized"):
        cases[f"{profile}_{control}_control"] = "unavailable"

for line in log.read_text(errors="replace").splitlines():
    match = re.match(r"^\((pass|fail|skip)\).*\bqa261_(\w+)\b", line)
    if match:
        status, case = match.groups()
        if case in cases:
            cases[case] = status

receipt.write_text(json.dumps(cases, indent=2) + "\n")
sys.exit(any(status != "pass" for status in cases.values()))
