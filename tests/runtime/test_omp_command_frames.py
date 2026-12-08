"""Check how the installed-host test driver correlates command frames."""

from io import BytesIO
import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from test_omp_commands import OmpCommands


class CommandCompletion(unittest.TestCase):
    def test_only_current_acceptance_and_terminal_can_finish_command(self):
        accepted = {"type": "response", "command": "prompt", "success": True, "id": "current"}
        end = {"type": "prompt_result", "status": "completed", "agentInvoked": False, "id": "current"}
        dialog = [("select", "Mayhem: choose a recipient", None)]
        notice = {"type": "extension_ui_request", "method": "notify", "notifyType": "error"}
        cases = [
            ([accepted | {"id": "prior"}, end], [], "result_before_acceptance"),
            ([accepted, notice | {"message": "Mayhem: command failed (mcp_unavailable)."}, end],
             dialog, "dialog_missing"),
            ([accepted, end | {"id": "prior"}, end | {"status": "private-fixture-value"}], [], "terminal_status"),
            ([accepted, end | {"id": "background"}, end | {"agentInvoked": True}], [], "agent_invocation_mismatch"),
        ]
        for frames, dialogs, reason in cases:
            with self.subTest(reason=reason), patch("test_omp_commands.uuid4", return_value="current"):
                stream = BytesIO(b"".join(json.dumps(frame).encode() + b"\n" for frame in frames))
                rpc = OmpCommands(SimpleNamespace(stdin=BytesIO()), stream)
                with self.assertRaisesRegex(AssertionError, f"omp_send_{reason}:") as failed:
                    rpc.command("send", dialogs)
                self.assertNotIn("private-fixture-value", str(failed.exception))
                if reason == "dialog_missing":
                    self.assertIn("ui_command_error=mcp_unavailable", str(failed.exception))


if __name__ == "__main__":
    unittest.main()
