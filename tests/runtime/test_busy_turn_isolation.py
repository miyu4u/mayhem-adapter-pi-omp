"""Check a busy recipient and a live sibling against one isolated Core."""

import time
import unittest
from contextlib import ExitStack
from threading import Event

from test_pi_core import configure_core, dialogue, native_rows, send
from test_session_lifecycle import NATIVE, credential, fixture, read_db, session_state, until
from omp_native import OmpRpc
from pi_native import prepare_pi


class BusyTurnIsolationTests(unittest.TestCase):
    def test_live_sibling_stays_idle_while_recipient_runs_one_followup(self):
        for kind, driver, serve in NATIVE:
            with self.subTest(kind=kind), fixture() as f:
                prepare_pi(f)
                configure_core(f)
                with read_db(f) as db, serve(f) as provider, ExitStack() as hosts:
                    wire = vars(provider)
                    wire["watched_text"] = "Pi real Core acceptance message"
                    wire["watched_inputs"] = []
                    target = hosts.enter_context(driver(f, provider, start_turn=True, mcp_port=f.args.port))
                    sibling = hosts.enter_context(driver(f, provider, start_turn=True, mcp_port=f.args.port))
                    native, path = session_state(target)
                    sibling_native, sibling_path = session_state(sibling)
                    key, _ = credential(f, kind, native)
                    sibling_key, _ = credential(f, kind, sibling_native)
                    self.assertNotEqual(key, sibling_key)
                    self.assertEqual(dialogue(sibling_path), [])
                    target.prompt("smoke-seed: establish this branch.")
                    if isinstance(target, OmpRpc):
                        target.settle()
                    arrived, release = Event(), Event()
                    wire["held_turn"] = arrived, release
                    try:
                        target.rpc("prompt", message="smoke-seed: wait for the Mayhem delivery.")
                        self.assertTrue(arrived.wait(6), "active provider request missing")
                        delivery = send(f, key)["delivery_id"]
                        until(f, lambda: delivery in path.read_text(), "busy_delivery_intent_missing")
                        self.assertEqual(wire["watched_inputs"], [(0, False), (0, False)])
                        self.assertEqual(dialogue(sibling_path), [])
                    finally:
                        release.set()
                    until(f, lambda: len(wire["watched_inputs"]) >= 3, "followup_request_missing")
                    if isinstance(target, OmpRpc):
                        target.settle()
                    until(f, lambda: db.execute("SELECT stage FROM deliveries WHERE delivery_key=?", (delivery,))
                          .fetchone() == ("CONTEXT_ENQUEUED",), "busy_delivery_receipt_missing")
                    time.sleep(.35)
                    self.assertEqual(wire["watched_inputs"], [(0, False), (0, False), (1, True)])
                    self.assertEqual(sum(row.get("customType") == "mayhem.inbox"
                                         and row.get("details", {}).get("deliveryId") == delivery
                                         for row in native_rows(path)), 1)
                    self.assertEqual(dialogue(sibling_path), [])
                    self.assertFalse(sibling_path.exists())


if __name__ == "__main__":
    unittest.main()
