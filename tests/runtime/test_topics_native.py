"""Pi/OMP default topic tool and receipt witnesses against an isolated migrated Core."""

from contextlib import ExitStack
from importlib import import_module
import json
import sys
import unittest

from omp_native import PACKAGE

sys.path.insert(0, str(PACKAGE.parent / "mayhem-core/tests/e2e"))
Lab = import_module("six_lab").Lab
NativeHost = import_module("six_pi_omp").NativeHost


class NativeTopicTests(unittest.TestCase):
    def test_first_publish_preserves_json_without_a_subscription(self):
        # These fixture roles may publish to lab/updates but cannot subscribe.
        for kind, alias, case in (("pi", "P2", 114), ("omp", "O2", 111)):
            lab = Lab(case)
            with self.subTest(host=kind), lab.resources:
                lab._broker()
                scope = lab._scope(alias)
                env = {"MAYHEM_MCP_URL": lab.url + "/mcp", "MAYHEM_WORKSPACE": scope["workspace"],
                       "MAYHEM_PROFILE": scope["profile"], "MAYHEM_BEARER_TOKEN_FILE": lab.token_files[alias]}
                host = NativeHost(kind, alias, lab.cwds[alias], lab.homes[alias] / "publisher", env)
                lab.resources.callback(host.close)
                host.start()
                payload = {"checks": [0, False, None, {"note": "ready"}]}
                result = host.call("topics.publish", {"topic": "lab/updates", "payload_type": "json", "payload": payload})
                self.assertEqual((result["fanout_count"], result["deliveries"]), (0, []))
                [row] = lab.db.execute("SELECT message_key, payload FROM messages").fetchall()
                self.assertEqual(row["message_key"], result["message_id"])
                self.assertEqual(json.loads(row["payload"]), payload)
                self.assertEqual(lab.db.execute("SELECT count(*) FROM subscriptions").fetchone()[0], 0)
                self.assertEqual(lab.db.execute("SELECT count(*) FROM deliveries").fetchone()[0], 0)

    def test_explicit_topic_read_and_delivered_ack_use_the_selected_owner(self):
        lab = Lab(110)
        with lab.resources, ExitStack() as hosts:
            lab._broker()
            publisher = lab.direct("D3")
            other = lab.direct("D1")
            for kind, alias in (("pi", "P1"), ("omp", "O2")):
                with self.subTest(host=kind):
                    env = {"MAYHEM_MCP_URL": lab.url + "/mcp", "MAYHEM_WORKSPACE": lab.workspace,
                           "MAYHEM_PROFILE": lab.profile, "MAYHEM_BEARER_TOKEN_FILE": lab.token_files[alias],
                           "MAYHEM_INTRODUCTION": alias}

                    host = NativeHost(kind, alias, lab.cwds[alias], lab.homes[alias] / "default", env)
                    hosts.callback(host.close)
                    host.start()
                    self.assertIn("mayhem_topics", [t["function"]["name"] for t in
                                  host.wire.requests(kind)[0]["tools"]])
                    sub = host.call("topics.subscribe", {"topic": "lab/updates"})["subscription_id"]
                    foreign = other.call("topics.subscribe", {"topic": "lab/updates"})["subscription_id"]
                    try:
                        owner = lab.db.execute(
                            "SELECT s.principal FROM subscriptions sub "
                            "JOIN sessions s ON sub.ref_session_id=s.id WHERE sub.subscription_key=?",
                            (sub,)).fetchone()
                        self.assertEqual(owner["principal"], "six-" + alias)
                        pub = publisher.call("topics.publish", {"topic": "lab/updates", "payload_type": "text",
                                                               "payload": "topic receipt fixture"})
                        self.assertEqual(pub["fanout_count"], 2)
                        [foreign_item] = other.call("topics.read", {"subscription_id": foreign})["items"]
                        denied = host.call("topics.ack", {"subscription_id": foreign,
                                           "delivery_id": foreign_item["delivery_id"], "stage": "delivered"})
                        self.assertEqual(denied, {"code": "not_found"})
                        self.assertEqual(other.call("topics.read", {"subscription_id": foreign})["items"], [foreign_item])
                        [unread] = lab.db.execute(
                            "SELECT delivery_key FROM deliveries d "
                            "JOIN messages m ON m.id=d.ref_message_id "
                            "JOIN sessions s ON s.id=d.ref_recipient_session_id "
                            "WHERE s.principal=? AND m.message_key=?", ("six-" + alias, pub["message_id"])
                        ).fetchall()
                        self.assertEqual(host.call("topics.ack", {
                            "subscription_id": sub, "delivery_id": unread["delivery_key"], "stage": "delivered",
                        }), {"code": "not_found"})
                        page = host.call("topics.read", {"subscription_id": sub})
                        [item] = page["items"]
                        self.assertEqual(item["delivery_id"], unread["delivery_key"])
                        self.assertEqual(item["message_id"], pub["message_id"])
                        ack = {"subscription_id": sub, "delivery_id": item["delivery_id"], "stage": "delivered"}
                        def receipt():
                            return lab.db.execute(
                                "SELECT s.principal, d.stage, d.receipt_history FROM deliveries d "
                                "JOIN sessions s ON d.ref_recipient_session_id=s.id WHERE d.delivery_key=?",
                                (ack["delivery_id"],)).fetchone()
                        # A caller cannot attach arbitrary receipt metadata, or request a
                        # stronger stage through a tool that can attest only to delivery.
                        for invalid in ({**ack, "evidence": {"fixture": True}}, {**ack, "topic": None},
                                        {**ack, "stage": "processed"}):
                            key = host.wire.arm(kind, "topics.ack", invalid, tool="mayhem_topics")
                            host._prompt("Check the topic input contract.")
                            messages = [e.get("message", {}) for e in host.entries()]
                            [result] = [m for m in messages if m.get("role") == "toolResult" and m.get("toolCallId") == key]
                            self.assertIs(result["isError"], True, f"accepted stage={invalid['stage']}, fields={tuple(invalid)}")
                            self.assertEqual(receipt()["stage"], "QUEUED")
                        confirmed = host.call("topics.ack", ack)
                        self.assertEqual(confirmed["cursor_sequence"], item["sequence"])
                        self.assertEqual(host.call("topics.ack", ack), confirmed)
                        owner, stage, history = receipt()
                        self.assertEqual((owner, stage), ("six-" + alias, "DELIVERED"))
                        [report] = json.loads(history)
                        self.assertIsNone(report["evidence"])
                        # Correlate the native tool results by their operation's call ID.
                        # Publish receipts and direct-inbox entries are different records.
                        messages = [e.get("message", {}) for e in host.entries()]
                        for action, result_value in (("topics.read", page), ("topics.ack", {"delivery_id": item["delivery_id"]})):
                            ids = {c["id"] for m in messages if m.get("role") == "assistant" for c in m["content"]
                                   if c.get("type") == "toolCall" and c["name"] == "mayhem_topics"
                                   and c["arguments"]["action"] == action and c["arguments"]["args"]["subscription_id"] == sub}
                            results = [m for m in messages if m.get("role") == "toolResult" and m["toolCallId"] in ids
                                       and not m.get("isError")]
                            self.assertTrue(any(all(m["details"].get(k) == v for k, v in result_value.items()) for m in results))
                        for payload in ("first gap item", "second gap item"):
                            publisher.call("topics.publish", {"topic": "lab/updates", "payload_type": "text",
                                                               "payload": payload})
                        first, second = host.call("topics.read", {"subscription_id": sub})["items"]
                        self.assertLess(first["sequence"], second["sequence"])
                        later_ack = host.call("topics.ack", {**ack, "delivery_id": second["delivery_id"]})
                        self.assertEqual(later_ack["cursor_sequence"], item["sequence"])
                        earlier_ack = host.call("topics.ack", {**ack, "delivery_id": first["delivery_id"]})
                        self.assertEqual(earlier_ack["cursor_sequence"], second["sequence"])
                        unchanged = other.call("topics.read", {"subscription_id": foreign})
                        closed = host.call("topics.unsubscribe", {"subscription_id": sub})
                        self.assertEqual((closed["subscription_id"], closed["active"]), (sub, False))
                        self.assertEqual(other.call("topics.read", {"subscription_id": foreign}), unchanged)
                    finally:
                        other.call("topics.unsubscribe", {"subscription_id": foreign})


if __name__ == "__main__":
    unittest.main()
