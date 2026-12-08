"""Exercise real loopback proxy idle timeouts with the installed Bun and an isolated Core."""

import os
from pathlib import Path
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[2] / "mayhem-core/tests/e2e"))
from six_lab import Lab


if __name__ == "__main__":
    lab = Lab(110)
    with lab.resources:
        lab._broker(poll_admission=True)
        subprocess.run([shutil.which("bun"), HERE / "inbox_wait_proxy.ts", lab.url, lab.token_files["P1"],
                        lab.workspace, lab.profile], cwd=lab.root, check=True, timeout=20,
                       env={"HOME": str(lab.root), "TMPDIR": str(lab.root), "PATH": os.defpath})
