"""Replay synthetic Mayhem events in isolated Pi and OMP terminal panes."""

import json
import os
import shlex
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from uuid import uuid4


PACKAGE = Path(__file__).resolve().parents[2]
STAMP = "2026-01-01T00:00:00Z"


def write_session(path):
    entries = [{"type": "session", "version": 3, "id": str(uuid4()), "timestamp": STAMP, "cwd": str(path.parent)}]

    def row(kind, **fields):
        entries.append({"type": kind, "id": f"{len(entries):08x}", "parentId": entries[-1].get("id")
                        if len(entries) > 1 else None, "timestamp": STAMP, **fields})

    row("message", message={"role": "user", "content": [{"type": "text", "text": "Fixture turn"}], "timestamp": 1})
    row("message", message={
        "role": "assistant", "provider": "scripted", "model": "probe", "api": "openai-completions",
        "content": [{"type": "toolCall", "id": "call_card", "name": "mayhem", "arguments": {
            "action": "send", "args": {"recipient_session_id": "ses_card_peer", "text": "Fixture outbound body"},
        }}],
        "usage": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0,
                  "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0}},
        "stopReason": "toolUse", "timestamp": 2,
    })
    receipt = {"message_id": "msg_card", "delivery_id": "dly_card"}
    row("message", message={
        "role": "toolResult", "toolName": "mayhem", "toolCallId": "call_card",
        "content": [{"type": "text", "text": json.dumps(receipt)}], "details": receipt,
        "isError": False, "timestamp": 3, "durationMs": 21,
    })
    row("custom_message", customType="mayhem.inbox", content="Envelope\nFixture received IPC", display=True,
        details={"deliveryId": "dly_ipc", "presentation": {"kind": "ipc", "turn": "receive"}})
    row("custom_message", customType="mayhem.inbox", content="Envelope\nFixture received RPC", display=True,
        details={"deliveryId": "dly_rpc", "presentation": {"kind": "rpc", "turn": "auto", "requestId": "req_card"}})
    path.write_text("\n".join(map(json.dumps, entries)) + "\n")


@unittest.skipUnless(all(shutil.which(tool) for tool in ("pi", "omp", "tmux", "bun")), "requires Pi, OMP, tmux and Bun")
class MayhemCardTerminalTest(unittest.TestCase):
    def test_send_and_receive_cards_are_visible_in_both_hosts(self):
        with tempfile.TemporaryDirectory(prefix="mayhem-cards-") as temp, socket.socket() as offline:
            root = Path(temp).resolve()
            offline.bind(("127.0.0.1", 0))
            endpoint = f"http://127.0.0.1:{offline.getsockname()[1]}"
            token = root / "fixture.bearer"
            token.write_text("fixture-token\n")
            token.chmod(0o600)
            subprocess.run(["bun", "scripts/build-local-bundle.ts", root / "bundle", token],
                           cwd=PACKAGE, check=True, capture_output=True, text=True, timeout=30)
            for host in ("pi", "omp"):
                with self.subTest(host=host):
                    self.check_terminal(host, root, endpoint, token)

    def check_terminal(self, host, root, endpoint, token):
        home = root / host
        agent = home / "agent"
        agent.mkdir(parents=True)
        session = home / "fixture.jsonl"
        write_session(session)
        model = {"baseUrl": endpoint + "/v1", "api": "openai-completions", "apiKey": "fixture",
                 "models": [{"id": "probe", "name": "Probe", "contextWindow": 65536, "maxTokens": 1024}]}
        (agent / "models.json").write_text(json.dumps({"providers": {"scripted": model}}))
        env = {
            "PATH": os.environ["PATH"], "HOME": str(home), "USERPROFILE": str(home), "TMPDIR": str(home),
            "XDG_CONFIG_HOME": str(home / "config"), "XDG_DATA_HOME": str(home / "data"),
            "XDG_CACHE_HOME": str(home / "cache"), "PI_CODING_AGENT_DIR": str(agent), "TERM": "xterm-256color",
            "MAYHEM_MCP_URL": endpoint + "/mcp", "MAYHEM_BEARER_TOKEN_FILE": str(token),
            "MAYHEM_WORKSPACE": "fixture", "MAYHEM_PROFILE": "cards",
            "MAYHEM_PI_AUTO_POLL": "0", "MAYHEM_OMP_AUTO_POLL": "0",
        }
        args = [shutil.which(host), "--offline", "--no-extensions", "--no-skills", "--no-context-files", "-e",
                root / "bundle/mayhem.mjs", "--session-dir", home, "--model", "scripted/probe"]
        args += ["--session" if host == "pi" else "--resume", session]
        tmux = ["tmux", "-S", root / f"{host}.sock", "-f", "/dev/null"]
        if Path("/usr/bin/sandbox-exec").exists():
            policy = ("(version 1) (allow default) "
                      f"(deny file-write*) (allow file-write* (subpath {json.dumps(str(root))}) (literal \"/dev/null\")) "
                      "(deny network-outbound (remote ip \"*:*\"))")
            args = ["/usr/bin/sandbox-exec", "-p", policy, *args]
        script = "exec " + shlex.join(map(str, args)) + f" 2>{shlex.quote(str(home / 'stderr'))}"
        subprocess.run([*tmux, "new-session", "-d", "-x", "118", "-y", "48", "-c", home, "sleep 30"],
                       env=env, check=True, capture_output=True, timeout=5)
        try:
            subprocess.run([*tmux, "set-option", "-w", "remain-on-exit", "on", ";", "respawn-pane", "-k", script],
                           env=env, check=True, capture_output=True, timeout=5)
            expected = ("Mayhem : Send", "To: ses_card_peer", "Fixture outbound body", "Output",
                        "Accepted by broker", "Delivery: dly_card", "Mayhem : Inbox · IPC Message",
                        "Fixture received IPC", "Receive only", "Mayhem : Inbox · RPC Ask",
                        "Request: req_card", "Fixture received RPC", "Auto turn requested")
            if host == "pi":
                expected += ("execute · 21 ms",)
            until = time.monotonic() + 12
            while time.monotonic() < until:
                screen = subprocess.check_output([*tmux, "capture-pane", "-p", "-S", "-80"], env=env, text=True)
                missing = [text for text in expected if text not in screen]
                if not missing:
                    self.assertNotIn('"message_id": "msg_card"', screen)
                    return
                time.sleep(.1)
            self.fail(f"{host}: missing {missing}\n{screen}\n{(home / 'stderr').read_text()}")
        finally:
            subprocess.run([*tmux, "send-keys", "C-d", "C-d"], env=env, check=False, capture_output=True, timeout=5)
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                state = subprocess.run([*tmux, "display-message", "-p", "#{pane_dead}"], env=env,
                                       capture_output=True, text=True, timeout=5)
                if state.returncode or state.stdout.strip() == "1":
                    break
                time.sleep(.05)
            subprocess.run([*tmux, "kill-server"], env=env, check=False, capture_output=True, timeout=5)


if __name__ == "__main__":
    unittest.main()
