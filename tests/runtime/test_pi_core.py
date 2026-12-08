"""Later Pi gate: installed Pi + a freshly migrated, isolated real Core.

Set MAYHEM_TEST_CORE and MAYHEM_TEST_MIGRATION to executables built from the
integrated checkout, then run `python3 -B tests/runtime/test_pi_core.py`.
Only the model provider is scripted. The sender is an independent MCP client.
"""

from contextlib import ExitStack, closing
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import sqlite3
import time
from types import SimpleNamespace
import unittest

from omp_native import OmpRpc, PACKAGE, SHARED, require, until
from pi_native import PiRpc, native_branch, prepare_pi
from pi_peer import peer
from scripted_peer import peer as omp_peer


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def configure_core(f):
    f.core = SHARED["executable"](os.environ["MAYHEM_TEST_CORE"], "core")
    f.migration = SHARED["executable"](os.environ["MAYHEM_TEST_MIGRATION"], "migration")
    register = {"tool": "mayhem_ops", "action": "sessions.register"}

    def scoped(tool, action, kind, relation):
        return {"tool": tool, "action": action, "resource": {"kind": kind, "relation": relation}}

    def entry(principal, bearer, invoke):
        return {"principal": principal, "token": bearer.read_text().strip(), "grants": [
            {"scope": f.scope, "discover": ["mayhem", "mayhem_ops"], "invoke": [register, *invoke]},
        ]}

    receiver = [
        scoped("mayhem", "inbox", "session", "own_session"),
        scoped("mayhem_ops", "messages.ack", "delivery", "own_delivery"),
        scoped("mayhem_ops", "sessions.heartbeat", "session", "own_session"),
    ]
    f.bearer_files["ungranted"] = f.root / "ungranted.bearer"
    SHARED["write_private"](f.bearer_files["ungranted"], secrets.token_hex(32))
    credentials = {"credentials": [
        *(entry(f"{host}-recipient", f.bearer_files[host], receiver) for host in ("pi", "omp")),
        entry("synthetic-sender", f.bearer_files["hermes"], [
            {"tool": "mayhem", "action": "list"},
            scoped("mayhem", "send", "session", "scope_recipient"),
        ]),
        entry("ungranted-sender", f.bearer_files["ungranted"], []),
    ]}
    path = f.root / "pi-core-credentials.json"
    SHARED["write_private"](path, json.dumps(credentials))
    f.core_env["MAYHEM_CREDENTIALS_FILE"] = str(path)
    f.start_core()
    with closing(sqlite3.connect(f.database.as_uri() + "?mode=rw", uri=True)) as db, db:
        db.execute("INSERT INTO workspace (_created_at,_updated_at,workspace_key) VALUES (1,1,?)",
                   (f.scope["workspace"],))


def peer_call(f, recipient, expectation=None):
    bun = shutil.which("bun")
    require(bun, "bun_sender_runtime_missing")
    child, log = f.spawn("core", [
        bun, PACKAGE / "tests/runtime/pi_core_sender.ts", f.core_url + "/mcp",
        f.bearer_files["ungranted" if expectation == "forbidden" else "hermes"],
        f.scope["workspace"], f.scope["profile"], recipient, *([expectation] if expectation else []),
    ], ports=[f.args.port])
    f.finish(child, "independent_mcp_peer")
    return json.loads(log.read_text())


def send(f, recipient, *, forbidden=False):
    return peer_call(f, recipient, "forbidden" if forbidden else None)


def verify_delivery(f, db, rpc, session_id, generation):
    native_id, path = rpc.session()
    ids = send(f, session_id)
    key = ids["delivery_id"]
    def receipt():
        row = db.execute(
            "SELECT d.receipt_history FROM deliveries d JOIN messages m ON m.id=d.ref_message_id "
            "JOIN sessions r ON r.id=d.ref_recipient_session_id WHERE d.delivery_key=? "
            "AND m.message_key=? AND r.session_key=? AND d.stage='CONTEXT_ENQUEUED'",
            (key, ids["message_id"], session_id),
        ).fetchone()
        return row and json.loads(row[0])

    history = until(f, receipt, "real_core_pi_receipt_missing")
    require(len(history) == 1 and history[0]["incarnation"] == generation and
            history[0]["stage"] == "CONTEXT_ENQUEUED", "wrong_receipt_generation")
    proof = history[0]["evidence"]
    require(proof["source"] == "pi_session_branch" and proof["delivery_id"] == key and
            proof["session_id"] == session_id and proof["host_session_id"] == native_id, "wrong_host_evidence")
    for leaf in (proof["branch_id"], rpc.tip()):
        entries = native_branch(f, path, native_id, leaf)
        matched = [e for e in entries if e.get("type") == "custom_message" and e.get("customType") == "mayhem.inbox"
                   and e.get("details", {}).get("deliveryId") == key]
        require(len(matched) == 1 and matched[0]["id"] == proof["entry_id"], "wrong_persisted_pi_entry")
    return {**ids, "branch_id": proof["branch_id"], "entry_id": proof["entry_id"], "incarnation": generation}


