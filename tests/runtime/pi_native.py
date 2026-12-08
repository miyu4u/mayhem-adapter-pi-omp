"""Installed Pi RPC driver: private files, one owned provider and one owned MCP endpoint."""

import json
import os
from pathlib import Path
import pwd
import secrets
import signal
import subprocess
import time
from contextlib import suppress

from omp_native import PACKAGE, SHARED, require, until


INTRODUCTION = "I am the Mayhem native Pi fixture."
DELIVERY_TYPE = "mayhem.inbox"
PROVIDER_KEY = "pi-loopback-only"
SUPPORTED_VERSIONS = {"1.7.0", "1.8.0"}


def prepare_pi(fixture):
    fixture.pi_home = fixture.root / "pi-home"
    fixture.pi_agent = fixture.pi_home / ".pi/agent"
    fixture.pi_sessions = fixture.pi_home / "sessions"
    for directory in (fixture.pi_agent, fixture.pi_sessions):
        directory.mkdir(mode=0o700, parents=True)
    fixture.bearer_files["pi"] = fixture.pi_home / "mcp.bearer"
    SHARED["write_private"](fixture.bearer_files["pi"], secrets.token_hex(32))
    fixture.pi_launches = 0
    fixture.pi_node = Path("/opt/homebrew/bin/node").resolve(strict=True)
    fixture.pi_libraries = _node_libraries(fixture.pi_node, fixture.pi_home)


def _node_libraries(node, home):
    """Allow the installed Node's actual transitive dylibs, not the Homebrew prefix."""
    cellar = Path("/opt/homebrew/Cellar")
    require(node.is_relative_to(cellar / "node"), "unsupported_pi_node_install")
    known, pending = set(), {node}
    while pending:
        dependencies = set()
        result = subprocess.run(["/usr/bin/otool", "-L", *pending], check=True, capture_output=True,
                                text=True, timeout=3, cwd=home,
                                env={"HOME": str(home), "TMPDIR": str(home), "PATH": "/usr/bin:/bin"})
        for line in result.stdout.splitlines():
            if not line.startswith("\t"):
                owner = Path(line.removesuffix(":"))
                continue
            name = line.strip().split(" (compatibility version ", 1)[0]
            if name.startswith(("/usr/lib/", "/System/Library/")):
                continue
            if name.startswith("@rpath/"):
                leaf = name.removeprefix("@rpath/")
                path = owner.parent / leaf
                if not path.exists():
                    path = node.parent.parent / "lib" / leaf
            elif name.startswith("@loader_path/"):
                path = owner.parent / name.removeprefix("@loader_path/")
            else:
                path = Path(name)
            lib = path.resolve(strict=True)
            require(lib.is_relative_to(cellar) and lib.suffix == ".dylib", "unsupported_pi_node_dependency")
            dependencies.add(lib)
        pending = dependencies - known
        known.update(pending)
    return sorted(known)


