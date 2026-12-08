"""Real installed Pi command drivers; no simulated extension context or UI.

CommandPiRpc.command returns the actual prompt response and frames observed during
that invocation. Its callback receives each dialog request and returns a string
or None to cancel. Notifications and other frames are retained as received.
Use wait_frame for later frames: response and UI ordering is not assumed. The
inherited rpc methods also retain frames they would otherwise discard.

headless_command runs Pi's JSON print mode with the same sandbox and provider.
Its stdout and stderr are raw: print mode has no RPC UI channel, and an empty
output is not evidence of any particular notification or command outcome.
"""

import json

from pi_native import PACKAGE, PROVIDER_KEY, SHARED, PiRpc, _close, _exited, _launch, require, until


class CommandPiRpc(PiRpc):
    def __init__(self, fixture, server, **options):
        self.frames = []
        self._dialog_handler = None
        super().__init__(fixture, server, **options)

    def _send(self, frame):
        self.proc.stdin.write(json.dumps(frame).encode() + b"\n")
        self.proc.stdin.flush()

    def _receive(self, match, code):
        def capture(frame):
            self.frames.append(frame)
            if (frame.get("type") == "extension_ui_request" and
                    frame.get("method") in ("select", "input") and self._dialog_handler is not None):
                self.respond(frame, self._dialog_handler(frame))
            return match(frame)
        return super()._receive(capture, code)

    def respond(self, request, value=None):
        """Respond to a real select/input request; None means cancellation."""
        require(request.get("type") == "extension_ui_request" and
                request.get("method") in ("select", "input"), "pi_not_dialog_request")
        require(value is None or isinstance(value, str), "pi_invalid_dialog_value")
        response = {"type": "extension_ui_response", "id": request["id"]}
        response.update({"cancelled": True} if value is None else {"value": value})
        self._send(response)

    def command(self, text, respond=None):
        """Send a slash prompt, service dialogs, return (response frame, new frames).

        The response's success and disposition describe RPC dispatch, not the
        command's business outcome. Inspect actual notify/error frames for that.
        A callback may also be used by wait_frame after this call returns.
        """
        require(isinstance(text, str) and text.startswith("/"), "pi_not_slash_command")
        self.sequence += 1
        key = str(self.sequence)
        start = len(self.frames)
        previous = self._dialog_handler
        self._dialog_handler = respond
        try:
            self._send({"type": "prompt", "id": key, "message": text})
            result = self._receive(lambda frame: frame.get("type") == "response" and
                                   frame.get("id") == key, "command")
        finally:
            self._dialog_handler = previous
        return result, self.frames[start:]

    def wait_frame(self, predicate, *, respond=None):
        """Wait for a subsequent real frame, retaining all intervening frames."""
        previous = self._dialog_handler
        self._dialog_handler = respond
        try:
            return self._receive(predicate, "command_frame")
        finally:
            self._dialog_handler = previous


def headless_command(fixture, server, text, *, mcp_port=None, auto_poll=False, start_turn=False):
    """Return (exit code, raw stdout, raw stderr) from installed Pi JSON print mode."""
    require(isinstance(text, str) and text.startswith("/"), "pi_not_slash_command")
    config = fixture.pi_agent / "models.json"
    provider = {"baseUrl": f"http://127.0.0.1:{server.server_port}/v1", "api": "openai-completions",
                "apiKey": PROVIDER_KEY, "models": [{"id": "probe", "name": "Probe", "contextWindow": 65536,
                                                    "maxTokens": 1024}]}
    data = json.dumps({"providers": {"scripted": provider}})
    if config.exists():
        require(config.read_text() == data, "pi_provider_changed")
    else:
        SHARED["write_private"](config, data)
    args = ["--mode", "json", "--print", "--offline", "--no-extensions", "-e", PACKAGE / "src/main.ts",
            "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes", "--no-mcp",
            "--no-builtin-tools", "--session-dir", fixture.pi_sessions,
            "--provider", "scripted", "--model", "probe", "--", text]
    proc, log = _launch(fixture, server, mcp_port, args, auto_poll=auto_poll, start_turn=start_turn)
    try:
        # Print mode reads piped input to EOF before dispatching an argv prompt.
        proc.stdin.close()
        until(fixture, lambda: _exited(proc), "pi_headless_timeout", timeout=20)
    finally:
        _close(fixture, proc, "pi_headless", False)
    stderr = log.with_name(log.name.replace("rpc-", "stderr-", 1).removesuffix(".jsonl"))
    return proc.returncode, log.read_text(), stderr.read_text()
