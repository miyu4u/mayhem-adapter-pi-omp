"""Exercise session ownership with installed Pi/OMP and an isolated Core."""

import hashlib
import json
import shutil
import sqlite3
import unittest
from contextlib import ExitStack, closing, contextmanager
from pathlib import Path
from types import SimpleNamespace

from omp_native import OmpRpc, PACKAGE, SHARED, until
from pi_native import PiRpc, prepare_pi
from pi_peer import peer as pi_peer
from scripted_peer import peer as omp_peer
from test_pi_core import configure_core, dialogue, free_port, native_rows, peer_call, send


NATIVE = (("pi", PiRpc, pi_peer), ("omp", OmpRpc, omp_peer))


@contextmanager
def fixture():
    f = SHARED["Fixture"](SimpleNamespace(port=free_port(), mode="run"), {})
    with f.isolated():
        yield f


def read_db(f):
    return closing(sqlite3.connect(f.database.as_uri() + "?mode=ro", uri=True))


def sessions(db, kind):
    return {key: (incarnation, introduction, cwd) for key, incarnation, introduction, cwd in db.execute(
        "SELECT session_key,incarnation,introduction,cwd FROM sessions WHERE host_kind=?",
        (kind.upper(),),
    )}


def credential_path(f, kind, native, *, agent=None):
    fields = [f.core_url + "/mcp", f.scope["workspace"], f.scope["profile"], native]
    if kind == "pi":
        fields.append(kind)
    key = hashlib.sha256(json.dumps(fields, separators=(",", ":")).encode()).hexdigest()
    if agent is None:
        agent = f.pi_agent if kind == "pi" else f.omp_agent
    return agent / "mayhem" / (key + ".json")


def credential(f, kind, native):
    path = credential_path(f, kind, native)

    def identity():
        if path.exists():
            data = json.loads(path.read_text())
            return data["session_id"], data["incarnation"]

    return until(f, identity, "native_binding_missing")


def session_state(rpc):
    state = rpc.rpc("get_state")
    return state["sessionId"], Path(state["sessionFile"])


