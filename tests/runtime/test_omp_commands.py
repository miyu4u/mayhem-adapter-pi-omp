"""Installed OMP /mayhem through native RPC UI, with a migrated Core and independent MCP peers."""

from contextlib import closing, contextmanager, suppress
import http.client
import json
import os
from pathlib import Path
import pwd
import secrets
import signal
import socket
import sqlite3
import subprocess
import sys
from time import monotonic, sleep
from types import SimpleNamespace
from uuid import uuid4

from omp_native import OMP, PACKAGE, SHARED, require, until

sys.path.insert(0, str(PACKAGE.parent / "mayhem-core/tests/e2e"))
from host_roundtrip_observer import Observer
from host_roundtrip_provider import ModelWire


def invoke(tool, action, kind=None, relation=None):
    grant = {"tool": tool, "action": action}
    if kind:
        grant["resource"] = {"kind": kind, "relation": relation}
    return grant


SESSION = "own_session"
REGISTER = invoke("mayhem_ops", "sessions.register")
SEND = invoke("mayhem", "send", "session", "scope_recipient")
ASK = invoke("mayhem", "ask", "session", "scope_recipient")
READ = invoke("mayhem_ops", "messages.read", "session", SESSION)
REPLY = invoke("mayhem", "reply", "request", "rpc_party")
STATUS = invoke("mayhem", "status", "request", "rpc_party")
HOST = [REGISTER, invoke("mayhem", "list"), READ, STATUS, REPLY,
        invoke("mayhem", "inbox", "session", SESSION),
        invoke("mayhem_ops", "sessions.heartbeat", "session", SESSION),
        invoke("mayhem_ops", "messages.ack", "delivery", "own_delivery")]


class Direct:
    def __init__(self, fixture, introduction):
        self.port = fixture.args.port
        self.token = fixture.bearer_files["hermes"].read_text().strip()
        self.protocol = None
        self.transport = None
        self.scope = fixture.scope
        self.binding = {"scope": self.scope}
        self.protocol = self.post("initialize", {"protocolVersion": "2025-11-25", "capabilities": {},
                                                 "clientInfo": {"name": "omp-command-peer", "version": "1"}})["protocolVersion"]
        self.post("notifications/initialized", {}, notify=True)
        result = self.call("mayhem_ops", "sessions.register", {"host_kind": "omp",
                           "introduction": introduction, "capabilities": ["explicit_inbox", "conversation.ask"],
                           "presence_ttl_ms": 300_000})
        self.binding |= {key: result[key] for key in ("session_id", "incarnation")}

    def post(self, method, params, notify=False):
        ident = None if notify else str(uuid4())
        headers = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json",
                   "Authorization": f"Bearer {self.token}"}
        if self.protocol:
            headers["MCP-Protocol-Version"] = self.protocol
        if self.transport:
            headers["MCP-Session-Id"] = self.transport
        body = {"jsonrpc": "2.0", "method": method, "params": params}
        if ident:
            body["id"] = ident
        with closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)) as conn:
            conn.request("POST", "/mcp", json.dumps(body), headers)
            response = conn.getresponse()
            require(response.status == (202 if notify else 200), "direct_peer_http_error")
            self.transport = response.getheader("mcp-session-id") or self.transport
            if notify:
                return None
            if "text/event-stream" in response.getheader("content-type", ""):
                packet = None
                while line := response.readline(2**20):
                    if line.startswith(b"data:"):
                        event = json.loads(line[5:])
                        if event.get("id") == ident:
                            packet = event
                            break
            else:
                packet = json.loads(response.read(2**20))
            require(packet and packet.get("id") == ident and "result" in packet, "direct_peer_rpc_error")
            return packet["result"]

    def call(self, tool, action, args):
        context = self.binding.copy()
        if action in ("send", "ask"):
            context["idempotency_key"] = str(uuid4())
        result = self.post("tools/call", {"name": tool, "arguments": {
            "action": action, "args": args, "context": context}})
        require(not result.get("isError") and isinstance(result.get("structuredContent"), dict),
                f"direct_peer_{action.replace('.', '_')}_failed")
        return result["structuredContent"]


