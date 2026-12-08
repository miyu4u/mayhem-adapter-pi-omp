"""Real Pi/OMP long-poll integration against one disposable loopback Core."""
import json
import os
import select
import socket
import socketserver
import threading
import time
import unittest

import test_inbox_wait_native as native


class WireTap(socketserver.ThreadingTCPServer):
    """Transparent TCP relay: record request/first-response times, not credentials."""
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, port, listing=None):
        self.upstream = port
        self.listing = listing
        self.listing_calls = 0
        self.lock = threading.Lock()
        self.waits = []
        self.inboxes = []
        super().__init__(("127.0.0.1", 0), Relay)
        self.thread = threading.Thread(target=self.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.shutdown()
        self.server_close()
        self.thread.join()

    def snapshot(self):
        with self.lock:
            return [dict(event) for event in self.waits]

    def inbox_snapshot(self):
        with self.lock:
            return list(self.inboxes)


class Relay(socketserver.BaseRequestHandler):
    def handle(self):
        upstream = socket.create_connection(("127.0.0.1", self.server.upstream), timeout=5)
        upstream.settimeout(None)
        client = self.request
        pending = b""
        current = None
        try:
            while True:
                ready, _, _ = select.select([client, upstream], [], [], 15)
                if not ready:
                    break
                for source in ready:
                    data = source.recv(65536)
                    if not data:
                        return
                    if source is client:
                        pending += data
                        while b"\r\n\r\n" in pending:
                            head, body = pending.split(b"\r\n\r\n", 1)
                            lengths = [line.split(b":", 1)[1].strip() for line in head.split(b"\r\n")[1:]
                                       if line.lower().startswith(b"content-length:")]
                            length = int(lengths[0]) if lengths else 0
                            if len(body) < length:
                                break
                            pending = body[length:]
                            try:
                                request = json.loads(body[:length])
                                if request.get("method") == "tools/list" and self.server.listing:
                                    with self.server.lock:
                                        self.server.listing_calls += 1
                                    if self.server.listing == "denied":
                                        fields = {"error": {"code": -32601, "message": "Method not found"}}
                                    else:
                                        fields = {"result": {"tools": [{"name": "mayhem", "inputSchema": {
                                            "type": "object", "properties": {"action": {"type": "string"}}}}]}}
                                    response = json.dumps({"jsonrpc": "2.0", "id": request["id"], **fields}).encode()
                                    client.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                                                   b"Connection: close\r\nContent-Length: "
                                                   + str(len(response)).encode() + b"\r\n\r\n" + response)
                                    return
                                params = request.get("params", {})
                                arguments = params.get("arguments", {})
                                args = arguments.get("args", {})
                                if request.get("method") == "tools/call" and arguments.get("action") == "inbox":
                                    with self.server.lock:
                                        self.server.inboxes.append((time.monotonic(), dict(args)))
                                if (request.get("method") == "tools/call" and arguments.get("action") == "inbox"
                                        and args.get("wait_ms") == 2500):
                                    current = {"start": time.monotonic(), "response": None, "status": None, "closed": None}
                                    with self.server.lock:
                                        self.server.waits.append(current)
                            except (ValueError, AttributeError):
                                pass
                        upstream.sendall(data)
                    else:
                        if current is not None:
                            with self.server.lock:
                                if current["response"] is None:
                                    current["response"] = time.monotonic()
                                    current["status"] = data.split(b"\r\n", 1)[0].decode("ascii", "replace")
                            current = None
                        client.sendall(data)
        except (OSError, ValueError):
            pass
        finally:
            if current is not None:
                with self.server.lock:
                    current["closed"] = time.monotonic()
            upstream.close()


