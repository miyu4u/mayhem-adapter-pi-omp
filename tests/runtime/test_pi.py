"""`python3 -B tests/runtime/test_pi.py`: installed macOS Pi 1.7.0, scripted loopback peers."""

import json
import os
from types import SimpleNamespace
import unittest

from pi_native import DELIVERY_TYPE, SHARED, PiRpc, native_branch, prepare_pi, require, until, version
from pi_peer import peer
from scripted_peer import ACTIONS, CALL_ID, EXPLICIT


AUTO = "pi-idle-reconnect"
BUFFERED = "pi-before-first-durable-leaf"
STALE = "pi-replaced-inflight-read"
SECOND = "pi-replacement-owner"


def deliveries(branch, delivery):
    return [row for row in branch if row["type"] == "custom_message" and row["customType"] == DELIVERY_TYPE
            and row.get("details", {}).get("deliveryId") == delivery]


def verified_ack(f, rpc, s, binding, delivery):
    native, path = rpc.session()
    ack = until(f, lambda: next((a for a in reversed(s.acks) if a[:2] == (binding, delivery)), None),
                "pi_scripted_ack_missing")
    _, _, stage, proof, transport = ack
    require(stage == "context_enqueued" and proof["source"] == "pi_session_branch" and
            proof["host_session_id"] == native and proof["session_id"] == binding[0] and
            proof["delivery_id"] == delivery, "pi_ack_owner_or_stage_mismatch")
    # The ACK's exact leaf and the current RPC leaf must both contain the one real entry.
    for leaf in (proof["branch_id"], rpc.tip()):
        branch = native_branch(f, path, native, leaf)
        rows = deliveries(branch, delivery)
        require(len(rows) == 1 and rows[0]["id"] == proof["entry_id"], "pi_missing_or_duplicate_delivery")
        row = rows[0]
        details = row["details"]
        require(details["sessionId"] == binding[0] and details["nativeSessionId"] == native
                and f"pi payload: {delivery}" in row["content"] and not row.get("excludeFromContext"),
                "pi_delivery_not_addressed_context")
        by_id = {entry["id"]: i for i, entry in enumerate(branch)}
        intent = branch[by_id[details["intentId"]]]
        require(intent["type"] == "custom" and intent["customType"] == "mayhem.inbox.intent" and
                intent["data"]["deliveryId"] == delivery and intent["data"]["sessionId"] == binding[0]
                and intent["data"]["nativeSessionId"] == native and
                by_id[intent["data"]["targetLeafId"]] < by_id[intent["id"]] <= by_id[details["dispatchLeaf"]]
                < by_id[row["id"]], "pi_delivery_not_descended_from_dispatch")
    return proof, transport


def poll_cycles(f, s, binding, delivery):
    start = len(s.polls)
    until(f, lambda: sum(1 for b, d, explicit, _ in s.polls[start:]
                         if b == binding and d == delivery and not explicit) >= 3, "pi_automatic_reads_missing")