def setup(f):
    f.core = SHARED["executable"](os.environ["MAYHEM_TEST_CORE"], "core")
    f.migration = SHARED["executable"](os.environ["MAYHEM_TEST_MIGRATION"], "migration")
    f.bearer_files["denied"] = f.root / "denied.bearer"
    SHARED["write_private"](f.bearer_files["denied"], secrets.token_hex(32))
    creds = {"credentials": [{"principal": role, "token": f.bearer_files[path].read_text().strip(),
                             "grants": [{"scope": f.scope, "discover": ["mayhem", "mayhem_ops"], "invoke": grants}]}
                            for role, path, grants in (("command-host", "omp", [*HOST, SEND]),
                                                       ("denied", "denied", HOST),
                                                       ("command-peers", "hermes", [REGISTER, READ, ASK, STATUS]))]}
    path = f.root / "credentials.json"
    SHARED["write_private"](path, json.dumps(creds))
    f.core_env["MAYHEM_CREDENTIALS_FILE"] = str(path)
    f.start_core()
    with closing(sqlite3.connect(f.database.as_uri() + "?mode=rw", uri=True)) as db, db:
        db.execute("INSERT INTO workspace (_created_at,_updated_at,workspace_key) VALUES (1,1,?)",
                   (f.scope["workspace"],))


class OmpCommands:
    def __init__(self, proc, stream):
        self.proc, self.stream = proc, stream
        self.partial = b""

    def send(self, packet):
        self.proc.stdin.write((json.dumps(packet) + "\n").encode())
        self.proc.stdin.flush()

    def frames(self, code):
        deadline = monotonic() + 15
        while monotonic() < deadline:
            chunk = self.stream.readline(2**20)
            if not chunk:
                require(self.proc.poll() is None, f"{code}_host_exited")
                sleep(.025)
                continue
            line = self.partial + chunk
            require(len(line) < 2**20, "omp_command_frame_too_large")
            if not line.endswith(b"\n"):
                self.partial = line
                continue
            self.partial = b""
            try:
                frame = json.loads(line)
            except (UnicodeError, ValueError):
                continue  # Host diagnostics share the private fixture log.
            require(frame.get("type") != "extension_error", "omp_extension_error")
            yield frame
        raise AssertionError(code)

    def data(self, query):
        key = str(uuid4())
        self.send({"type": query, "id": key})
        for frame in self.frames(f"omp_{query}_missing"):
            if frame.get("type") == "response" and frame.get("id") == key:
                require(frame.get("success") and frame.get("command") == query, f"omp_{query}_failed")
                return frame["data"]

    def prompt(self, text, dialogs=(), *, agent=True, stage="agent_turn"):
        key = str(uuid4())
        self.send({"type": "prompt", "id": key, "message": text})
        accepted = False
        remaining = list(dialogs)
        notices = []
        for frame in self.frames(f"omp_{stage}_result_missing"):
            if frame.get("type") == "response" and frame.get("id") == key:
                require(frame.get("success") and frame.get("command") == "prompt", f"omp_{stage}_prompt_rejected")
                accepted = True
            elif frame.get("type") == "extension_ui_request":
                method = frame.get("method")
                if method == "notify":
                    notices.append((frame.get("notifyType"), frame.get("message")))
                if method in ("select", "input"):
                    require(remaining, "unexpected_omp_command_dialog")
                    expected_method, title, value = remaining.pop(0)
                    require((method, frame.get("title")) == (expected_method, title), "wrong_omp_dialog")
                    answer = value(frame) if callable(value) else value
                    response = {"value": answer} if answer is not None else {"cancelled": True}
                    self.send({"type": "extension_ui_response", "id": frame["id"], **response})
            elif frame.get("type") == "prompt_result" and frame.get("id") == key:
                status = frame.get("status")
                invoked = frame.get("agentInvoked")
                if not accepted:
                    failure = "result_before_acceptance"
                elif remaining:
                    failure = "dialog_missing"
                elif status != "completed":
                    failure = "terminal_status"
                elif invoked is not agent:
                    failure = "agent_invocation_mismatch"
                else:
                    return notices

                # Report only this invocation's state, never raw frames, prompts, or UI text.
                # A public command error in a native notice is not an observed Core response.
                ui_error = next((code for code in ("forbidden", "not_found", "stale_incarnation", "cursor_expired",
                    "mcp_invalid_response", "mcp_response_unavailable", "mcp_session_expired", "mcp_unavailable",
                    "mayhem_unavailable") if ("error", f"Mayhem: command failed ({code}).") in notices), None)
                raise AssertionError(
                    f"omp_{stage}_{failure}: matched_result_id=True accepted={accepted} "
                    f"dialogs_remaining={len(remaining)} status={status if status in ('completed', 'aborted', 'error') else 'unknown'} "
                    f"agent_invoked={invoked if type(invoked) is bool else 'unknown'} expected_agent={agent}"
                    + (f" ui_command_error={ui_error}" if ui_error else ""))

    def command(self, action="", dialogs=(), *, stage=None):
        return self.prompt(f"/mayhem {action}" if action else "/mayhem", dialogs,
                           agent=False, stage=stage or action or "menu")


