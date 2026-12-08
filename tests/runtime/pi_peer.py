"""Loopback-only scripted Pi provider and fault-injectable MCP peer. Not Core."""

from contextlib import contextmanager
from http.server import ThreadingHTTPServer
import json
import secrets
from threading import Event, Thread

from pi_native import DELIVERY_TYPE, INTRODUCTION, PROVIDER_KEY, native_branch, require
from scripted_peer import EXPLICIT, Peer


class PiPeer(Peer):
    def do_POST(self):
        s = self.server
        try:
            self.connection.settimeout(2)
            size = int(self.headers.get("Content-Length", "0"))
            require(0 < size <= 2**20, "pi_request_size")
            payload = json.loads(self.rfile.read(size))
            if self.path == "/v1/chat/completions":
                require(self.headers.get("Authorization") == f"Bearer {PROVIDER_KEY}", "pi_provider_credential")
                self.provider(payload)
            else:
                require(self.path == "/mcp" and self.headers.get("Authorization") == f"Bearer {s.token}",
                        "pi_mcp_request_rejected")
                s.mcp_requests += 1
                self.mcp(payload)
        except (ConnectionResetError, BrokenPipeError):
            return
        except Exception:
            s.failed = True
            self.send_error(400)

    def mcp(self, request):
        s = self.server
        transport = self.headers.get("MCP-Session-Id")
        method = request["method"]
        if method == "initialize":
            require(not transport, "unexpected_existing_transport")
            transport = secrets.token_hex(12)
            s.transports.add(transport)
            result = {"protocolVersion": request["params"]["protocolVersion"], "capabilities": {"tools": {}},
                      "serverInfo": {"name": "pi-fixture", "version": "1"}}
        elif transport not in s.transports:
            self.send_error(404)
            return
        elif method == "notifications/initialized":
            self.send_response(202)
            self.end_headers()
            return
        else:
            require(method == "tools/call", "unexpected_pi_mcp_method")
            params = request["params"]
            action = params["arguments"]["action"]
            args, ctx = params["arguments"]["args"], params["arguments"]["context"]
            require(ctx.get("scope") == s.fixture.scope, "wrong_pi_scope")
            if action == "sessions.register":
                require(params["name"] == "mayhem_ops" and args["host_kind"] == "pi" and
                        "messages.receipt.context_enqueued" in args["capabilities"], "wrong_pi_registration")
                if "resume_session_id" in args:
                    sid = args["resume_session_id"]
                    inc, secret = s.sessions[sid]
                    require(args["resume_secret"] == secret, "wrong_pi_resume_proof")
                else:
                    require(args["introduction"] == INTRODUCTION and "resume_secret" not in args,
                            "wrong_pi_introduction")
                    sid, inc = f"pi-recipient-{len(s.sessions) + 1}", 0
                binding = (sid, inc + 1)
                secret = secrets.token_hex(32)
                s.sessions[sid] = (inc + 1, secret)
                s.private_values.append(secret)
                s.registrations.append(binding)
                data = {"session_id": sid, "incarnation": inc + 1, "resume_secret": secret}
            else:
                binding = (ctx["session_id"], ctx["incarnation"])
                require(binding == s.registrations[-1], "request_from_inactive_pi_owner")
                sid, _ = binding
                explicit = args.get("cursor") == "explicit-probe"
                if action == "inbox":
                    require(params["name"] == "mayhem", "wrong_pi_read_tool")
                    delivery = EXPLICIT if explicit else s.offer.get(sid)
                    s.polls.append((binding, delivery, explicit, transport))
                    if delivery == s.held_delivery and delivery:
                        s.read_held.set()
                        require(s.release_read.wait(4), "pi_switch_did_not_release_read")
                    items = [{"message_id": "message-" + delivery, "delivery_id": delivery,
                              "payload_type": "text", "payload": f"pi payload: {delivery}",
                              "recipient_session_id": sid, "resume_secret": s.sessions[sid][1]}] if delivery else []
                    if explicit and hasattr(s, "manual_items"):
                        items = s.manual_items
                    data = {"items": items, "has_more": False, "next_cursor": None}
                elif action == "messages.ack":
                    require(params["name"] == "mayhem_ops", "wrong_pi_ack_tool")
                    delivery = args["delivery_id"]
                    proof = args["evidence"]
                    s.attempts.append((binding, delivery, args["stage"], proof, transport))
                    # Check the actual receiver's file *when the request arrives*.
                    # Reading it only after Pi settles could accept a premature ACK.
                    native, path = s.receiver_files[sid]
                    branch = native_branch(s.fixture, path, native, proof["branch_id"])
                    ids = [r["id"] for r in branch if r["type"] == "custom_message"
                           and r.get("customType") == DELIVERY_TYPE and r.get("details", {}).get("sessionId") == sid
                           and r["details"].get("nativeSessionId") == native and r["details"].get("deliveryId") == delivery]
                    require(ids == [proof["entry_id"]] and proof["host_session_id"] == native and
                            proof["session_id"] == sid and proof["delivery_id"] == delivery and
                            proof["source"] == "pi_session_branch" and args["stage"] == "context_enqueued",
                            "pi_ack_not_durable_on_arrival")
                    if s.lose_ack_in == binding[1]:
                        self.close_connection = True
                        return
                    data = {"delivery_id": delivery, "stage": args["stage"], "last_receipt_at": 1}
                else:
                    require(action in ("sessions.heartbeat", "sessions.close"), "unexpected_pi_mcp_action")
                    delivery, data = None, {}

                if (action, delivery) in s.expire:
                    s.expire.remove((action, delivery))
                    s.transports.remove(transport)
                    s.expirations.append((binding, action, delivery, transport))
                    self.send_error(404)
                    return
                if action == "messages.ack":
                    s.acks.append((binding, delivery, args["stage"], args["evidence"], transport))
            result = {"isError": False, "structuredContent": data}
        body = json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("MCP-Session-Id", transport)
        self.end_headers()
        self.wfile.write(body)


@contextmanager
def peer(fixture):
    with ThreadingHTTPServer(("127.0.0.1", 0), PiPeer) as server:
        server.fixture = fixture
        server.token = fixture.bearer_files["pi"].read_text().strip()
        server.private_values = [server.token]
        server.failed = server.emit_tool = False
        server.mcp_requests = server.auxiliary = 0
        server.requests, server.registrations, server.polls, server.acks = [], [], [], []
        server.attempts, server.expirations = [], []
        server.lose_ack_in = None
        server.transports, server.expire = set(), set()
        server.sessions, server.offer, server.receiver_files = {}, {}, {}
        server.held_delivery = None
        server.read_held, server.release_read = Event(), Event()
        worker = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.025}, daemon=True)
        worker.start()
        try:
            yield server
            require(not server.failed, "pi_scripted_peer_rejected_request")
        finally:
            server.release_read.set()
            server.shutdown()
            worker.join(timeout=1)