class InstalledPiTests(unittest.TestCase):
    def test_native_pi_proof_across_reconnect_resume_and_switch(self):
        f = SHARED["Fixture"](SimpleNamespace(port=1), {})
        previous = os.umask(0o077)
        try:
            with f.isolated():
                prepare_pi(f)
                with peer(f) as s:
                    version(f, s)
                    self.exercise(f, s)
            require(not f.root.exists(), "pi_fixture_not_removed")
        finally:
            os.umask(previous)

    def exercise(self, f, s):
        with PiRpc(f, s) as first:
            native, path = first.session()
            until(f, lambda: len(s.registrations) == 1, "pi_not_registered")
            initial = s.registrations[0]
            recipient = initial[0]
            s.receiver_files[recipient] = (native, path)
            self.assertEqual(initial[1], 1)
            # Pi's fresh RPC state already has entries, but no durable session file
            # until its first assistant response. In-memory state must not authorize an ACK.
            s.offer[recipient] = BUFFERED
            poll_cycles(f, s, initial, BUFFERED)
            self.assertFalse(path.exists())
            self.assertFalse(any(a[1] == BUFFERED for a in s.attempts))
            del s.offer[recipient]
            first.prompt("smoke-seed: establish the Pi session.")
            # Receive-only messages are buffered until the first user turn persists the session.
            [buffered] = deliveries(native_branch(f, path, native, first.tip()), BUFFERED)
            self.assertEqual(buffered["details"]["nativeSessionId"], native)
            self.assertEqual(buffered["details"]["sessionId"], recipient)
            self.assertEqual(buffered["details"]["presentation"]["turn"], "receive")
            self.assertIn(f"pi payload: {BUFFERED}", buffered["content"])
            self.assertEqual(len(s.requests), 1)
            names, actions, *_ = s.requests[0]
            self.assertIn("mayhem", names)
            self.assertIn("mayhem_ops", names)
            self.assertEqual(actions, ACTIONS)

            # Expire a negotiated transport during read, then another during ACK.
            # A new initialized session must retry the original persisted entry.
            s.expire.update({("inbox", AUTO), ("messages.ack", AUTO)})
            s.offer[recipient] = AUTO
            automatic, recovered = verified_ack(f, first, s, initial, AUTO)
            failures = [(action, transport) for b, action, d, transport in s.expirations
                        if (b, d) == (initial, AUTO)]
            self.assertEqual([a for a, _ in failures], ["inbox", "messages.ack"])
            self.assertEqual(len({transport for _, transport in failures} | {recovered}), 3)
            rejected = next(a for a in s.attempts if a[4] == failures[1][1] and a[1] == AUTO)
            self.assertEqual(rejected[3]["entry_id"], automatic["entry_id"])
            del s.offer[recipient]
            self.assertEqual(len(s.requests), 1, "idle polling started an unsolicited provider turn")

            # This item is *only* offered on the model-issued explicit cursor until
            # its own custom_message is durable. A later timer cannot fake busy delivery.
            s.emit_tool = True
            first.prompt("smoke-seed: read the Pi inbox with the scripted tool.")
            branch = native_branch(f, path, native, first.tip())
            messages = [e["message"] for e in branch if e["type"] == "message"]
            self.assertTrue(any(m.get("role") == "assistant" and
                                any(block.get("type") == "toolCall" and block.get("name") == "mayhem"
                                    and block.get("id") == CALL_ID for block in m["content"])
                                for m in messages))
            self.assertTrue(any(m.get("role") == "toolResult" and m.get("toolCallId") == CALL_ID
                                and not m.get("isError") and EXPLICIT in json.dumps(m["content"]) for m in messages))
            self.assertTrue(any(b == initial and d == EXPLICIT and explicit for b, d, explicit, _ in s.polls))
            self.assertTrue(any(r[2] for r in s.requests))
            self.assertEqual(len(deliveries(branch, EXPLICIT)), 1, "tool result is not a Pi custom message")
            s.offer[recipient] = EXPLICIT
            explicit, _ = verified_ack(f, first, s, initial, EXPLICIT)
            del s.offer[recipient]

        resumed = (recipient, 2)
        s.offer[recipient] = AUTO
        requests = len(s.requests)
        with PiRpc(f, s, resume=path) as second:
            self.assertEqual(second.session(), (native, path))
            again, _ = verified_ack(f, second, s, resumed, AUTO)
            self.assertEqual(again["entry_id"], automatic["entry_id"])
            poll_cycles(f, s, resumed, AUTO)
            branch = native_branch(f, path, native, second.tip())
            self.assertEqual([r["id"] for r in deliveries(branch, AUTO)], [automatic["entry_id"]])
            self.assertEqual(len(s.requests), requests)
            del s.offer[recipient]

            self.assertFalse(second.rpc("new_session")["cancelled"])
            other_native, other_path = second.session()
            self.assertNotEqual(other_native, native)
            until(f, lambda: len(s.registrations) == 3, "pi_replacement_not_registered")
            other = s.registrations[-1]
            self.assertNotEqual(other[0], recipient)
            self.assertEqual(other[1], 1)
            s.receiver_files[other[0]] = (other_native, other_path)
            second.prompt("smoke-seed: establish the replacement Pi session.")
            s.offer[other[0]] = SECOND
            replacement, _ = verified_ack(f, second, s, other, SECOND)

            # Block one old-owner auto read, switch via Pi RPC while it is outstanding,
            # then deliver the answer. No receipt or context may leak to either session.
            s.held_delivery = STALE
            s.offer[other[0]] = STALE
            until(f, s.read_held.is_set, "pi_replacement_read_not_held")
            other_tip = second.tip()
            try:
                self.assertFalse(second.rpc("switch_session", sessionPath=str(path))["cancelled"])
            finally:
                s.release_read.set()
            self.assertEqual(second.session(), (native, path))
            switched = (recipient, 3)
            s.offer[recipient] = EXPLICIT
            after_switch, _ = verified_ack(f, second, s, switched, EXPLICIT)
            self.assertEqual(explicit["entry_id"], after_switch["entry_id"])
            poll_cycles(f, s, switched, EXPLICIT)
            self.assertEqual(s.registrations, [initial, resumed, other, switched])
            self.assertFalse(any(a[1] in (BUFFERED, STALE) for a in s.attempts))
            left = native_branch(f, other_path, other_native, other_tip)
            right = native_branch(f, path, native, second.tip())
            self.assertFalse(deliveries(right, STALE) or deliveries(right, SECOND) or deliveries(left, EXPLICIT))
            self.assertEqual([r["id"] for r in deliveries(left, SECOND)], [replacement["entry_id"]])
            # Check the entire replaced owner's native file, not just its pre-switch tip.
            protected = [value.encode() for value in s.private_values]
            for journal in (path, other_path):
                buffered_ids = []
                with journal.open("rb") as stream:
                    for raw in stream:
                        self.assertFalse(any(value in raw for value in protected))
                        row = json.loads(raw)
                        self.assertFalse(deliveries([row], STALE))
                        if deliveries([row], BUFFERED):
                            buffered_ids.append(row["id"])
                self.assertEqual(buffered_ids, [buffered["id"]] if journal == path else [])
            print(json.dumps({"host": "pi", "receipt_peer": "scripted_loopback_mcp",
                              "evidence": [automatic, explicit, again, replacement, after_switch],
                              "registrations": s.registrations, "recovered_transports": len(failures)}, sort_keys=True))


if __name__ == "__main__":
    unittest.main()