@contextmanager
def host(f, model, *, role="omp", enabled=True):
    agent = f.omp_agent if role == "omp" and enabled else f.root / f"agent-{role}-{enabled}"
    agent.mkdir(mode=0o700, exist_ok=True)
    config = {"providers": {"scripted": {"baseUrl": model.base_url("omp"), "api": "openai-completions",
        "apiKey": "local-model-fixture", "models": [{"id": "probe", "name": "Probe", "reasoning": False,
            "input": ["text"], "contextWindow": 65536, "maxTokens": 1024}]}}}
    SHARED["write_private"](agent / "models.json", json.dumps(config))
    require(SHARED["owns_listener"](os.getpid(), model.port), "unowned_command_observer")
    home = Path(pwd.getpwuid(os.getuid()).pw_dir).resolve()
    policy = (
        "(version 1) (allow default) (deny file-write*) "
        f'(allow file-write* (subpath "{f.root}") (literal "/dev/null")) '
        f'(deny file-read-data (subpath {json.dumps(str(home))})) '
        f'(allow file-read-data (subpath {json.dumps(str(PACKAGE / "src"))}) '
        f'(subpath {json.dumps(str(PACKAGE / "node_modules"))})) '
        '(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.secd")) '
        '(deny network-outbound) '
        f'(allow network-outbound (remote ip "localhost:{model.port}"))'
    )
    env = f.environment("omp", {})
    env["PI_CODING_AGENT_DIR"] = str(agent)
    if enabled:
        env.update(MAYHEM_MCP_URL=f"http://127.0.0.1:{model.port}/mcp",
                   MAYHEM_BEARER_TOKEN_FILE=str(f.bearer_files[role]),
                   MAYHEM_WORKSPACE=f.scope["workspace"], MAYHEM_PROFILE=f.scope["profile"],
                   MAYHEM_INTRODUCTION=f"Fixture {role} host", MAYHEM_OMP_AUTO_POLL="1",
                   MAYHEM_OMP_START_TURN="0", MAYHEM_OMP_POLL_MS="150")
    log = f.root / f"omp-command-{role}-{enabled}.jsonl"
    with open(log, "xb", opener=SHARED["private_opener"]) as output:
        proc = subprocess.Popen([
            SHARED["SANDBOX"], "-p", policy, OMP, "--mode", "rpc", "--offline", "--no-prewalk", "--no-title", "--no-skills",
            "--no-rules", "--no-lsp", "--no-context-files", "--no-extensions", "--session-dir", f.omp_sessions,
            "--model", "scripted/probe", "-e", PACKAGE / "src/main.ts",
        ], cwd=f.work, env=env, stdin=subprocess.PIPE, stdout=output, stderr=subprocess.STDOUT, start_new_session=True)
    f.groups.append(proc)
    try:
        with log.open("rb") as stream:
            yield OmpCommands(proc, stream)
    finally:
        proc.stdin.close()
        try:
            proc.wait(timeout=4)
        except subprocess.TimeoutExpired:
            try:
                with suppress(ProcessLookupError):
                    os.killpg(proc.pid, signal.SIGKILL)
            finally:
                proc.wait(timeout=2)
        finally:
            f.groups.remove(proc)


