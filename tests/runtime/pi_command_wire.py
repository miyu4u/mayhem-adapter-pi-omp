"""Observe real Pi-to-Core traffic and supply one deterministic model tool call."""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import sys
from threading import Lock, Thread

from pi_native import PACKAGE, PROVIDER_KEY, require


@contextmanager
def command_wire(f):
    # TASK-44's relay verifies the real Core listener before forwarding credentials.
    observer_dir = PACKAGE.parent / "mayhem-core/tests/e2e"
    sys.path.insert(0, str(observer_dir))
    try:
        from host_roundtrip_observer import Observer
    finally:
        sys.path.pop(0)
    obs = Observer(f)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            s = self.server
            n = int(self.headers["Content-Length"])
            require(0 < n <= 2**20, "pi_command_frame_size")
            data = self.rfile.read(n)
            obj = json.loads(data)
            if self.path == "/mcp":
                args = obj.get("params", {}).get("arguments", {})
                action = args.get("action")
                generation = args.get("context", {}).get("incarnation")
                poll = action == "inbox"
                with s.lock:
                    if action:
                        s.calls.append((action, generation))
                    if action == "send" and s.reject_next_send:
                        s.reject_next_send = False
                        self.send_error(503)
                        return
                    if poll:
                        s.active[generation] = s.active.get(generation, 0) + 1
                        s.high[generation] = max(s.high.get(generation, 0), s.active[generation])
                original = self.rfile
                try:
                    self.rfile = io.BytesIO(data)
                    obs.relay(self)
                finally:
                    self.rfile = original
                    if poll:
                        with s.lock:
                            s.active[generation] -= 1
                return
            require(self.path == "/v1/chat/completions" and
                    self.headers.get("Authorization") == "Bearer " + PROVIDER_KEY and obj.get("stream") is True,
                    "unexpected_pi_provider_request")
            with s.lock:
                reply, s.reply_to = s.reply_to, None
                scripted, s.scripted = s.scripted, None
                s.provider_requests.append(obj)
                s.turns += 1
            delta = {"role": "assistant", "content": "Pi command fixture ready."}
            if reply:
                names = [t.get("function", {}).get("name") for t in obj.get("tools", [])]
                require("mayhem" in names, "missing_native_reply_tool")
                delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": "call_pi_command_reply",
                         "type": "function", "function": {"name": "mayhem", "arguments": json.dumps({
                             "action": "reply", "args": {"request_id": reply, "text": "Fixture answer"}})}}]}
            elif scripted:
                name, arguments = scripted
                require(name in [t.get("function", {}).get("name") for t in obj.get("tools", [])],
                        "missing_scripted_tool")
                delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": "call_pi_scripted",
                         "type": "function", "function": {"name": name, "arguments": json.dumps(arguments)}}]}
            def event(fragment, finish):
                packet = {"id": "pi-command-model", "object": "chat.completion.chunk", "created": 1,
                          "model": "probe", "choices": [{"index": 0, "delta": fragment, "finish_reason": finish}]}
                return "data: " + json.dumps(packet) + "\n\n"
            body = (event(delta, None) + event({}, "tool_calls" if reply or scripted else "stop") + "data: [DONE]\n\n").encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.lock = Lock()
        server.observer = obs
        server.active, server.high, server.calls = {}, {}, []
        server.reject_next_send = False
        server.turns, server.reply_to = 0, None
        server.scripted, server.provider_requests = None, []
        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": .05}, daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()
