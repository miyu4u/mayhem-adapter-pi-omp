"""Real Core and independent peer helpers for installed Pi command tests.

Call prepare_pi(f) before configure_core(f), inside SHARED['Fixture'].isolated().
Pi registers through its own adapter; Peer.register() registers only the separate
peer. To obtain one completed and one pending incoming ask, send two peer asks
and have the Pi model issue mayhem.reply for one request before inspecting inbox.
"""

from contextlib import closing
import json
import os
import shutil
import socket
import sqlite3

from omp_native import PACKAGE, SHARED, require


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def configure_core(f, *, ops=False, include_omp=False):
    """Start a migrated Core, with fixture-only credentials and workspace."""
    f.core = SHARED["executable"](os.environ["MAYHEM_TEST_CORE"], "core")
    f.migration = SHARED["executable"](os.environ["MAYHEM_TEST_MIGRATION"], "migration")

    def grant(tool, action, kind=None, relation=None):
        result = {"tool": tool, "action": action}
        if kind:
            result["resource"] = {"kind": kind, "relation": relation}
        return result

    register = grant("mayhem_ops", "sessions.register")
    own_inbox = grant("mayhem", "inbox", "session", "own_session")
    send = grant("mayhem", "send", "session", "scope_recipient")
    reply = grant("mayhem", "reply", "request", "rpc_party")
    status = grant("mayhem", "status", "request", "rpc_party")
    pi = [register, grant("mayhem", "list"), send, own_inbox, reply, status,
          grant("mayhem_ops", "messages.ack", "delivery", "own_delivery"),
          grant("mayhem_ops", "sessions.heartbeat", "session", "own_session"),
          grant("mayhem_ops", "sessions.close", "session", "own_session")]
    if ops:
        pi.extend([grant("mayhem", "ask", "session", "scope_recipient"),
                   grant("mayhem_ops", "messages.status", "message", "sent_message"),
                   grant("mayhem_ops", "sessions.update_introduction", "session", "own_session")])
    peer = [register, send, own_inbox, reply, status,
            grant("mayhem", "ask", "session", "scope_recipient")]
    if ops:
        peer.append(grant("mayhem", "list"))

    def entry(principal, token, invoke):
        return {"principal": principal, "token": token.read_text().strip(), "grants": [
            {"scope": f.scope, "discover": ["mayhem", "mayhem_ops"], "invoke": invoke}]}

    path = f.root / "pi-command-core-credentials.json"
    SHARED["write_private"](path, json.dumps({"credentials": [
        entry("pi-command", f.bearer_files["pi"], pi),
        *([entry("omp-command", f.bearer_files["omp"], pi)] if include_omp else []),
        entry("command-peer", f.bearer_files["hermes"], peer),
    ]}))
    f.core_env["MAYHEM_CREDENTIALS_FILE"] = str(path)
    f.start_core()
    with closing(sqlite3.connect(f.database.as_uri() + "?mode=rw", uri=True)) as db, db:
        db.execute("INSERT INTO workspace (_created_at,_updated_at,workspace_key) VALUES (1,1,?)",
                   (f.scope["workspace"],))


class Peer:
    """Independent McpClient caller, whose private registration is fixture-local."""

    def __init__(self, f):
        self.f = f
        self.binding = f.root / "pi-command-peer-binding.json"
        self.bun = shutil.which("bun")
        require(self.bun, "bun_peer_runtime_missing")

    def _call(self, operation, args):
        f = self.f
        process, log = f.spawn("core", [self.bun, PACKAGE / "tests/runtime/pi_command_peer.ts",
            f.core_url + "/mcp", f.bearer_files["hermes"], self.binding,
            f.scope["workspace"], f.scope["profile"], operation, json.dumps(args)], ports=[f.args.port])
        f.finish(process, "independent_command_peer")
        return json.loads(log.read_text())

    def register(self):
        require(not self.binding.exists(), "peer_already_registered")
        return self._call("register", {})

    def ask(self, recipient, text):
        return self._call("ask", {"recipient_session_id": recipient, "text": text})

    def send(self, recipient, text):
        return self._call("send", {"recipient_session_id": recipient, "text": text})

    def inbox(self, cursor=None):
        return self._call("inbox", {} if cursor is None else {"cursor": cursor})

    def list(self):
        return self._call("list", {})

    def reply(self, request_id, text):
        return self._call("reply", {"request_id": request_id, "text": text})

    def status(self, request_id):
        return self._call("status", {"request_id": request_id})


def counts(f, message_id):
    """Read actual message and delivery counts, plus canonical stored stages."""
    with closing(sqlite3.connect(f.database.as_uri() + "?mode=ro", uri=True)) as db:
        messages = db.execute("SELECT count(*) FROM messages WHERE message_key=?", (message_id,)).fetchone()[0]
        rows = db.execute("SELECT d.delivery_key,d.stage,d.receipt_history FROM deliveries d "
                          "JOIN messages m ON m.id=d.ref_message_id WHERE m.message_key=? "
                          "ORDER BY d.id", (message_id,)).fetchall()
    return {"messages": messages, "deliveries": len(rows), "rows": [
        {"delivery_id": key, "stage": stage, "receipt_history": json.loads(history) if history else []}
        for key, stage, history in rows]}