def run():
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    f = SHARED["Fixture"](SimpleNamespace(port=port, mode="run"), {})
    with f.isolated():
        proc, log = f.spawn("omp", [OMP, "--version"])
        f.finish(proc, "omp_version")
        installed = log.read_text().strip()
        setup(f)
        peer = Direct(f, "Command peer selected")
        other = Direct(f, "Command peer not selected")
        target = peer.binding["session_id"]
        observer = Observer(f)
        with closing(sqlite3.connect(f.database.as_uri() + "?mode=ro", uri=True)) as db, \
                ModelWire(observer.relay, observer.record_provider) as model:
            def current(principal, incarnation):
                return db.execute("SELECT session_key FROM sessions WHERE principal=? AND incarnation=? AND status='ONLINE'",
                                  (principal, incarnation)).fetchone()

            def messages():
                return db.execute("SELECT count(*) FROM messages").fetchone()[0]

            recipient = ("select", "Mayhem: choose a recipient")
            composer = ("input", f"Mayhem: message to {target}")

            def select_peer(frame):
                labels = [label for label in frame["options"] if f". {target} · " in label]
                require(len(labels) == 1 and any(other.binding["session_id"] in label for label in frame["options"]),
                        "exact_distinct_addresses_not_offered")
                return labels[0]

            with host(f, model) as omp:
                native = omp.data("get_state")
                model.arm("omp")
                omp.prompt("Seed the synthetic session.")
                binding, = until(f, lambda: current("command-host", 1), "initial_command_binding_missing")
                total = messages()
                require(omp.command("send", [(*recipient, None)]) == [], "cancelled_selector_not_clean")
                require(omp.command("send", [(*recipient, select_peer), (*composer, None)]) == [],
                        "cancelled_composer_not_clean")
                require(messages() == total and not observer.events(host="omp", action="send"), "cancel_submitted_message")
                text = "Selected recipient fixture message."
                notices = omp.command("", [("select", "Mayhem", "Send a message"),
                                           (*recipient, select_peer), (*composer, text)])
                stored = observer.events(host="omp", action="send")
                require(len(stored) == 1 and messages() == total + 1, "unexpected_command_send_count")
                accepted = stored[0].fields["delivery_id"]
                require(notices == [("info", f"Mayhem: accepted for {target} · message_id={stored[0].fields['message_id']} · delivery_id={accepted}")],
                        "command_send_acceptance_missing")
                items = peer.call("mayhem_ops", "messages.read", {})["items"]
                received = [item for item in items if item.get("delivery_id") == accepted]
                require(len(received) == 1 and received[0].get("payload") == text
                        and received[0].get("message_id") == stored[0].fields["message_id"],
                        "selected_peer_did_not_observe_exact_delivery")
                require(other.call("mayhem_ops", "messages.read", {})["items"] == [], "unselected_peer_received_delivery")

                def ask(text):
                    request = peer.call("mayhem", "ask", {"recipient_session_id": binding, "text": text})["request_id"]
                    until(f, lambda: any(item.get("request_id") == request
                              for event in observer.events(host="omp", action="inbox")
                              for item in event.fields["items"]), "native_omp_did_not_poll_request")
                    return request

                def receipt(request):
                    return db.execute(
                        "SELECT d.delivery_key,d.receipt_history FROM deliveries d JOIN messages m ON m.id=d.ref_message_id "
                        "WHERE m.request_key=? AND d.stage='CONTEXT_ENQUEUED'", (request,)).fetchone()

                pending = ask("Pending fixture request.")
                model.arm("omp")
                omp.prompt("Admit the pending fixture request without answering.")
                until(f, lambda: receipt(pending), "pending_omp_receipt_missing")
                completed = ask("Completed fixture request.")
                reply = model.arm("omp", "reply", {"request_id": completed, "text": "Fixture response."})
                omp.prompt("Answer only the planned fixture request.")
                result = model.result("omp", reply)
                require(result and result.get("request_id") == completed and result.get("status") == "succeeded",
                        "omp_reply_tool_not_confirmed")
                until(f, lambda: receipt(completed), "completed_omp_receipt_missing")
                branch = omp.data("get_tree")["leafId"]
                state = omp.data("get_state")
                path = Path(state["sessionFile"])
                require(path.resolve().is_relative_to(f.omp_sessions), "omp_session_journal_outside_fixture")
                f.observe_omp_branch(path, state["sessionId"], branch, "mayhem.inbox")
                receipt_entries = {}
                for request in (pending, completed):
                    delivery, history_json = receipt(request)
                    ack, = json.loads(history_json)
                    proof = ack["evidence"]
                    require(ack["incarnation"] == 1 and proof["source"] == "omp_session_branch"
                            and proof["session_id"] == binding and proof["host_session_id"] == state["sessionId"]
                            and proof["delivery_id"] == delivery, "omp_receipt_not_linked_to_native_owner")
                    require(f.evidence.history.get(("omp", state["sessionId"], delivery))
                            == [(proof["entry_id"], {"branch_id": branch})], "wrong_persisted_omp_entry")
                    receipt_entries[request] = proof["entry_id"]

                def history(stage, *warnings):
                    text = "\n".join(["Mayhem: request history", *warnings,
                                      f"Pending: {pending} · accepted", f"Completed: {completed} · succeeded"])
                    require(omp.command("history", stage=stage) == [("warning" if warnings else "info", text)],
                            "wrong_command_history_statuses")

                history("history_before_reconnect")
                # Only this disposable host's index is unavailable; the Core still has both deliveries.
                index = f.omp_agent / "mayhem" / "request-history"
                index.rename(f.root / "saved-index")
                index.touch()
                require(omp.command("reconnect") == [("info", "Mayhem: reconnected.")], "reconnect_notification_missing")
                require(until(f, lambda: current("command-host", 2), "reconnected_binding_not_observed") == (binding,),
                        "reconnect_changed_logical_session")
                require(omp.data("get_state")["sessionId"] == native["sessionId"], "reconnect_changed_native_session")
                history("history_after_reconnect", "Local request index unavailable.",
                        "New request IDs could not be saved locally.")
                for request, status in ((pending, "accepted"), (completed, "succeeded")):
                    require(peer.call("mayhem", "status", {"request_id": request})["status"] == status,
                            "independent_request_status_differs")
                require(messages() == total + 3 and len(observer.events(host="omp", action="send")) == 1,
                        "reconnect_or_history_duplicated_send")
                require([event.incarnation for event in observer.events(host="omp", action="sessions.register")] == [1, 2],
                        "unexpected_reconnection_owner_count")
                until(f, lambda: sum(e.incarnation == 2 for e in observer.events(host="omp", action="inbox")) >= 3,
                      "resumed_owner_not_polling")
                inbox = [event.incarnation for event in observer.events(host="omp", action="inbox")]
                require(set(inbox) == {1, 2} and inbox == sorted(inbox), "old_receive_owner_survived")

            with host(f, model, enabled=False) as omp:
                missing = omp.command("send")
                require(len(missing) == 1 and missing[0][0] == "error" and "no active binding" in missing[0][1],
                        "binding_failure_not_displayed")
            with host(f, model, role="denied") as omp:
                omp.data("get_state")
                until(f, lambda: current("denied", 1), "denied_host_binding_missing")
                denied = omp.command("send", [(*recipient, select_peer), (*composer, "Rejected fixture message.")])
                require(len(denied) == 1 and denied[0][0] == "error" and "command failed" in denied[0][1],
                        "mcp_rejection_not_displayed")
                require(messages() == total + 3, "denied_send_wrote_message")
        print(json.dumps({"host": installed, "binding": binding, "incarnations": [1, 2],
                          "native_id": native["sessionId"],
                          "selected_peer": target, "delivery_id": accepted, "cancelled_writes": 0,
                          "history_before_and_after": {pending: "accepted", completed: "succeeded"},
                          "receipt_entries": receipt_entries, "resumed_poll_count": inbox.count(2),
                          "errors": [missing, denied], "successful_sends": 1}))


if __name__ == "__main__":
    run()
