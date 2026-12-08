"""Exercise installed host inbox and turn policy with a loopback provider and MCP peer."""

import json
import time
import unittest
from contextlib import contextmanager
from pathlib import Path
from threading import Event
from types import SimpleNamespace

from omp_native import SHARED, OmpRpc, until
from pi_native import PiRpc, prepare_pi
from pi_peer import peer as pi_peer
from scripted_peer import PUBLIC_SESSION
from scripted_peer import peer as omp_peer

HOSTS = (("pi", PiRpc, pi_peer), ("omp", OmpRpc, omp_peer))
DELIVERY = "delivery-turn-policy"


@contextmanager
def native(kind, driver, serve, **options):
    fixture = SHARED["Fixture"](SimpleNamespace(port=1), {})
    with fixture.isolated():
        if kind == "pi":
            prepare_pi(fixture)
        if source := options.get("extension"):
            extension = (fixture.pi_home if kind == "pi" else fixture.root) / source.name
            adapter = source.resolve().parents[2] / "src/main.ts"
            extension.write_text(source.read_text().replace('"../../src/main"', json.dumps(str(adapter))))
            options["extension"] = extension
        with serve(fixture) as peer, driver(fixture, peer, **options) as host:
            binding = until(fixture, lambda: (peer.registrations[0][0] if peer.registrations else None)
                            if kind == "pi" else PUBLIC_SESSION if peer.incarnation else None, "missing_binding")
            state = host.rpc("get_state")
            path = Path(state["sessionFile"])
            if kind == "pi":
                peer.receiver_files[binding] = state["sessionId"], path
            peer.watched_text = f"pi payload: {DELIVERY}" if kind == "pi" else "scripted inbox body"
            peer.watched_inputs = []
            yield fixture, peer, host, binding, path


def offer(kind, peer, binding):
    if kind == "pi":
        peer.offer[binding] = DELIVERY
    else:
        peer.offer = DELIVERY


def pi_arrival_messages(trace, offset, marker):
    with trace.open("rb") as stream:
        stream.seek(offset)
        lines = stream.read().split(b"\n")[:-1]
    matches = []
    for line in lines:
        frame = json.loads(line)
        message = frame.get("message")
        if (frame.get("type") == "message_end" and isinstance(message, dict)
                and message.get("customType") == "mayhem.inbox" and message.get("display")
                and marker in message["content"]):
            matches.append(message)
    return matches


class HostTurnPolicyTests(unittest.TestCase):
    def test_explicit_poll_opt_out_keeps_manual_send_and_ask_without_model(self):
        for kind, driver, serve in HOSTS:
            with self.subTest(kind=kind), native(kind, driver, serve, auto_poll=False, start_turn=None,
                    extension=Path(__file__).with_name("manual_inbox_fixture.ts")) as (fixture, peer, host, binding, path):
                peer.manual_items = [
                    {"delivery_id": "manual-send", "message_id": "original-send", "payload_type": "text",
                     "payload": "manual send", "recipient_session_id": binding},
                    {"delivery_id": "manual-ask", "message_id": "original-ask", "payload_type": "text",
                     "payload": {"kind": "rpc.request", "operation": "conversation.ask",
                                 "request_id": "req_original", "payload": "manual ask"},
                     "recipient_session_id": binding},
                ]
                offer(kind, peer, binding)
                # Let several configured intervals pass while a delivery is pending.
                time.sleep(.45)
                self.assertEqual(peer.polls, [])
                self.assertEqual(peer.requests, [])
                home = fixture.pi_home if kind == "pi" else fixture.profiles[kind]
                reply = home / "fixture-inbox-result.json"
                host.rpc("prompt", message="/fixture-inbox")
                def inbox_result(path=reply):
                    if path.exists() and path.stat().st_size:
                        return json.loads(path.read_text())
                result = until(fixture, inbox_result, "missing_manual_inbox_result")
                self.assertEqual(result["items"], peer.manual_items)
                self.assertEqual(len(peer.polls), 1)
                self.assertEqual(peer.requests, [])
                self.assertEqual(peer.acks, [])
                self.assertFalse(path.exists())

    def test_empty_session_receives_payload_in_first_user_turn(self):
        for kind, driver, serve in HOSTS:
            with self.subTest(kind=kind), native(kind, driver, serve, start_turn=False) as (fixture, peer, host, binding, path):
                self.assertFalse(path.exists())
                trace = Path(host.stream.name)
                mark = trace.stat().st_size
                offer(kind, peer, binding)
                # The first captured poll precedes dispatch. Further polls observe completed reader cycles.
                until(fixture, lambda: sum(poll[1] == DELIVERY for poll in peer.polls) >= 3, "repeated_offer_missing")
                if kind == "pi":
                    until(fixture, lambda t=trace, m=mark, payload=peer.watched_text: pi_arrival_messages(t, m, payload),
                          "arrival_display_missing")
                    [arrival] = pi_arrival_messages(trace, mark, peer.watched_text)
                    self.assertEqual(arrival["content"], f"One-way message from a Mayhem peer:\n{peer.watched_text}")
                    self.assertEqual(arrival["details"]["presentation"]["turn"], "receive")
                self.assertEqual((len(peer.requests), peer.auxiliary), (0, 0))
                host.prompt("smoke-seed: first user turn with one Mayhem message.")
                if kind == "omp":
                    host.settle()
                self.assertEqual(peer.watched_inputs, [(1, True)])
                until(fixture, lambda: peer.acks, "first_user_turn_receipt_missing")
                rows = [json.loads(row) for row in path.read_text().splitlines()]
                [message] = [row for row in rows if row.get("customType") == "mayhem.inbox"]
                self.assertEqual(message["details"]["presentation"]["turn"], "receive")

    def test_busy_receiver_runs_one_followup_after_active_turn(self):
        for kind, driver, serve in HOSTS:
            with self.subTest(kind=kind), native(kind, driver, serve, start_turn=True) as (fixture, peer, host, binding, path):
                host.prompt("smoke-seed: establish this branch.")
                if kind == "omp":
                    host.settle()
                self.assertEqual(peer.watched_inputs, [(0, False)])
                arrived, release = Event(), Event()
                peer.held_turn = arrived, release
                try:
                    host.rpc("prompt", message="smoke-seed: hold this turn until the peer delivery arrives.")
                    self.assertTrue(arrived.wait(6), "active provider request did not reach fixture")
                    offer(kind, peer, binding)
                    until(fixture, lambda: any(poll[1] == DELIVERY for poll in peer.polls), "busy_delivery_not_offered")
                    until(fixture, lambda: DELIVERY in path.read_text(), "busy_branch_intent_not_recorded")
                    self.assertEqual(peer.watched_inputs, [(0, False), (0, False)])
                finally:
                    release.set()
                until(fixture, lambda: len(peer.watched_inputs) >= 3, "missing_followup_request")
                if kind == "omp":
                    host.settle()
                time.sleep(.35)
                self.assertEqual(peer.watched_inputs, [(0, False), (0, False), (1, True)])
                rows = [json.loads(row) for row in path.read_text().splitlines()]
                [message] = [row for row in rows if row.get("customType") == "mayhem.inbox"]
                self.assertEqual(message["details"]["presentation"]["turn"], "auto")


if __name__ == "__main__":
    unittest.main()
