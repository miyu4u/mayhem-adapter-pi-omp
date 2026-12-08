"""Pi and OMP preserve independent queries when the outbound journal is unavailable."""

import hashlib
import json
import sys
import unittest
from importlib import import_module
from pathlib import Path
from types import SimpleNamespace

from omp_native import PACKAGE, SHARED, OmpRpc, until
from pi_native import PiRpc, prepare_pi
from pi_peer import peer as pi_peer
from scripted_peer import PUBLIC_SESSION
from scripted_peer import peer as omp_peer

sys.path.insert(0, str(PACKAGE.parent / "mayhem-core/tests/e2e"))
Lab = import_module("six_lab").Lab
NativeHost = import_module("six_pi_omp").NativeHost


class OutboundJournalTests(unittest.TestCase):
    def test_blocked_ask_storage_keeps_list_status_and_history_available(self):
        for kind, alias in (("pi", "P1"), ("omp", "O1")):
            with self.subTest(host=kind):
                self.exercise(kind, alias, 103, "ask")

    def test_blocked_send_storage_leaves_core_unchanged(self):
        for kind, alias in (("pi", "P1"), ("omp", "O1")):
            with self.subTest(host=kind):
                self.exercise(kind, alias, 98, "send")

    def test_resume_reports_unreadable_pending_journal(self):
        for kind, driver, serve in (("pi", PiRpc, pi_peer), ("omp", OmpRpc, omp_peer)):
            fixture = SHARED["Fixture"](SimpleNamespace(port=1), {})
            with self.subTest(host=kind), fixture.isolated():
                if kind == "pi":
                    prepare_pi(fixture)
                with serve(fixture) as peer:
                    self.exercise_resume(kind, driver, fixture, peer)

    def exercise_resume(self, kind, driver, fixture, peer):
        def registered(generation):
            if kind == "pi":
                return next((session for session, inc in peer.registrations if inc == generation), None)
            return PUBLIC_SESSION if peer.incarnation == generation else None

        with driver(fixture, peer, auto_poll=False) as first:
            binding = until(fixture, lambda: registered(1), "missing_initial_binding")
            first.prompt("smoke-seed: establish the native conversation before journal damage.")
            if kind == "omp":
                first.settle()
            state = first.rpc("get_state")
            path = Path(state["sessionFile"])

        identity = [f"http://127.0.0.1:{peer.server_port}/mcp", fixture.scope["workspace"],
                    fixture.scope["profile"], binding]
        owner = hashlib.sha256(json.dumps(identity, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
        agent = fixture.pi_agent if kind == "pi" else fixture.omp_agent
        pending = agent / "mayhem" / f"pending-{owner}"
        pending.write_text("unreadable pending directory fixture")
        log_root, pattern = (fixture.pi_home, "stderr-*") if kind == "pi" else (fixture.root, "rpc-*.jsonl")
        previous = set(log_root.glob(pattern))
        with driver(fixture, peer, resume=path, auto_poll=False) as resumed:
            self.assertEqual(until(fixture, lambda: registered(2), "missing_resumed_binding"), binding)
            self.assertEqual(resumed.rpc("get_state")["sessionId"], state["sessionId"])
            def diagnostics():
                return sum(p.read_text().count("Mayhem: outbound_journal_unavailable")
                           for p in set(log_root.glob(pattern)) - previous)
            self.assertEqual(until(fixture, diagnostics, "missing_outbound_journal_diagnostic"), 1)
            resumed.prompt("smoke-seed: independent native turn after journal diagnostic.")
            if kind == "omp":
                resumed.settle()
            self.assertEqual(diagnostics(), 1)
            self.assertEqual(pending.read_text(), "unreadable pending directory fixture")

    def exercise(self, kind, alias, case, action):
        lab = Lab(case)
        with lab.resources:
            lab._broker()
            def start_host(runtime, role):
                scope = lab._scope(role)
                env = {"MAYHEM_MCP_URL": lab.url + "/mcp", "MAYHEM_WORKSPACE": scope["workspace"],
                       "MAYHEM_PROFILE": scope["profile"], "MAYHEM_BEARER_TOKEN_FILE": lab.token_files[role],
                       f"MAYHEM_{runtime.upper()}_AUTO_POLL": "0"}
                host = NativeHost(runtime, role, lab.cwds[role], lab.homes[role] / "outbound", env)
                lab.resources.callback(host.close)
                return host.start()

            start_host("pi", "P2").call("list", {})
            [row] = lab.db.execute("SELECT session_key FROM sessions WHERE principal='six-P2'").fetchall()
            target = row["session_key"]
            host = start_host(kind, alias)
            known = host.call(action, {"recipient_session_id": target, "text": "persisted outbound"})
            journal = host.agent / "mayhem" / action
            self.assertTrue(journal.is_dir(), known)
            journal.rename(journal.with_suffix(".saved"))
            journal.write_text("unreadable directory fixture")
            try:
                messages = lab.db.execute("SELECT count(*) FROM messages").fetchone()[0]
                self.assertTrue(host.call("list", {})["items"])
                if action == "ask":
                    request_id = known["request_id"]
                    self.assertEqual(host.call("status", {"request_id": request_id})["request_id"], request_id)
                    history = host._prompt("/mayhem history", command=True)
                    self.assertTrue(any(request_id in text for _, text in history), history)
                self.assertEqual(host.call(action, {"recipient_session_id": target, "text": "unstored outbound"}),
                                 {"code": "outbound_journal_unavailable"})
                self.assertEqual(lab.db.execute("SELECT count(*) FROM messages").fetchone()[0], messages)
            finally:
                journal.unlink()
                journal.with_suffix(".saved").rename(journal)


if __name__ == "__main__":
    unittest.main()
