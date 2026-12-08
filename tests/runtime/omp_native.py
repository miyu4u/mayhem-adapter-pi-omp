"""Bounded installed-OMP harness. No production profile, provider, or Core."""

import json
import os
from pathlib import Path
import pwd
import runpy
import subprocess
import time


PACKAGE = Path(__file__).resolve().parents[2]
PRODUCT_FIXTURE = PACKAGE.parent / "mayhem-server/app/tests/e2e/verify-host-roundtrip.py"
SHARED = runpy.run_path(os.getenv(
    "MAYHEM_TEST_HOST_FIXTURE", str(PRODUCT_FIXTURE),
))
OMP = Path("/opt/homebrew/bin/omp").resolve()


def require(condition, code):
    if not condition:
        raise AssertionError(code)


def until(fixture, predicate, code, timeout=8):
    deadline = time.monotonic() + timeout
    while True:
        fixture.check_interruption()
        result = predicate()
        if result:
            return result
        require(time.monotonic() < deadline, code)
        time.sleep(.025)


def observe(fixture, path, session, tip, delivery):
    """Pass unmodified native history and the actual RPC leaf to the shared observer."""
    require(path.resolve().is_relative_to(fixture.omp_sessions), "native_history_outside_fixture")
    fixture.observe_omp_branch(path, session, tip, "mayhem.inbox")
    return fixture.evidence.history.get(("omp", session, delivery), [])


class OmpRpc:
    def __init__(self, fixture, server, *, resume=None, start_turn=False, auto_poll=True, mcp_port=None,
                 introduction: str | None = SHARED["INTRODUCTIONS"]["omp"], extension=PACKAGE / "src/main.ts"):
        self.fixture = fixture
        self.sequence = 0
        self.partial = b""
        mcp_port = mcp_port or server.server_port
        url = f"http://127.0.0.1:{mcp_port}"
        if mcp_port != server.server_port:
            require(any(p.poll() is None and SHARED["owns_listener"](p.pid, mcp_port)
                        for p in fixture.groups), "omp_core_listener_not_owned")
        args = [OMP, "--mode", "rpc", "--no-ui", "--offline", "--no-prewalk", "--no-title",
                "--no-skills", "--no-rules", "--no-context-files", "--no-lsp", "--no-extensions",
                "--session-dir", fixture.omp_sessions, "--model", "scripted/probe", "-e", extension]
        if resume:
            require(resume.resolve().is_relative_to(fixture.omp_sessions), "resume_path_outside_fixture")
            args += ["--resume", resume]
        env = fixture.environment("omp", {
            "NODE_PATH": str(PACKAGE / "node_modules"),
            "MAYHEM_MCP_URL": url + "/mcp", "MAYHEM_BEARER_TOKEN_FILE": str(fixture.bearer_files["omp"]),
            "MAYHEM_WORKSPACE": fixture.scope["workspace"], "MAYHEM_PROFILE": fixture.scope["profile"],
            **({"MAYHEM_INTRODUCTION": introduction} if introduction is not None else {}),
            "MAYHEM_OMP_POLL_MS": "100",
        })
        for name, value in (("AUTO_POLL", auto_poll), ("START_TURN", start_turn)):
            if value is not None:
                env[f"MAYHEM_OMP_{name}"] = "1" if value else "0"
        # Fixture.launch_host requires a real clean revision and a ready Core.
        # Don't forge those gates for a scripted peer. Like Fixture.spawn use
        # one owned process group and one private combined log. Additionally
        # forbid reads of the operator's HOME, except for the extension source and dependencies.
        home = Path(pwd.getpwuid(os.getuid()).pw_dir).resolve()
        require(home != Path("/") and SHARED["owns_listener"](os.getpid(), server.server_port),
                "fixture_boundary_missing")
        policy = (
            "(version 1) (allow default) (deny file-write*) "
            f'(allow file-write* (subpath {json.dumps(str(fixture.root))}) (literal "/dev/null")) '
            f'(deny file-read-data (subpath {json.dumps(str(home))})) '
            f'(allow file-read-data (subpath {json.dumps(str(PACKAGE / "src"))}) '
            f'(subpath {json.dumps(str(PACKAGE / "node_modules"))}) '
            f'(literal {json.dumps(str(PACKAGE / "package.json"))})) '
            '(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.secd")) '
            '(deny network-outbound) ' +
            " ".join(f'(allow network-outbound (remote ip "localhost:{port}"))'
                     for port in {server.server_port, mcp_port})
        )
        log = fixture.root / f"rpc-{len(fixture.groups)}.jsonl"
        with open(log, "xb", opener=SHARED["private_opener"]) as output:
            self.proc = subprocess.Popen(
                [SHARED["SANDBOX"], "-p", policy, *args], env=env, cwd=fixture.work,
                stdin=subprocess.PIPE, stdout=output, stderr=subprocess.STDOUT, start_new_session=True,
            )
        fixture.groups.append(self.proc)
        self.stream = log.open("rb")

    def __enter__(self):
        return self

    def __exit__(self, error, *_):
        self.stream.close()
        self.proc.stdin.close()
        if error is None:
            self.fixture.finish(self.proc, "omp", timeout=4)
        else:
            # Give RPC EOF a chance to release its native session. The shared
            # fixture still reaps the owned process group on every outcome.
            try:
                self.proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass

    def rpc(self, kind, **fields):
        self.sequence += 1
        key = str(self.sequence)
        self.proc.stdin.write((json.dumps({"type": kind, "id": key, **fields}) + "\n").encode())
        self.proc.stdin.flush()

        def received():
            while chunk := self.stream.readline(2**20):
                line = self.partial + chunk
                require(len(line) <= 2**20, "native_rpc_frame_too_large")
                if not line.endswith(b"\n"):
                    self.partial = line
                    break
                self.partial = b""
                try:
                    frame = json.loads(line)
                except (ValueError, UnicodeError):
                    continue  # Host diagnostics share the private log; don't echo them.
                if frame.get("type") == "response" and frame.get("id") == key:
                    require(frame.get("success") and frame.get("command") == kind, f"native_rpc_{kind}_failed")
                    return frame
            require(self.proc.poll() is None, f"native_exited_before_{kind}")

        return until(self.fixture, received, f"native_rpc_{kind}_timeout").get("data", {})

    def prompt(self, text):
        self.rpc("prompt", message=text)
        self.settle()

    def settle(self):
        return until(self.fixture, lambda: self.rpc("get_state").get("isSettled"), "native_turn_not_settled")

    def tip(self):
        tip = self.rpc("get_tree").get("leafId")
        require(isinstance(tip, str) and tip, "missing_native_leaf")
        return tip
