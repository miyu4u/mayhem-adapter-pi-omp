"""Installed Pi and OMP sessions discover configured machine labels in one workspace."""

from contextlib import ExitStack
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "mayhem-core/tests/e2e"))
from six_lab import Lab
from six_pi_omp import NativeHost


class SessionMachineTests(unittest.TestCase):
    def test_same_workspace_and_cwd_distinguish_registered_machines(self):
        lab = Lab(98)
        with lab.resources, ExitStack() as cleanup:
            lab._broker(temp_parent="/Users/Shared")
            hosts = []
            for kind, alias, machine in (("pi", "P1", "desk"), ("omp", "O1", "studio")):
                options = {"MAYHEM_MCP_URL": lab.url + "/mcp", "MAYHEM_WORKSPACE": lab.workspace,
                           "MAYHEM_PROFILE": lab.profile, "MAYHEM_BEARER_TOKEN_FILE": lab.token_files[alias],
                           "MAYHEM_INTRODUCTION": alias, "MAYHEM_MACHINE_NAME": machine,
                           f"MAYHEM_{kind.upper()}_AUTO_POLL": "0"}
                host = NativeHost(kind, alias, lab.cwds["A"], lab.homes[alias], options)
                cleanup.callback(host.close)
                hosts.append(host.start())
            for host, expected in zip(hosts, [("O1", "studio"), ("P1", "desk")]):
                [peer] = host.call("list", {})["items"]
                self.assertEqual((peer["introduction"], peer["machine_name"]), expected)
                self.assertEqual(peer["cwd"], str(lab.cwds["A"]))
                [by_cwd] = host.call("list-cwd", {})["items"]
                self.assertEqual(by_cwd["session_id"], peer["session_id"])
                [by_machine] = host.call("list-machine", {"machine_name": expected[1]})["items"]
                self.assertEqual(by_machine["session_id"], peer["session_id"])
                [combined] = host.call("list", {"cwd": str(lab.cwds["A"]), "machine_name": expected[1]})["items"]
                self.assertEqual(combined["session_id"], peer["session_id"])


if __name__ == "__main__":
    unittest.main()
