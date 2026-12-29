"""Require the two exact draft cases and the installed fixture prerequisite."""
import json
import re
import sys
from pathlib import Path

log, receipt = map(Path, sys.argv[1:])
labels = {
    "installed_fixture_prerequisites": "installed macOS fixture prerequisites",
    "alias_classification": "alias listing classification accepts only exact metadata",
    "private_denial_and_controls": "both sandboxed profiles block Private file reads and listings, including aliases",
}
cases = {case: "unavailable" for case in labels}
for line in log.read_text(errors="replace").splitlines():
    match = re.fullmatch(r"\((pass|fail|skip)\) (.*?)(?: \[[^\]]+\])?", line)
    if match:
        status, name = match.groups()
        for case, label in labels.items():
            if name == label or name.endswith(" > " + label):
                cases[case] = status

receipt.write_text(json.dumps(cases, indent=2) + "\n")
sys.exit(any(status != "pass" for status in cases.values()))
