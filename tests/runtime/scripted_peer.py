"""A numeric-loopback MCP peer and deterministic SSE responder, not a broker."""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import secrets
from threading import Thread

from omp_native import SHARED, require


PUBLIC_SESSION = "session-probe"
EXPLICIT = "delivery-explicit"
CALL_ID = "call_explicit_inbox"
ACTIONS = {"list", "list-cwd", "list-machine", "send", "ask", "inbox", "reply", "status"}


def action_values(schema):
    """Read action discriminator values, including action-specific union branches."""
    if not isinstance(schema, dict):
        return set()
    action = schema.get("properties", {}).get("action", {})
    values = set(action.get("enum", []))
    if "const" in action:
        values.add(action["const"])
    for branch in action.get("anyOf", []) + action.get("oneOf", []):
        values.update(branch.get("enum", []))
        if "const" in branch:
            values.add(branch["const"])
    for key in ("oneOf", "anyOf", "allOf"):
        for child in schema.get(key, []):
            values.update(action_values(child))
    return values


class Peer(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        try:
            self.connection.settimeout(2)
            size = int(self.headers.get("Content-Length", "0"))
            require(0 < size <= 2**20, "unexpected_request_size")
            payload = json.loads(self.rfile.read(size))
            if self.path == "/v1/chat/completions":
                require(not self.headers.get("Authorization"), "unexpected_provider_credential")
                self.provider(payload)
            else:
                require(self.path == "/mcp", "unexpected_loopback_path")
                require(self.headers.get("Authorization") == "Bearer " + self.server.token,
                        "incorrect_mcp_auth")
                self.mcp(payload)
        except (BrokenPipeError, ConnectionResetError):
            # A poll may be cancelled as the native session shuts down.
            return
        except Exception:
            self.server.failed = True
            self.send_error(400)

    def send_body(self, body, media_type):
        self.send_response(200)
        self.send_header("Content-Type", media_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def provider(self, request):
        s = self.server
        require(request.get("model") == "probe" and request.get("stream") is True, "unexpected_model")
        tools = [t["function"] for t in request.get("tools", []) if t.get("type") == "function"]
        names = [t["name"] for t in tools]
        messages = request["messages"]
        wire = json.dumps(messages)
        require(all(secret not in wire for secret in s.private_values), "private_state_on_provider_wire")
        watched = getattr(s, "watched_text", None)
        copies = wire.count(watched) if watched else 0
        tool_result = any(m.get("role") == "tool" and m.get("tool_call_id") == CALL_ID
                          and EXPLICIT in json.dumps(m.get("content")) for m in messages)
        # OMP also sends short single-user model compatibility probes. A
        # probe has neither a conversation seed nor tools. Never let it
        # consume a scripted tool call or count as a conversational turn.
        auxiliary = (len(messages) == 1 and messages[0].get("role") == "user" and
                     not names and not copies and "smoke-seed" not in wire)
        call = not auxiliary and s.emit_tool
        if auxiliary:
            s.auxiliary += 1
        else:
            if watched:
                labeled = "One-way message from a Mayhem peer:\n" + watched
                s.watched_inputs.append((copies, json.dumps(labeled)[1:-1] in wire))
            if not s.requests:
                s.first_mayhem_schemas = {t["name"]: t["parameters"] for t in tools
                                          if t["name"] in ("mayhem", "mayhem_ops", "mayhem_topics")}
            s.requests.append((names, next((action_values(t["parameters"]) for t in tools
                                            if t["name"] == "mayhem"), set()), tool_result,
                               "idle-policy-payload" in wire))
            s.emit_tool = False
        held = getattr(s, "held_turn", None)
        if not auxiliary and held is not None:
            s.held_turn = None
            arrived, release = held
            arrived.set()
            require(release.wait(12), "provider_turn_not_released")
        completion_tool = getattr(s, "completion_tool", None)
        tool = completion_tool(messages, names) if completion_tool and not auxiliary else None
        if tool:
            name, arguments = tool
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": f"fixture-scripted-{name}",
                     "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)}}]}
        elif call:
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": CALL_ID, "type": "function",
                     "function": {"name": "mayhem", "arguments": json.dumps(
                        {"action": "inbox", "args": {"cursor": "explicit-probe"}})}}]}
        else:
            delta = {"role": "assistant", "content": "Scripted completion."}
        def event(fragment, finish):
            obj = {"id": "probe-completion", "created": 1, "model": "probe", "object": "chat.completion.chunk",
                   "choices": [{"index": 0, "delta": fragment, "finish_reason": finish}]}
            return "data: " + json.dumps(obj) + "\n\n"
        body = event(delta, None) + event({}, "tool_calls" if call or tool else "stop") + "data: [DONE]\n\n"
        self.send_body(body.encode(), "text/event-stream")

    def mcp(self, request):
        s = self.server
        method = request["method"]
        if method == "notifications/initialized":
            self.send_response(202)
            self.end_headers()
            return
        if method == "initialize":
            result = {"protocolVersion": request["params"]["protocolVersion"], "capabilities": {"tools": {}},
                      "serverInfo": {"name": "scripted", "version": "1"}}
        else:
            require(method == "tools/call", "unexpected_mcp_method")
            params = request["params"]
            args = params["arguments"]["args"]
            ctx = params["arguments"]["context"]
            action = params["arguments"]["action"]
            require(ctx.get("scope") == s.fixture.scope, "incorrect_scope")
            if action == "sessions.register":
                require(params["name"] == "mayhem_ops" and args.get("host_kind") == "omp"
                        and "messages.receipt.context_enqueued" in args.get("capabilities", []),
                        "incorrect_registration")
                if s.incarnation:
                    require(args.get("resume_session_id") == PUBLIC_SESSION and
                            args.get("resume_secret") == s.secret, "missing_resume_authority")
                else:
                    require(args.get("introduction") == SHARED["INTRODUCTIONS"]["omp"], "missing_introduction")
                s.incarnation += 1
                s.secret = secrets.token_hex(32)
                s.private_values.append(s.secret)
                data = {"session_id": PUBLIC_SESSION, "incarnation": s.incarnation, "resume_secret": s.secret}
            else:
                require(ctx.get("session_id") == PUBLIC_SESSION and ctx.get("incarnation") == s.incarnation,
                        "incorrect_binding")
                if action in ("messages.read", "inbox"):
                    explicit = args.get("cursor") == "explicit-probe"
                    delivery = EXPLICIT if explicit else s.offer
                    s.polls.append((s.incarnation, delivery, explicit))
                    items = ([{"delivery_id": delivery, "message_id": "message-" + delivery,
                               "recipient_session_id": PUBLIC_SESSION, "resume_secret": s.secret,
                               "payload_type": "text", "payload": "idle-policy-payload" if delivery == "delivery-idle"
                               else "scripted inbox body"}] if delivery else [])
                    if explicit and hasattr(s, "manual_items"):
                        items = s.manual_items
                    data = {"items": items, "has_more": False, "next_cursor": None}
                elif action == "messages.ack":
                    require(params["name"] == "mayhem_ops", "incorrect_ack_tool")
                    receipt = (s.incarnation, args["delivery_id"], args["stage"], args["evidence"])
                    s.attempts.append(receipt)
                    if s.lose_ack_in == s.incarnation:
                        self.close_connection = True
                        return
                    s.acks.append(receipt)
                    data = {"delivery_id": args["delivery_id"], "stage": args["stage"], "last_receipt_at": 1}
                else:
                    require(action in ("sessions.close", "sessions.heartbeat"), "unexpected_mcp_action")
                    data = {}
            result = {"isError": False, "structuredContent": data}
        self.send_body(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}).encode(),
                       "application/json")


@contextmanager
def peer(fixture, *, completion_tool=None):
    with ThreadingHTTPServer(("127.0.0.1", 0), Peer) as server:
        server.fixture = fixture
        server.completion_tool = completion_tool
        server.token = fixture.bearer_files["omp"].read_text().strip()
        server.incarnation = 0
        server.auxiliary = 0
        server.secret = secrets.token_urlsafe(24)
        server.private_values = [server.token]
        server.failed = server.emit_tool = False
        server.offer = None
        server.requests, server.polls, server.attempts, server.acks = [], [], [], []
        server.lose_ack_in = None
        config = {"providers": {"scripted": {"baseUrl": f"http://127.0.0.1:{server.server_port}/v1",
                  "api": "openai-completions", "auth": "none", "models": [{"id": "probe", "name": "Probe",
                  "contextWindow": 65536, "maxTokens": 1024}]}}}
        SHARED["write_private"](fixture.omp_agent / "models.yml", json.dumps(config))
        worker = Thread(target=lambda: server.serve_forever(poll_interval=.025), daemon=True)
        worker.start()
        try:
            yield server
            require(not server.failed, "scripted_peer_rejected_request")
        finally:
            server.shutdown()
            worker.join(timeout=1)