def _launch(fixture, server, mcp_port, command, *, auto_poll, start_turn, introduction: str | None = INTRODUCTION):
    # Bind authority to the live listener owner, not just an arbitrary localhost URL.
    port = server.server_port
    require(server.socket.getsockname() == ("127.0.0.1", port) and
            SHARED["owns_listener"](os.getpid(), port), "pi_provider_not_owned")
    if mcp_port is None:
        mcp_port = port
    else:
        require(any(p.poll() is None and SHARED["owns_listener"](p.pid, mcp_port)
                    for p in fixture.groups), "pi_core_listener_not_owned")
    operator = Path(pwd.getpwuid(os.getuid()).pw_dir).resolve()
    install = operator / ".pi/agent"
    launcher = install / "bin/pi"
    current = install / "install/current-version"
    installed = current.read_text().strip()
    require(installed in SUPPORTED_VERSIONS, "unexpected_installed_pi_version")
    fixture.pi_version = installed
    release = install / "install/releases" / installed / "node_modules"
    node = fixture.pi_node
    require(launcher.is_file() and release.resolve(strict=True) == release and
            not fixture.root.is_relative_to(operator), "pi_install_boundary_mismatch")

    def match(mode, *paths):
        return " ".join(f"({mode} {json.dumps(str(path))})" for path in paths)

    cli = release / ".bin/pi"
    bundle = cli.resolve(strict=True)
    require(bundle == release / "@earendil-works/pi-coding-agent/dist/bundle/cli.js",
            "pi_cli_provenance_mismatch")
    # Whitelist the install and extension dependencies, not ~/.pi. Source cannot write back to the repository,
    # read operator files/keychains, spawn an arbitrary command, or dial a second service.
    policy = " ".join([
        "(version 1) (allow default)",
        "(deny file-read*) (allow file-read-metadata) (deny file-read-metadata " + match("subpath", operator) + ")",
        "(allow file-read-metadata " + match("literal", *sorted({ancestor for path in (launcher, release, PACKAGE)
                                              for ancestor in path.parents if ancestor.is_relative_to(operator)}),
                                              launcher, current, PACKAGE, PACKAGE / "package.json") + " " +
        match("subpath", release, PACKAGE / "src", PACKAGE / "node_modules") + ")",
        "(allow file-read* " + match("subpath", fixture.pi_home, fixture.work, release, PACKAGE / "src", PACKAGE / "node_modules",
                                     "/System/Library", "/usr/lib", "/usr/share") + " " +
        match("literal", launcher, current, PACKAGE / "package.json", node, "/", "/bin/sh", "/bin/bash", "/usr/bin/env",
              "/dev/null", "/dev/random", "/dev/urandom", *fixture.pi_libraries) + ")",
        "(deny file-write*) (allow file-write* " + match("subpath", fixture.pi_home) + ' (literal "/dev/null"))',
        "(deny mach-lookup) (deny process-exec) (allow process-exec " +
        match("literal", launcher, cli, bundle, node, "/bin/sh", "/bin/bash", "/usr/bin/env") + ")",
        "(deny network*)",
        *(f'(allow network-outbound (remote ip "localhost:{p}"))' for p in {port, mcp_port}),
    ])
    home = fixture.pi_home
    env = {
        "HOME": str(home), "USERPROFILE": str(home), "PATH": f"{node.parent}:/usr/bin:/bin",
        "XDG_CONFIG_HOME": str(home / "config"), "XDG_CACHE_HOME": str(home / "cache"),
        "XDG_DATA_HOME": str(home / "data"), "XDG_STATE_HOME": str(home / "state"), "TMPDIR": str(home),
        "PI_CODING_AGENT_DIR": str(fixture.pi_agent), "PI_OFFLINE": "1", "OPENSSL_CONF": "/dev/null",
        "MAYHEM_MCP_URL": f"http://127.0.0.1:{mcp_port}/mcp",
        "MAYHEM_BEARER_TOKEN_FILE": str(fixture.bearer_files["pi"]),
        "MAYHEM_WORKSPACE": fixture.scope["workspace"], "MAYHEM_PROFILE": fixture.scope["profile"],
        **({"MAYHEM_INTRODUCTION": introduction} if introduction is not None else {}),
        "MAYHEM_PI_POLL_MS": "100",
    }
    seq = fixture.pi_launches
    fixture.pi_launches += 1
    log = home / f"rpc-{seq}.jsonl"
    for name, value in (("AUTO_POLL", auto_poll), ("START_TURN", start_turn)):
        if value is not None:
            env[f"MAYHEM_PI_{name}"] = "1" if value else "0"
    with open(log, "xb", opener=SHARED["private_opener"]) as out, \
         open(home / f"stderr-{seq}", "xb", opener=SHARED["private_opener"]) as err:
        proc = subprocess.Popen([SHARED["SANDBOX"], "-p", policy, launcher, *command], env=env,
                                cwd=fixture.work, stdin=subprocess.PIPE, stdout=out, stderr=err,
                                start_new_session=True)
    fixture.groups.append(proc)
    return proc, log


def _exited(proc):
    # Keep the root waitable, reserving its PID until its process group is cleaned.
    return os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None


def _close(fixture, proc, stage, expected, timeout=4):
    try:
        proc.stdin.close()
        deadline = time.monotonic() + (timeout if expected else .3)
        while time.monotonic() < deadline and not _exited(proc):
            fixture.check_interruption()
            time.sleep(.025)
        if expected:
            require(_exited(proc), f"{stage}_shutdown_timeout")
    finally:
        # Kill only our start_new_session group, before reaping its leader. Don't
        # leave reaped PIDs in the shared fixture for a later unrelated killpg.
        try:
            with suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)
        except PermissionError:
            # Darwin also returns EPERM for a group containing *only* a zombie.
            # Accept this only after reaping our exited root proves the group is gone.
            if not _exited(proc):
                raise
            proc.wait(timeout=2)
            try:
                os.killpg(proc.pid, 0)
            except ProcessLookupError:
                pass
            else:
                raise
        proc.wait(timeout=2)
        fixture.groups.remove(proc)
    if expected:
        require(proc.returncode == 0, f"{stage}_exited_nonzero")


