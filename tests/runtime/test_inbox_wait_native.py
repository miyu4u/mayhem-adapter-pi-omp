"""Isolated native inbox compatibility checks; requires MAYHEM_BIN_DIR.

Set MAYHEM_TEST_REQUIRE_INBOX_WAIT=1 when checking a candidate that must
advertise long waits. An old Core rejection is not evidence of cancellation.
"""
import http.client
import json
import os
import sys
import time
import unittest
from contextlib import ExitStack, closing
from importlib import import_module
from pathlib import Path
from urllib.parse import urlencode, urlsplit

from omp_native import PACKAGE

sys.path.insert(0, str(PACKAGE.parent / "mayhem-core/tests/e2e"))
_client = import_module("six_broker_client")
VERSION, Wire = _client.VERSION, _client.Wire
Lab = import_module("six_lab").Lab
PiOmpHost = import_module("six_pi_omp").NativeHost
HermesHost = import_module("six_hermes").NativeHost
open_stdio = import_module("six_stdio").open_stdio


class InboxNativeTests(unittest.TestCase):
    def setUp(self):
        if not os.environ.get("MAYHEM_BIN_DIR"):
            self.skipTest("set MAYHEM_BIN_DIR to isolated Core, migrations and stdio binaries")
        self.lab = Lab(110)
        self.addCleanup(self.lab.resources.close)
        if os.environ.get("MAYHEM_TEST_HOST_OLD_CORE") == "1":
            self.lab._broker(legacy_inbox=True)
        else:
            self.lab._broker(poll_admission=True)
        self.scope = {"workspace": self.lab.workspace, "profile": self.lab.profile}

    def environment(self, alias):
        return {"MAYHEM_MCP_URL": self.lab.url + "/mcp", "MAYHEM_WORKSPACE": self.lab.workspace,
                "MAYHEM_PROFILE": self.lab.profile, "MAYHEM_BEARER_TOKEN_FILE": self.lab.token_files[alias],
                "MAYHEM_INTRODUCTION": alias}

    def waiter_count(self):
        port = urlsplit(self.lab.url).port
        headers = {"Authorization": "Bearer " + self.lab.token_files["catalog"].read_text().strip()}
        with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=2)) as connection:
            connection.request("GET", "/ops/status?" + urlencode(self.scope), headers=headers)
            with closing(connection.getresponse()) as response:
                self.assertEqual(response.status, 200)
                admission = json.load(response)["polling"]["admission"]
        self.assertTrue(admission["enabled"])
        return admission["waiters"]

    def await_count(self, expected):
        deadline = time.monotonic() + 2
        while self.waiter_count() != expected:
            self.assertLess(time.monotonic(), deadline, f"did not observe {expected} waiters")
            time.sleep(.02)

    def test_disconnect_releases_long_wait(self):
        if os.environ.get("MAYHEM_TEST_REQUIRE_INBOX_WAIT") != "1":
            self.skipTest("requires a candidate Core advertising inbox.wait_ms")
        lab = self.lab
        wire = Wire(lab.url, lab.token_files["P1"], "wait-disconnect")
        reg = wire.invoke("sessions.register", {"host_kind": "operator", "introduction": "wait fixture",
                          "capabilities": []}, {"scope": self.scope})
        ctx = {"scope": self.scope, "session_id": reg["session_id"], "incarnation": reg["incarnation"]}
        params = {"name": "mayhem", "arguments": {"action": "inbox", "args": {"wait_ms": 10000}, "context": ctx}}
        self.await_count(0)
        sock = http.client.HTTPConnection("127.0.0.1", wire.port, timeout=3)
        try:
            headers = {"Authorization": "Bearer " + wire.token, "Content-Type": "application/json",
                       "Accept": "application/json, text/event-stream", "MCP-Protocol-Version": VERSION}
            if wire.session:
                headers["MCP-Session-Id"] = wire.session
            sock.request("POST", "/mcp", json.dumps({"jsonrpc": "2.0", "id": wire.sequence + 1,
                         "method": "tools/call", "params": params}), headers=headers)
            self.await_count(1)
        finally:
            sock.close()
        self.await_count(0)
        self.assertEqual(wire.invoke("inbox", {}, ctx)["items"], [])
        wire.invoke("sessions.close", {}, ctx)

    def test_native_immediate_empty_inbox(self):
        with ExitStack() as stack:
            for kind, alias, cls in (("pi", "P1", PiOmpHost), ("omp", "O2", PiOmpHost),
                                     ("hermes", "H1", HermesHost)):
                with self.subTest(host=kind):
                    host = cls(kind, alias, self.lab.cwds[alias], self.lab.homes[alias] / "wait-native",
                               self.environment(alias))
                    stack.callback(host.close)
                    host.start()
                    start = time.monotonic()
                    result = host.call("inbox", {})
                    elapsed = time.monotonic() - start
                    self.assertNotIn("code", result, result)
                    self.assertEqual(result["items"], [])
                    self.assertLess(elapsed, 10, (kind, elapsed))
                    print(f"native={kind} immediate_seconds={elapsed:.3f} result_keys={sorted(result)}", flush=True)

    def test_direct_http_and_stdio_immediate_and_wait_argument(self):
        lab = self.lab
        wire = Wire(lab.url, lab.token_files["P1"], "inbox-wait-http")
        registered = wire.invoke("sessions.register", {"host_kind": "operator", "capabilities": [], "introduction": "wait HTTP fixture",
                                 "presence_ttl_ms": 300000}, {"scope": self.scope})
        context = {"scope": self.scope, "session_id": registered["session_id"], "incarnation": registered["incarnation"]}
        with open_stdio(lab.stdio_bin, lab.cwds["O2"], lab.url + "/mcp", Path(lab.token_files["O2"])) as stdio:
            reg = stdio.tool("mayhem_ops", "sessions.register", {"host_kind": "operator", "capabilities": [],
                             "introduction": "wait stdio fixture", "presence_ttl_ms": 300000}, {"scope": self.scope})
            sc = {"scope": self.scope, "session_id": reg["session_id"], "incarnation": reg["incarnation"]}
            def stdio_call(args):
                result = stdio.rpc("tools/call", {"name": "mayhem",
                                   "arguments": {"action": "inbox", "args": args, "context": sc}})
                return result.get("structuredContent"), result.get("isError", False)

            for name, call, catalog in (
                ("http", lambda args: (wire.invoke("inbox", args, context), None), wire.request("tools/list", {})),
                ("stdio", stdio_call, stdio.rpc("tools/list", {})),
            ):
                with self.subTest(transport=name):
                    mayhem, = (tool for tool in catalog["tools"] if tool["name"] == "mayhem")
                    inbox, = (v["properties"]["args"] for v in mayhem["inputSchema"]["oneOf"]
                              if v["properties"]["action"].get("const") == "inbox")
                    advertised = "wait_ms" in inbox["properties"]
                    if os.environ.get("MAYHEM_TEST_REQUIRE_INBOX_WAIT") == "1":
                        self.assertTrue(advertised, f"{name}: Core did not advertise inbox.wait_ms")
                    start = time.monotonic()
                    page, is_error = call({})
                    elapsed = time.monotonic() - start
                    self.assertFalse(is_error)
                    self.assertNotIn("code", page, page)
                    self.assertEqual(page["items"], [])
                    self.assertLess(elapsed, 2, (name, elapsed))
                    print(f"transport={name} immediate_seconds={elapsed:.3f} result_keys={sorted(page)}", flush=True)
                    start = time.monotonic()
                    rejected, is_error = call({"wait_ms": 2500})
                    elapsed = time.monotonic() - start
                    print(f"transport={name} wait_ms=2500 seconds={elapsed:.3f} is_error={is_error} result={rejected}", flush=True)
                    if not advertised:
                        self.assertEqual(rejected.get("code"), "invalid_input")
                        self.assertLess(elapsed, 2)
                        print(f"transport={name} inbox_wait=unsupported", flush=True)
                    else:
                        self.assertFalse(is_error)
                        self.assertEqual(rejected["items"], [])
                        self.assertGreaterEqual(elapsed, 2.5)
                        self.assertLess(elapsed, 8)
                        print(f"transport={name} inbox_wait=expired", flush=True)
            if advertised:
                stdio.request_id += 1
                wait_id = stdio.request_id
                stdio._write({"id": wait_id, "method": "tools/call", "params": {"name": "mayhem",
                              "arguments": {"action": "inbox", "args": {"wait_ms": 10000}, "context": sc}}})
                self.await_count(1)
                stdio._write({"method": "notifications/cancelled", "params": {"requestId": wait_id}})
                self.await_count(0)
                self.assertEqual(stdio.tool("mayhem", "inbox", {}, sc)["items"], [])
            stdio.tool("mayhem_ops", "sessions.close", {}, sc)
            stdio.eof()
        wire.invoke("sessions.close", {}, context)

if __name__ == "__main__":
    unittest.main(verbosity=2)