class SessionLifecycleTests(unittest.TestCase):
    def test_native_registration_introduction_and_resume(self):
        for kind, driver, serve in NATIVE:
            with self.subTest(kind=kind), fixture() as f:
                prepare_pi(f)
                configure_core(f)
                with read_db(f) as db, serve(f) as provider:
                    if kind == "omp":
                        vars(provider)["emit_tool"] = False
                    known = {}
                    for configured, expected in ((None, None), ("   ", None), ("Initial description", "Initial description")):
                        original = []
                        with driver(f, provider, introduction=configured, auto_poll=False, mcp_port=f.args.port) as rpc:
                            native, path = session_state(rpc)
                            key, incarnation = credential(f, kind, native)
                            self.assertEqual(incarnation, 1)
                            self.assertNotIn(key, known)
                            known[key] = (1, expected, str(f.work))
                            self.assertEqual(sessions(db, kind), known)
                            self.assertEqual(dialogue(path), [])
                            discovered, = peer_call(f, key, "list")
                            self.assertEqual((discovered["session_id"], discovered["introduction"], discovered["cwd"]),
                                             (key, expected, str(f.work)))
                            self.assertEqual(vars(provider)["requests"], [])
                            self.assertEqual(vars(provider)["auxiliary"], 0)
                            if expected is not None:
                                rpc.prompt("smoke-seed: persist this native conversation across resume.")
                                self.assertEqual(dialogue(path), ["user", "assistant"])
                                original = native_rows(path)
                        if expected is None:
                            continue
                        with driver(f, provider, resume=path, introduction="Replacement description",
                                    auto_poll=False, mcp_port=f.args.port) as resumed:
                            self.assertEqual(session_state(resumed), (native, path))
                            until(f, lambda kind=kind, key=key: sessions(db, kind).get(key, (0,))[0] == 2, "resume_missing")
                            self.assertEqual(credential(f, kind, native), (key, 2))
                            known[key] = (2, expected, str(f.work))
                            self.assertEqual(sessions(db, kind), known)
                            self.assertEqual(native_rows(path)[:len(original)], original)
                            history_count, = db.execute("SELECT count(*) FROM session_introduction_history").fetchone()
                            self.assertEqual(history_count, 0)

    def test_registration_recovers_before_dispatch_and_avoids_duplicates_after_commit(self):
        for kind, _, _ in NATIVE:
            with self.subTest(kind=kind), fixture() as f:
                prepare_pi(f)
                state = f.root / "registration"
                state.mkdir(mode=0o700)
                bun = shutil.which("bun")
                assert bun is not None

                def run(native, phase, status=0, *, kind=kind, f=f, state=state, bun=bun):
                    child, log = f.spawn("core", [
                        bun, PACKAGE / "tests/runtime/registration_child.ts", kind, native, phase,
                        f.core_url + "/mcp", f.bearer_files[kind], f.scope["workspace"], f.scope["profile"], state,
                    ], ports=[f.args.port])
                    self.assertEqual(child.wait(timeout=10), status, log.read_text())
                    return json.loads(log.read_text())

                before = run("before-dispatch", "ordinary")
                self.assertEqual(before, {"registrationCalls": 1, "error": "mcp_response_unavailable"})
                configure_core(f)
                with read_db(f) as db:
                    self.assertEqual(sessions(db, kind), {})
                    retried = run("before-dispatch", "parallel")
                    first, = sessions(db, kind)
                    self.assertEqual(retried, {"registrationCalls": 1,
                                              "bindings": [{"session_id": first, "incarnation": 1}] * 3})
                    self.assertEqual(sessions(db, kind), {first: (1, None, None)})
                    lost = run("reply-lost", "lose_reply", status=79)["committed"]
                    self.assertNotEqual(lost, first)
                    self.assertEqual(run("reply-lost", "ordinary"), {
                        "registrationCalls": 0, "error": "registration_outcome_uncertain",
                    })
                    self.assertEqual(sessions(db, kind), {first: (1, None, None), lost: (1, None, None)})

                    path = credential_path(f, kind, "before-dispatch", agent=state)
                    saved = path.read_text()
                    mismatched = json.dumps({**json.loads(saved), "session_id": lost})
                    path.write_text(mismatched)
                    self.assertEqual(run("before-dispatch", "ordinary"), {
                        "registrationCalls": 1, "error": "unauthorized",
                    })
                    self.assertEqual(path.read_text(), mismatched)
                    self.assertEqual(sessions(db, kind), {first: (1, None, None), lost: (1, None, None)})
                    path.write_text(saved)
                    self.assertEqual(run("before-dispatch", "ordinary"), {"registrationCalls": 1,
                                     "bindings": [{"session_id": first, "incarnation": 2}]})
                    self.assertEqual(sessions(db, kind), {first: (2, None, None), lost: (1, None, None)})

    def test_native_omp_task_child_resume_and_shutdown_leave_parent_active(self):
        with fixture() as f:
            prepare_pi(f)
            configure_core(f)
            seen = []
            task_prompt = "smoke-seed: run the native child probe."
            child_prompt = "omp-session-lifecycle-child-probe"
            follow_up = "smoke-seed: contact the parked native child."
            target_agent = ""
            SHARED["write_private"](f.omp_agent / "config.yml", json.dumps({"task": {"agentIdleTtlMs": 250}}))

            def completion_tool(messages, names):
                users = [str(m.get("content")) for m in messages if m.get("role") == "user"]
                if "mayhem" in names and any(child_prompt in message for message in users):
                    with read_db(f) as child_db:
                        keys = set(sessions(child_db, "omp"))
                    seen.append(keys)
                newest = next((m for m in reversed(messages) if m.get("role") in {"user", "tool"}), {})
                if newest.get("role") == "user" and "task" in names and task_prompt in str(newest.get("content")):
                    return "task", {"agent": "task", "task": child_prompt, "solutionSpace": "Return a fixed completion."}
                if newest.get("role") == "user" and "write" in names and follow_up in str(newest.get("content")):
                    return "write", {"path": f"agent://{target_agent}", "content": "Reply with one fixed completion."}
                return None

            with read_db(f) as db, omp_peer(f, completion_tool=completion_tool) as provider:
                with OmpRpc(f, provider, start_turn=True, mcp_port=f.args.port) as parent:
                    native, path = session_state(parent)
                    parent_id, _ = credential(f, "omp", native)
                    parent.prompt(task_prompt)
                    self.assertTrue(seen, "OMP task never made a child model request")
                    child_keys = seen[0] - {parent_id}
                    self.assertEqual(len(child_keys), 1, seen)
                    child, = child_keys
                    self.assertEqual(seen[0], {parent_id, child})
                    self.assertEqual(set(sessions(db, "omp")), {parent_id, child})
                    self.assertEqual(credential(f, "omp", native), (parent_id, 1))
                    child_path, = path.with_suffix("").glob("*.jsonl")
                    child_native = next(row["id"] for row in native_rows(child_path) if row["type"] == "session")
                    self.assertNotEqual(child_native, native)
                    self.assertEqual(credential(f, "omp", child_native), (child, 1))
                    child_binding = credential_path(f, "omp", child_native)
                    until(f, lambda: json.loads(child_binding.read_text())["owner"] is None, "child_did_not_park")
                    target_agent = child_path.stem
                    parent.prompt(follow_up)
                    until(f, lambda: sessions(db, "omp")[child][0] == 2, "child_resume_missing")
                    self.assertEqual(credential(f, "omp", child_native), (child, 2))
                    until(f, lambda: json.loads(child_binding.read_text())["owner"] is None, "child_did_not_park_again")
                    self.assertEqual(credential(f, "omp", native), (parent_id, 1))
                    self.assertEqual(set(sessions(db, "omp")), {parent_id, child})
                    delivery = send(f, parent_id)["delivery_id"]
                    until(f, lambda: any(row.get("details", {}).get("deliveryId") == delivery
                                         for row in native_rows(path)), "parent_did_not_receive_after_child_exit")
                    until(f, lambda: db.execute("SELECT stage FROM deliveries WHERE delivery_key=?",
                                                (delivery,)).fetchone() == ("CONTEXT_ENQUEUED",),
                          "parent_receipt_missing")

    def test_native_heartbeat_updates_only_active_sessions_and_shutdown_stops_it(self):
        with fixture() as f:
            prepare_pi(f)
            configure_core(f)
            with read_db(f) as db, ExitStack() as providers:
                fixtures = [(kind, driver, providers.enter_context(serve(f))) for kind, driver, serve in NATIVE]

                def presence(key):
                    return db.execute("SELECT last_heartbeat_at,expires_at FROM sessions WHERE session_key=?",
                                      (key,)).fetchone()

                def snapshot(keys):
                    return {key: presence(key) for key in keys}

                def fleet(owners):
                    keys = []
                    for kind, driver, provider in fixtures:
                        rpc = owners.enter_context(driver(f, provider, mcp_port=f.args.port))
                        keys.append(credential(f, kind, session_state(rpc)[0])[0])
                    return snapshot(keys)

                def refreshed(before):
                    return all(presence(key)[0] > previous[0] for key, previous in before.items())

                with ExitStack() as owners:
                    controls = fleet(owners)
                with ExitStack() as owners:
                    initial = fleet(owners)
                    until(f, lambda: refreshed(initial), "native_heartbeat_missing", timeout=40)
                    active = snapshot(initial)
                    for key in initial:
                        self.assertGreater(active[key][1], initial[key][1])
                    self.assertEqual(snapshot(controls), controls)
                with ExitStack() as owners:
                    witnesses = fleet(owners)
                    deliveries = [send(f, key)["delivery_id"] for key in active]
                    until(f, lambda: refreshed(witnesses), "witness_heartbeat_missing", timeout=40)
                    self.assertEqual(snapshot(active), active)
                    self.assertEqual(snapshot(controls), controls)
                    for delivery in deliveries:
                        self.assertEqual(db.execute("SELECT stage FROM deliveries WHERE delivery_key=?",
                                                    (delivery,)).fetchone(), ("QUEUED",))


if __name__ == "__main__":
    unittest.main()
