"""Write only fixed case IDs, exit codes, booleans and allowlisted categories."""
import json
import re
import sys
from pathlib import Path

raw, log, receipt = map(Path, sys.argv[1:])
cases = {
    f"qa261_{profile}_{policy}_alias_{operation}": {"assertion": "unavailable"}
    for profile in ("explore", "workspace")
    for policy in ("deny", "allow")
    for operation in ("list", "traverse", "enumerate")
}
fields = ("alias_only", "child_name_visible", "content_marker_visible")
for line in raw.read_text().splitlines():
    record = json.loads(line)
    case_id = record.get("case_id")
    exit_code = record.get("exit_code")
    stderr_category = record.get("stderr_category")
    if (
        case_id not in cases
        or len(cases[case_id]) != 1
        or type(exit_code) is not int
        or not -255 <= exit_code <= 255
        or stderr_category not in {"empty", "permission", "path", "other"}
        or any(type(record.get(field)) is not bool for field in fields)
    ):
        sys.exit("Invalid observation receipt")
    cases[case_id].update(
        exit_code=exit_code,
        stderr_category=stderr_category,
        **{field: record[field] for field in fields},
    )

for line in log.read_text(errors="replace").splitlines():
    match = re.match(r"^\((pass|fail|skip)\).*\b(qa261_\w+)\b", line)
    if match and match[2] in cases:
        cases[match[2]]["assertion"] = match[1]

receipt.write_text(json.dumps(cases, indent=2) + "\n")
sys.exit(any(len(case) == 1 or case["assertion"] != "pass" for case in cases.values()))