def native_rows(path):
    return [json.loads(row) for row in path.read_text().splitlines()] if path.exists() else []


def dialogue(path):
    return [row["message"]["role"] for row in native_rows(path) if row.get("type") == "message"
            and row["message"]["role"] in ("user", "assistant")]


class InstalledPiCoreTests(unittest.TestCase):
    def test_blank_pi_and_omp_start_once_in_the_target_session_only(self):
        for kind, driver, serve in (("pi", PiRpc, peer), ("omp", OmpRpc, omp_peer)):
            with self.subTest(kind=kind):
                self.check_blank_start(kind, driver, serve)

    def check_blank_start(self, kind, driver, serve):
        f = SHARED["Fixture"](SimpleNamespace(port=free_port(), mode="run"), {})
        with f.isolated():
            prepare_pi(f)
            configure_core(f)
            with closing(sqlite3.connect(f.database.as_uri() + "?mode=ro", uri=True)) as db, serve(f) as provider:
                provider.watched_text, provider.watched_inputs = "Pi real Core acceptance message", []

                def open_host(*, wake):
                    return driver(f, provider, start_turn=wake, mcp_port=f.args.port)

                def identify(rpc, previous):
                    def candidates():
                        keys = (key for key, in db.execute(
                            "SELECT session_key FROM sessions WHERE principal=? AND status='ONLINE'",
                            (f"{kind}-recipient",),
                        ))
                        return set(keys).difference(previous)
                    key, = until(f, candidates, "new_registration_missing")
                    state = rpc.rpc("get_state")
                    return key, state["sessionId"], Path(state["sessionFile"])

                with ExitStack() as hosts:
                    recipient = hosts.enter_context(open_host(wake=True))
                    target, native, path = identify(recipient, ())
                    other = hosts.enter_context(open_host(wake=True))
                    other_key, other_native, other_path = identify(other, (target,))
                    passive = hosts.enter_context(open_host(wake=False))
                    passive_key, _, passive_path = identify(passive, (target, other_key))
                    self.assertEqual([dialogue(p) for p in (path, other_path, passive_path)], [[], [], []])
                    self.assertEqual(provider.watched_inputs, [])
                    self.assertEqual(send(f, target, forbidden=True), {"rejected": "forbidden"})
                    pending = send(f, passive_key)
                    ids = send(f, target)

                    def receipt():
                        row = db.execute(
                            "SELECT d.receipt_history FROM deliveries d JOIN messages m ON m.id=d.ref_message_id "
                            "JOIN sessions r ON r.id=d.ref_recipient_session_id WHERE d.delivery_key=? "
                            "AND m.message_key=? AND r.session_key=? AND d.stage='CONTEXT_ENQUEUED'",
                            (ids["delivery_id"], ids["message_id"], target),
                        ).fetchone()
                        return row and json.loads(row[0])

                    history = until(f, receipt, "blank_first_turn_receipt_missing")
                    self.assertEqual(len(history), 1)
                    proof = history[0]["evidence"]
                    self.assertEqual((proof["host_session_id"], proof["session_id"], proof["delivery_id"]),
                                     (native, target, ids["delivery_id"]))
                    rows = native_rows(path)
                    self.assertEqual(next(row["id"] for row in rows if row["type"] == "session"), native)
                    persisted = [row for row in rows if row.get("customType") == "mayhem.inbox"]
                    self.assertEqual(len(persisted), 1)
                    self.assertEqual((persisted[0]["id"], persisted[0]["details"]["messageId"],
                                      persisted[0]["details"]["deliveryId"]),
                                     (proof["entry_id"], ids["message_id"], ids["delivery_id"]))
                    self.assertEqual(dialogue(path), ["assistant"])
                    time.sleep(.35)  # Cover several poll cycles in both non-target hosts.
                    self.assertEqual(provider.watched_inputs, [(1, True)])
                    self.assertEqual([dialogue(p) for p in (other_path, passive_path)], [[], []])
                    self.assertEqual(db.execute("SELECT stage FROM deliveries WHERE delivery_key=?",
                                                (pending["delivery_id"],)).fetchone(), ("QUEUED",))
                    self.assertEqual(db.execute("SELECT count(*) FROM deliveries").fetchone(), (2,))
                    print(json.dumps({"host": kind, "session_id": target, "native": native,
                                      "other_native": other_native, "entry_id": proof["entry_id"],
                                      "provider_requests": 1, "receipt": history[0]["stage"], **ids}, sort_keys=True))

    def test_idle_pi_wakes_once_without_subsequent_user_input(self):
        f = SHARED["Fixture"](SimpleNamespace(port=free_port(), mode="run"), {})
        with f.isolated():
            prepare_pi(f)
            configure_core(f)
            with closing(sqlite3.connect(f.database.as_uri() + "?mode=ro", uri=True)) as db, peer(f) as provider:
                with PiRpc(f, provider, start_turn=True, mcp_port=f.args.port) as rpc:
                    rpc.prompt("smoke-seed: establish the isolated Pi conversation.")
                    _, path = rpc.session()
                    self.assertEqual(dialogue(path), ["user", "assistant"])
                    target, = db.execute("SELECT session_key FROM sessions WHERE principal='pi-recipient' AND status='ONLINE'").fetchone()
                    provider.watched_text, provider.watched_inputs = "Pi real Core acceptance message", []
                    delivery = send(f, target)
                    until(f, lambda: dialogue(path) == ["user", "assistant", "assistant"], "idle_inbox_turn_missing")
                    time.sleep(.35)
                    self.assertEqual(provider.watched_inputs, [(1, True)])
                    self.assertEqual([r["details"]["deliveryId"] for r in native_rows(path) if r.get("customType") == "mayhem.inbox"], [delivery["delivery_id"]])

    def test_automatic_delivery_before_and_after_real_core_resume(self):
        f = SHARED["Fixture"](SimpleNamespace(port=free_port(), mode="run"), {})
        with f.isolated():
            prepare_pi(f)
            configure_core(f)
            with closing(sqlite3.connect(f.database.as_uri() + "?mode=ro", uri=True)) as db, peer(f) as provider:
                def binding(generation):
                    return db.execute(
                        "SELECT session_key FROM sessions WHERE principal='pi-recipient' "
                        "AND host_kind='PI' AND incarnation=? AND status='ONLINE'", (generation,),
                    ).fetchone()

                with PiRpc(f, provider, mcp_port=f.args.port) as first:
                    session_id, = until(f, lambda: binding(1), "initial_pi_binding_missing")
                    first.prompt("smoke-seed: establish the isolated Pi conversation.")
                    native_id, path = first.session()
                    start = verify_delivery(f, db, first, session_id, 1)
                with PiRpc(f, provider, resume=path, mcp_port=f.args.port) as second:
                    self.assertEqual(second.session(), (native_id, path))
                    self.assertEqual(until(f, lambda: binding(2), "resumed_pi_binding_missing"), (session_id,))
                    resumed = verify_delivery(f, db, second, session_id, 2)
                    originals = [e for e in native_branch(f, path, native_id, second.tip())
                                 if e.get("type") == "custom_message" and
                                 e.get("details", {}).get("deliveryId") == start["delivery_id"]]
                    self.assertEqual([e["id"] for e in originals], [start["entry_id"]])
                counts = db.execute("SELECT (SELECT count(*) FROM messages),(SELECT count(*) FROM deliveries)").fetchone()
                self.assertEqual(counts, (2, 2))
                self.assertEqual(provider.mcp_requests, 0, "scripted provider received an MCP request")
        print(json.dumps({"gate": "later_pi_real_core", "native_session_id": native_id,
                          "session_id": session_id, "deliveries": [start, resumed]}, sort_keys=True))


if __name__ == "__main__":
    unittest.main()
