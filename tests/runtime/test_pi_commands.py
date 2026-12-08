"""Installed Pi 1.7 /mayhem against an owned, migrated Core (same executable inputs as test_pi_core.py)."""

from contextlib import closing
import json
import sqlite3
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from pi_command_core import configure_core, free_port, Peer
from pi_command_ui import CommandPiRpc, headless_command
from pi_command_wire import command_wire
from pi_native import native_branch, prepare_pi, require, SHARED, until, version


def command(pi, text, dialogs=()):
    remaining = list(dialogs)
    def respond(frame):
        require(remaining, "unexpected_pi_command_dialog")
        method, title, answer = remaining.pop(0)
        require((frame["method"], frame["title"]) == (method, title), "unexpected_pi_dialog_title")
        return answer(frame) if callable(answer) else answer
    response, frames = pi.command(text, respond)
    require(not remaining and response.get("success") and response.get("data", {}).get("disposition") == "handled",
            "native_command_not_handled")
    require(not any(frame.get("type") == "extension_error" for frame in frames), "native_extension_error")
    return [(frame["notifyType"], frame["message"]) for frame in frames if frame.get("method") == "notify"]


def row_counts(db):
    return db.execute("SELECT (SELECT count(*) FROM messages),(SELECT count(*) FROM deliveries)").fetchone()


