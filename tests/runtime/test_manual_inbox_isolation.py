"""Check explicit native inbox against one Core and concurrent sessions."""

import json
import unittest
from contextlib import ExitStack
from pathlib import Path

from omp_native import PACKAGE, until
from pi_command_core import Peer, configure_core
from pi_native import prepare_pi
from test_session_lifecycle import NATIVE, credential, fixture, session_state


class ManualInboxIsolationTests(unittest.TestCase):
    def test_send_and_ask_are_visible_only_in_the_target_inbox(self):
        for kind, driver, serve in NATIVE:
            with self.subTest(kind=kind), fixture() as f:
                prepare_pi(f)
                configure_core(f, include_omp=True)
                home = f.pi_home if kind == "pi" else f.profiles[kind]
                extension = home / "manual_inbox_fixture.ts"
                source = Path(__file__).with_name(extension.name)
                extension.write_text(source.read_text().replace('"../../src/main"', json.dumps(str(PACKAGE / "src/main.ts"))))
                marker = home / "fixture-inbox-result.json"
                with serve(f) as provider, ExitStack() as hosts:
                    def open_host():
                        return driver(f, provider, auto_poll=False, start_turn=False,
                                      mcp_port=f.args.port, extension=extension)
                    target = hosts.enter_context(open_host())
                    other = hosts.enter_context(open_host())
                    target_native, target_path = session_state(target)
                    other_native, other_path = session_state(other)
                    target_id, _ = credential(f, kind, target_native)
                    other_id, _ = credential(f, kind, other_native)
                    self.assertNotEqual(target_id, other_id)
                    peer = Peer(f)
                    peer.register()
                    sent = peer.send(target_id, "isolated one-way message")
                    asked = peer.ask(target_id, "isolated question")

                    def read(host):
                        marker.unlink(missing_ok=True)
                        host.rpc("prompt", message="/fixture-inbox first")
                        def result():
                            return json.loads(marker.read_text()) if marker.exists() and marker.stat().st_size else None
                        return until(f, result, "manual_inbox_result_missing")["items"]

                    self.assertEqual(read(other), [])
                    items = read(target)
                    self.assertEqual(len(items), 2)
                    send_item = next(item for item in items if item["delivery_id"] == sent["delivery_id"])
                    ask_item = next(item for item in items if item["delivery_id"] != sent["delivery_id"])
                    self.assertEqual(send_item["payload"], "isolated one-way message")
                    self.assertEqual(ask_item["payload"]["request_id"], asked["request_id"])
                    self.assertEqual(ask_item["payload"]["payload"], "isolated question")
                    self.assertEqual(read(other), [])
                    self.assertEqual(vars(provider)["requests"], [])
                    self.assertEqual(vars(provider)["auxiliary"], 0)
                    self.assertFalse(target_path.exists())
                    self.assertFalse(other_path.exists())


if __name__ == "__main__":
    unittest.main()
