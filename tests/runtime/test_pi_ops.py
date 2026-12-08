"""Installed Pi provider requests against an isolated, migrated real Core."""

import json
import sqlite3
from contextlib import closing
from types import SimpleNamespace
import unittest

from pi_command_core import configure_core, free_port, Peer
from pi_command_wire import command_wire
from pi_native import PiRpc, prepare_pi, require, SHARED, until, version
from scripted_peer import ACTIONS, action_values


def invoke(pi, wire, name, action, args):
    start = len(wire.provider_requests)
    wire.scripted = (name, {"action": action, "args": args})
    pi.prompt("smoke-seed: execute the requested fixture action.")
    requests = wire.provider_requests[start:]
    results = [m for r in requests for m in r["messages"]
               if m.get("role") == "tool" and m.get("tool_call_id") == "call_pi_scripted"]
    require(results, "missing_pi_tool_result")
    return results[-1].get("content")


def session_record(f, session):
    with closing(sqlite3.connect(f.database.as_uri() + "?mode=ro", uri=True)) as db:
        return db.execute("SELECT introduction,introduction_updated_at,_version,_updated_at "
                          "FROM sessions WHERE session_key=?", (session,)).fetchone()


class InstalledPiOps(unittest.TestCase):
    def test_default_registration_does_not_grant_authority(self):
        f = SHARED["Fixture"](SimpleNamespace(port=free_port(), mode="run"), {})
        with f.isolated():
            prepare_pi(f)
            configure_core(f)
            with command_wire(f) as wire, closing(sqlite3.connect(f.database.as_uri() + "?mode=ro", uri=True)) as db:
                peer = Peer(f)
                target = peer.register()["session_id"]
                with PiRpc(f, wire, auto_poll=False) as pi:
                    pi.prompt("smoke-seed: inspect operations without grants.")
                    session = until(f, lambda: wire.observer.events(host="pi", action="sessions.register"),
                                    "missing_registration")[-1].session_id
                    def stored():
                        return db.execute("SELECT introduction,introduction_updated_at,_version,_updated_at "
                                          "FROM sessions WHERE session_key=?", (session,)).fetchone()
                    before = stored()
                    message = json.loads(invoke(pi, wire, "mayhem", "send",
                                                {"recipient_session_id": target, "text": "no-grant message"}))
                    denied_status = invoke(pi, wire, "mayhem_ops", "messages.status",
                                           {"message_id": message["message_id"]})
                    denied_update = invoke(pi, wire, "mayhem_ops", "sessions.update_introduction",
                                           {"introduction": "must not persist"})
                    self.assertIn("forbidden", str(denied_status))
                    self.assertIn("forbidden", str(denied_update))
                    self.assertEqual(stored(), before)
                    self.assertEqual(db.execute("SELECT count(*) FROM session_introduction_history").fetchone()[0], 0)

    def test_default_operations_and_ownership(self):
        f = SHARED["Fixture"](SimpleNamespace(port=free_port(), mode="run"), {})
        with f.isolated():
            prepare_pi(f)
            configure_core(f, ops=True)
            with command_wire(f) as wire:
                peer = Peer(f)
                peer_id = peer.register()["session_id"]
                version(f, wire)
                with PiRpc(f, wire, auto_poll=False) as pi:
                    pi.prompt("smoke-seed: inspect default tools.")
                    tools = {t["function"]["name"]: t["function"]["parameters"]
                             for t in wire.provider_requests[-1]["tools"]}
                    self.assertEqual(action_values(tools["mayhem"]), ACTIONS)
                    self.assertEqual(action_values(tools["mayhem_ops"]),
                                     {"messages.status", "sessions.update_introduction"})
                    binding = until(f, lambda: wire.observer.events(host="pi", action="sessions.register"),
                                    "missing_default_registration")[-1].session_id
                    listing = invoke(pi, wire, "mayhem", "list", {})
                    self.assertIn(peer_id, str(listing))
                    send = json.loads(invoke(pi, wire, "mayhem", "send",
                                             {"recipient_session_id": peer_id, "text": "default send"}))
                    self.assertTrue(any(x["message_id"] == send["message_id"] for x in peer.inbox()["items"]))
                    ask = json.loads(invoke(pi, wire, "mayhem", "ask",
                                            {"recipient_session_id": peer_id, "text": "default question"}))
                    peer.reply(ask["request_id"], "peer answer")
                    status = invoke(pi, wire, "mayhem", "status", {"request_id": ask["request_id"]})
                    self.assertIn("succeeded", str(status))
                    incoming = peer.ask(binding, "peer question")["request_id"]
                    self.assertIn(incoming, str(invoke(pi, wire, "mayhem", "inbox", {})))
                    reply = invoke(pi, wire, "mayhem", "reply", {"request_id": incoming, "text": "Pi answer"})
                    self.assertIn(incoming, str(reply))
                    self.assertEqual(peer.status(incoming)["status"], "succeeded")
                    registration = until(f, lambda: wire.observer.events(host="pi", action="sessions.register"),
                                         "missing_registration")[-1]
                    session = registration.session_id
                    _, path = pi.session()
                    sent_id = send["message_id"]
                    other = peer.send(session, "other sender")["message_id"]
                    own_status = invoke(pi, wire, "mayhem_ops", "messages.status", {"message_id": sent_id})
                    self.assertIn(sent_id, str(own_status))
                    denied = invoke(pi, wire, "mayhem_ops", "messages.status", {"message_id": other})
                    self.assertTrue("forbidden" in str(denied) or "not_found" in str(denied))
                    update = invoke(pi, wire, "mayhem_ops", "sessions.update_introduction",
                                    {"introduction": "Updated Pi fixture introduction."})
                    self.assertIn("Updated Pi fixture introduction.", str(update))
                    visible = next(item for item in peer.list()["items"] if item["session_id"] == session)
                    self.assertEqual(visible["introduction"], "Updated Pi fixture introduction.")
                    peer_before = session_record(f, peer_id)
                    calls_before = len(wire.calls)
                    bad = invoke(pi, wire, "mayhem_ops", "sessions.update_introduction",
                                 {"introduction": "should not persist", "session_id": peer_id})
                    self.assertIn("unknown field", str(bad).lower())
                    self.assertEqual(len(wire.calls), calls_before)
                    self.assertEqual(next(item for item in peer.list()["items"] if item["session_id"] == session),
                                     visible)
                    self.assertEqual(session_record(f, peer_id), peer_before)
                with PiRpc(f, wire, resume=path, auto_poll=False) as resumed:
                    resumed.prompt("smoke-seed: verify resume.")
                    tools = {t["function"]["name"]: t["function"]["parameters"]
                             for t in wire.provider_requests[-1]["tools"]}
                    self.assertEqual(action_values(tools["mayhem_ops"]),
                                     {"messages.status", "sessions.update_introduction"})
                    self.assertIn(sent_id, str(invoke(resumed, wire, "mayhem_ops", "messages.status",
                                                      {"message_id": sent_id})))
                    self.assertEqual(next(item for item in peer.list()["items"] if item["session_id"] == session)
                                     ["introduction"], "Updated Pi fixture introduction.")
                wire_text = json.dumps(wire.provider_requests)
                self.assertNotIn(f.bearer_files["pi"].read_text().strip(), wire_text)
                bindings = list((f.pi_agent / "mayhem").glob("*.json"))
                self.assertEqual(len(bindings), 1)
                for binding in bindings:
                    secret = json.loads(binding.read_text())["resume_secret"]
                    self.assertEqual(len(secret), 64)
                    self.assertNotIn(secret, wire_text)
                print(json.dumps({"host": "Pi 1.7.0", "profile": "default",
                                  "own_status": "allowed", "other_status": "denied",
                                  "introduction": "visible and persisted across resume"}))


if __name__ == "__main__":
    unittest.main()