class InstalledPiCommands(unittest.TestCase):
    def test_command_send_history_reconnect_and_rejections(self):
        f = SHARED["Fixture"](SimpleNamespace(port=free_port(), mode="run"), {})
        with f.isolated():
            prepare_pi(f)
            configure_core(f)
            with closing(sqlite3.connect(f.database.as_uri() + "?mode=ro", uri=True)) as db, command_wire(f) as wire:
                peer = Peer(f)
                target = peer.register()["session_id"]
                version(f, wire)
                with patch.dict(f.scope, profile=""), CommandPiRpc(f, wire) as inactive:
                    missing = command(inactive, "/mayhem send")
                    self.assertEqual(len(missing), 1)
                    self.assertEqual(missing[0][0], "error")
                    self.assertIn("no active binding", missing[0][1])
                self.assertEqual(wire.calls, [])
                self.assertEqual(row_counts(db), (0, 0))
                with CommandPiRpc(f, wire, introduction="") as pi:
                    obs = wire.observer
                    first = until(f, lambda: obs.events(host="pi", action="sessions.register"), "registration_missing")[0]
                    session = first.session_id
                    self.assertEqual(first.incarnation, 1)
                    native_id, path = pi.session()
                    pi.prompt("smoke-seed: establish a durable Pi conversation.")
                    recipient = ("select", "Mayhem: choose a recipient")
                    composer = ("input", f"Mayhem: message to {target}")
                    def select(frame):
                        labels = [o for o in frame["options"] if f". {target} · " in o]
                        self.assertEqual(len(labels), 1)
                        return labels[0]

                    self.assertEqual(command(pi, "/mayhem send", [(*recipient, None)]), [])
                    self.assertEqual(command(pi, "/mayhem send", [(*recipient, select), (*composer, None)]), [])
                    self.assertEqual(row_counts(db), (0, 0))
                    self.assertNotIn("send", [a for a, _ in wire.calls])

                    text = "Actual Pi command message."
                    sent = command(pi, "/mayhem", [("select", "Mayhem", "Send a message"),
                                                   (*recipient, select), (*composer, text)])
                    stored = obs.events(host="pi", action="send")
                    self.assertEqual(len(stored), 1)
                    ids = stored[0].fields
                    delivery = ids["delivery_id"]
                    self.assertEqual(sent, [("info", f"Mayhem: accepted for {target} · message_id={ids['message_id']} · delivery_id={delivery}")])
                    received = [item for item in peer.inbox()["items"] if item["delivery_id"] == delivery]
                    self.assertEqual(len(received), 1)
                    self.assertEqual((received[0]["message_id"], received[0]["payload"]), (ids["message_id"], text))
                    self.assertEqual(row_counts(db), (1, 1))

                    pending = peer.ask(session, "Remain pending.")["request_id"]
                    done = peer.ask(session, "Reply through Pi.")["request_id"]
                    def receipts():
                        return db.execute("SELECT m.request_key,d.receipt_history FROM messages m JOIN deliveries d "
                                          "ON d.ref_message_id=m.id WHERE d.stage='CONTEXT_ENQUEUED'").fetchall()
                    until(f, lambda: len(receipts()) == 2, "native_pi_ask_receipts_missing")
                    native_rows = native_branch(f, path, native_id, pi.tip())
                    for _, history in receipts():
                        [ack] = json.loads(history)
                        proof = ack["evidence"]
                        self.assertEqual((proof["source"], proof["session_id"], proof["host_session_id"]),
                                         ("pi_session_branch", session, native_id))
                        self.assertEqual([e["id"] for e in native_rows if e.get("type") == "custom_message"
                                          and e.get("details", {}).get("deliveryId") == proof["delivery_id"]], [proof["entry_id"]])
                    wire.reply_to = done
                    pi.prompt("smoke-seed: answer the second request using mayhem.")
                    canonical = [(pending, peer.status(pending)["status"]), (done, peer.status(done)["status"])]
                    self.assertEqual(canonical, [(pending, "accepted"), (done, "succeeded")])
                    labels = [f"Pending: {pending} · accepted", f"Completed: {done} · succeeded"]
                    def check_history():
                        turns = wire.turns
                        self.assertEqual(command(pi, "/mayhem history"), [("warning", "\n".join(
                            ["Mayhem: request history", "Inbox history unavailable.", *labels]))])
                        self.assertEqual(wire.turns, turns)
                    check_history()
                    # Leave a genuine pending intent: the adapter wrote its journal but Core never saw this send.
                    wire.reject_next_send = True
                    self.assertEqual(command(pi, f"/mayhem send {target} Do not replay on reconnect."),
                                     [("error", "Mayhem: command failed (mcp_unavailable).")])
                    self.assertEqual(row_counts(db), (3, 3))
                    self.assertEqual(command(pi, "/mayhem reconnect"), [("info", "Mayhem: reconnected.")])
                    mark = len(wire.calls)
                    until(f, lambda: wire.calls[mark:].count(("inbox", 2)) >= 3, "reconnected_auto_inbox_not_observed")
                    check_history()
                    self.assertEqual(pi.session(), (native_id, path))
                    self.assertEqual([(e.session_id, e.incarnation) for e in obs.events(host="pi", action="sessions.register")],
                                     [(session, 1), (session, 2)])
                    self.assertNotIn(("inbox", 1), wire.calls[mark:])
                    self.assertEqual(wire.high, {1: 1, 2: 1})
                    self.assertNotIn(("send", 2), wire.calls)
                    self.assertEqual(len(obs.events(host="pi", action="send")), 1)
                    # Revocation can stop automatic inbox polling. Exercise it after both history reads.
                    token = f.bearer_files["pi"]
                    original = token.read_bytes()
                    def revoked(_):
                        token.write_text("revoked-fixture-token\n")
                        return "This message must not be accepted."
                    try:
                        denied = command(pi, "/mayhem send", [(*recipient, select), (*composer, revoked)])
                    finally:
                        token.write_bytes(original)
                    self.assertEqual(denied, [("error", "Mayhem: command failed (forbidden).")])
                    self.assertEqual(wire.calls.count(("send", 2)), 1)
                    self.assertEqual(row_counts(db), (3, 3))
                    self.assertEqual([(item["delivery_id"], item["payload"]) for item in peer.inbox()["items"]],
                                     [(delivery, text)])
                # Print mode registers independently; there is no UI dialog responder or notification channel.
                turns, calls = wire.turns, len(wire.calls)
                code, stdout, stderr = headless_command(f, wire, "/mayhem send")
                self.assertEqual(code, 0)
                self.assertFalse("extension_ui_request" in stdout or "Extension error" in stderr)
                self.assertIn(("sessions.register", None), wire.calls[calls:])
                self.assertFalse(any(action in ("list", "send") for action, _ in wire.calls[calls:]))
                self.assertEqual(wire.turns, turns)
                self.assertEqual(row_counts(db), (3, 3))
                print(json.dumps({"host": "Pi 1.7.0", "native_id": native_id, "session_id": session,
                    "generations": [1, 2], "target": target, "delivered": delivery, "history": labels,
                    "cancelled": ["select", "input"], "missing": missing, "denied": denied,
                    "headless": "no list, send or provider turn", "max_concurrent_polls": wire.high}, sort_keys=True))


if __name__ == "__main__":
    unittest.main()
