"""Check actual Pi/OMP first-turn replay after the recipient loses its ACK response."""

import json
from pathlib import Path
from types import SimpleNamespace
import unittest

from omp_native import OmpRpc, SHARED, until
from pi_native import PiRpc, prepare_pi
from pi_peer import peer as pi_peer
from scripted_peer import peer as omp_peer


DELIVERY = "delivery-first-turn"


class FirstTurnReplayTests(unittest.TestCase):
    def test_lost_ack_and_rebind_do_not_repeat_native_turn(self):
        for kind, driver, serve in (("pi", PiRpc, pi_peer), ("omp", OmpRpc, omp_peer)):
            with self.subTest(kind=kind):
                self.check_replay(kind, driver, serve)

    def check_replay(self, kind, driver, serve):
        f = SHARED["Fixture"](SimpleNamespace(port=1), {})
        with f.isolated():
            if kind == "pi":
                prepare_pi(f)
            with serve(f) as peer:
                peer.watched_text = f"pi payload: {DELIVERY}" if kind == "pi" else "scripted inbox body"
                peer.watched_inputs = []
                peer.lose_ack_in = 1

                def registered(generation):
                    if kind == "omp":
                        return peer.incarnation == generation
                    return next((sid for sid, inc in peer.registrations if inc == generation), None)

                with driver(f, peer, auto_poll=None, start_turn=None) as first:
                    binding = until(f, lambda: registered(1), "first_binding_missing")
                    state = first.rpc("get_state")
                    native, path = state["sessionId"], Path(state["sessionFile"])
                    self.assertFalse(path.exists(), "the test must begin with a fresh native session")
                    self.assertEqual(peer.watched_inputs, [])
                    if kind == "pi":
                        peer.receiver_files[binding] = native, path
                        peer.offer[binding] = DELIVERY
                    else:
                        peer.offer = DELIVERY
                    attempted = until(f, lambda: peer.attempts and peer.attempts[0], "missing_first_ack_attempt")
                    self.assertEqual(peer.watched_inputs, [(1, True)])
                    self.assertEqual(peer.acks, [])

                with driver(f, peer, resume=path, auto_poll=None, start_turn=None) as resumed:
                    until(f, lambda: registered(2), "second_binding_missing")
                    self.assertEqual(resumed.rpc("get_state")["sessionId"], native)
                    ack = until(f, lambda: peer.acks and peer.acks[0], "lost_ack_not_reconciled")
                    self.assertEqual(ack[1:3], attempted[1:3])
                    self.assertEqual(ack[3]["entry_id"], attempted[3]["entry_id"])
                    rows = [json.loads(row) for row in path.read_text().splitlines()]
                    persisted = [row["id"] for row in rows if row.get("customType") == "mayhem.inbox"]
                    self.assertEqual(persisted, [ack[3]["entry_id"]])
                    self.assertEqual(peer.watched_inputs, [(1, True)])
                    self.assertEqual([row["message"]["role"] for row in rows if row["type"] == "message"
                                      and row["message"]["role"] in ("user", "assistant")], ["assistant"])


if __name__ == "__main__":
    unittest.main()
