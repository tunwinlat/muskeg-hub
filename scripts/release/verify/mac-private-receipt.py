"""Validate the native synthetic refusal and installed signed-out account receipts."""

import json
import re
import sys
from pathlib import Path


refusal = "native macOS transport refuses work before child dispatch"
try:
    refusal_log = Path(sys.argv[1]).read_text()
    account_log = Path(sys.argv[2]).read_text()
    if not re.search(rf"^\(pass\) {re.escape(refusal)}(?: \[.*\])?$", refusal_log, re.M):
        raise ValueError("missing named refusal pass")
    if not re.search(r"^\s*1 pass\s*$", refusal_log, re.M):
        raise ValueError("wrong test count")
    if not re.search(r"^\s*0 fail\s*$", refusal_log, re.M):
        raise ValueError("missing zero failure count")
    account_pass = "[PASS] installed Native Codex account read - "
    if sum(line.startswith(account_pass) for line in account_log.splitlines()) != 1:
        raise ValueError("missing installed account pass")
except (OSError, ValueError):
    sys.exit("Missing required native refusal or installed signed-out account pass receipt.")

result = {
    "darwin_synthetic_rpc_refusal": "pass",
    "installed_renderer_signed_out_account": "pass",
}
Path(sys.argv[3]).write_text(json.dumps(result, sort_keys=True, indent=2) + "\n")