def version(fixture, server):
    proc, path = _launch(fixture, server, None, ["--version"], auto_poll=False, start_turn=False)
    _close(fixture, proc, "pi_version", True, timeout=20)
    require(path.read_text().strip() == fixture.pi_version, "unexpected_installed_pi_version")


def native_branch(fixture, path, native_id, leaf):
    """Read only the genuine private Pi JSONL; follow the supplied leaf, never the last record."""
    require(path.resolve(strict=True).is_relative_to(fixture.pi_sessions) and not path.is_symlink(),
            "pi_history_outside_fixture")
    with path.open("rb") as stream:
        header = json.loads(next(stream))
        require(header["type"] == "session" and header["id"] == native_id, "pi_history_owner_mismatch")
        by_id = {}
        for line in stream:
            row = json.loads(line)
            require(row["type"] != "session" and row["id"] not in by_id, "pi_ambiguous_history_entry")
            by_id[row["id"]] = row
    branch = []
    while leaf is not None:
        require(leaf in by_id, "pi_dangling_or_cyclic_branch")
        row = by_id.pop(leaf)
        branch.append(row)
        leaf = row["parentId"]
    branch.reverse()
    return branch


class PiRpc:
    def __init__(self, fixture, server, *, resume=None, start_turn=False, auto_poll=True, mcp_port=None,
                 introduction: str | None = INTRODUCTION, extension=PACKAGE / "src/main.ts"):
        self.fixture = fixture
        config = fixture.pi_agent / "models.json"
        provider = {"baseUrl": f"http://127.0.0.1:{server.server_port}/v1", "api": "openai-completions",
                    "apiKey": PROVIDER_KEY, "models": [{"id": "probe", "name": "Probe", "contextWindow": 65536,
                                                        "maxTokens": 1024}]}
        data = json.dumps({"providers": {"scripted": provider}})
        if config.exists():
            require(config.read_text() == data, "pi_provider_changed")
        else:
            SHARED["write_private"](config, data)
        args = ["--mode", "rpc", "--offline", "--no-extensions", "-e", extension,
                "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-themes", "--no-mcp",
                "--no-builtin-tools", "--session-dir", fixture.pi_sessions,
                "--provider", "scripted", "--model", "probe"]
        if resume is not None:
            require(resume.resolve(strict=True).is_relative_to(fixture.pi_sessions), "pi_resume_outside_fixture")
            args.extend(["--session", resume])
        self.proc, log = _launch(fixture, server, mcp_port, args, auto_poll=auto_poll, start_turn=start_turn,
                                 introduction=introduction)
        self.stream = log.open("rb")
        self.partial = b""
        self.sequence = self.settled = 0

    def __enter__(self):
        return self

    def __exit__(self, error, *_):
        self.stream.close()
        _close(self.fixture, self.proc, "pi_rpc", error is None)

    def _receive(self, match, code):
        def read():
            while chunk := self.stream.readline(2**20):
                line = self.partial + chunk
                require(len(line) <= 2**20, "pi_rpc_frame_too_large")
                if not line.endswith(b"\n"):
                    self.partial = line
                    break
                self.partial = b""
                frame = json.loads(line)
                if frame.get("type") == "agent_settled":
                    self.settled += 1
                if match(frame):
                    return frame
            require(not _exited(self.proc), f"pi_exited_before_{code}")
        return until(self.fixture, read, f"pi_{code}_timeout")

    def rpc(self, kind, **fields):
        self.sequence += 1
        key = str(self.sequence)
        self.proc.stdin.write(json.dumps({"type": kind, "id": key, **fields}).encode() + b"\n")
        self.proc.stdin.flush()
        frame = self._receive(lambda f: f.get("type") == "response" and f.get("id") == key, kind)
        require(frame.get("command") == kind and frame.get("success") is True, f"pi_rpc_{kind}_failed")
        return frame.get("data", {})

    def prompt(self, text):
        before = self.settled
        response = self.rpc("prompt", message=text)
        require(response.get("disposition") == "started", "pi_prompt_not_started")
        if self.settled == before:
            self._receive(lambda f: f.get("type") == "agent_settled", "turn_settlement")

    def session(self):
        state = self.rpc("get_state")
        path = Path(state["sessionFile"])
        require(path.resolve().is_relative_to(self.fixture.pi_sessions), "pi_session_outside_fixture")
        return state["sessionId"], path

    def tip(self):
        tip = self.rpc("get_entries")["leafId"]
        require(isinstance(tip, str) and tip, "missing_pi_leaf")
        return tip