class InboxHostWaitTests(unittest.TestCase):
    def setUp(self):
        if not os.environ.get("MAYHEM_BIN_DIR") or os.environ.get("MAYHEM_TEST_REQUIRE_INBOX_WAIT") != "1":
            self.skipTest("set MAYHEM_BIN_DIR and MAYHEM_TEST_REQUIRE_INBOX_WAIT=1 for accepted native wait candidate")
        # Use the shared fixture without inheriting its test methods into discovery.
        self.fixture = native.InboxNativeTests(methodName="runTest")
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)

    def until(self, predicate, description, timeout=8):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            result = predicate()
            if result:
                return result
            time.sleep(.02)
        self.fail(description)

    def test_long_wait_manual_and_close(self):
        if os.environ.get("MAYHEM_TEST_HOST_OLD_CORE") == "1":
            self.skipTest("old Core fallback selected")
        fixture = self.fixture
        lab = fixture.lab
        for kind, alias in (("pi", "P1"), ("omp", "O2")):
            with self.subTest(host=kind):
                tap = WireTap(int(lab.url.rsplit(":", 1)[1]))
                self.addCleanup(tap.close)
                env = fixture.environment(alias)
                env["MAYHEM_MCP_URL"] = f"http://127.0.0.1:{tap.server_address[1]}/mcp"
                prefix = f"MAYHEM_{kind.upper()}_"
                env.update({prefix + "POLL_MODE": "long", prefix + "POLL_WAIT_MS": "2500",
                            prefix + "SINGLE_CORE": "1", prefix + "PROXY_IDLE_MS": "10000",
                            prefix + "POLL_JITTER_PERCENT": "0"})
                host = native.PiOmpHost(kind, alias, lab.cwds[alias], lab.homes[alias] / "long-wait", env)
                self.addCleanup(host.close)
                host.start()
                def parked_wait():
                    events = tap.snapshot()
                    return next((i + 1 for i, e in enumerate(events)
                                 if e["response"] is None and e["closed"] is None
                                 and fixture.waiter_count() == 1), None)
                index = self.until(parked_wait, "native request never parked") - 1
                def completed_wait():
                    event = tap.snapshot()[index]
                    return event if event["response"] is not None else None
                event = self.until(completed_wait, "parked native request did not complete", 8)
                self.assertGreaterEqual(event["response"] - event["start"], 2.4)
                self.assertTrue(event["status"].startswith("HTTP/1.1 200 "), event)
                # A separate live native request must occupy the broker admission slot.
                self.until(lambda: fixture.waiter_count() == 1, "native request never parked")
                before = len(tap.snapshot())
                start = time.monotonic()
                result = host.call("inbox", {})
                elapsed = time.monotonic() - start
                self.assertNotIn("code", result, result)
                self.assertEqual(result["items"], [])
                self.assertLess(elapsed, 2, (kind, elapsed))
                # The parked call must have disconnected, not merely expired normally.
                self.until(lambda: any(e["closed"] is not None and e["response"] is None
                                       for e in tap.snapshot()[:before]), "manual inbox did not cancel native wait")
                self.until(lambda: fixture.waiter_count() == 1, "native auto wait did not restart")
                host.close()
                fixture.await_count(0)
                print(f"native={kind} wire_wait_seconds={event['response'] - event['start']:.3f} manual_seconds={elapsed:.3f} close_waiters=0", flush=True)

    def test_missing_or_denied_inbox_wait_capability_falls_back(self):
        for listing in ("legacy", "denied"):
            self.check_fallback(listing)

    def test_old_core_long_configuration_falls_back(self):
        if os.environ.get("MAYHEM_TEST_HOST_OLD_CORE") != "1":
            self.skipTest("set MAYHEM_TEST_HOST_OLD_CORE=1 for old Core fallback")
        self.check_fallback(None)

    def check_fallback(self, listing):
        fixture = self.fixture
        lab = fixture.lab
        for kind, alias in (("pi", "P1"), ("omp", "O2")):
            with self.subTest(host=kind, listing=listing):
                tap = WireTap(int(lab.url.rsplit(":", 1)[1]), listing=listing)
                self.addCleanup(tap.close)
                env = fixture.environment(alias)
                env["MAYHEM_MCP_URL"] = f"http://127.0.0.1:{tap.server_address[1]}/mcp"
                prefix = f"MAYHEM_{kind.upper()}_"
                env.update({prefix + "POLL_MODE": "long", prefix + "POLL_WAIT_MS": "2500",
                            prefix + "SINGLE_CORE": "1", prefix + "PROXY_IDLE_MS": "10000",
                            prefix + "POLL_JITTER_PERCENT": "0"})
                host = native.PiOmpHost(kind, alias, lab.cwds[alias], lab.homes[alias] / f"fall-back-{listing or 'actual-old'}", env)
                self.addCleanup(host.close)
                host.start()
                calls = self.until(lambda: (calls if len(calls := tap.inbox_snapshot()) >= 3 else None),
                                   "the fallback did not issue repeated automatic inbox calls", 15)
                self.assertTrue(all(args == {} for _, args in calls), calls)
                self.assertFalse(tap.snapshot())
                if listing:
                    self.assertEqual(tap.listing_calls, 1)
                host.close()
                calls = tap.inbox_snapshot()
                self.assertTrue(all("wait_ms" not in args for _, args in calls), calls)
                print(f"native={kind} listing={listing or 'actual-old'} auto_intervals={[round(calls[i + 1][0] - calls[i][0], 3) for i in range(2)]}", flush=True)


if __name__ == "__main__":
    unittest.main()
