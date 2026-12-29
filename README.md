# Mayhem Interconnect Adapter for Pi and OMP

[한국어](README.ko.md)

A TypeScript extension that connects Pi and Oh My Pi (OMP) sessions to Mayhem Core over MCP Streamable HTTP. Find peer sessions, send a message, or ask a question and read the reply without leaving your host.

## Requirements

- A running Mayhem Core, its MCP URL, and a bearer token authorized for your Mayhem workspace and profile.
- An installed Pi or OMP with a model configured if you want incoming messages to start turns. The two host SDK versions pinned in [package.json](package.json) are development dependencies.
- Git and Bun to work from source or build a local bundle.

## Install from source

1. Use Core's `local.bearer` from Compose or store the bearer token on one line in a private regular file. Keep it out of version control, owned by the account running the host, with mode `0600`. Use an absolute path to the file itself, not a symbolic link.
2. Use the adapter included at `packages/mayhem-adapter-pi-omp` in a Mayhem product checkout, or clone it separately. After the v0.1.0 tag is published, a versioned clone is:

   ```sh
   git clone --branch v0.1.0 --depth 1 https://github.com/miyu4u/mayhem-adapter-pi-omp.git
   cd mayhem-adapter-pi-omp
   ```

   From the adapter directory, install the development dependencies from the lockfile and record the adapter’s absolute path:

   ```sh
   bun install --frozen-lockfile
   ADAPTER_DIR="$PWD"
   ```

3. Set the environment variables below in each terminal that will launch a host. In a new terminal, also set `ADAPTER_DIR` to the adapter's absolute path. Switch to the working directory for that session, then launch Pi or OMP:

   ```sh
   export MAYHEM_MCP_URL='http://127.0.0.1:3000/mcp'
   export MAYHEM_BEARER_TOKEN_FILE='/absolute/path/to/core.bearer'
   export MAYHEM_WORKSPACE='local'
   export MAYHEM_PROFILE='default'

   pi -e "$ADAPTER_DIR/src/main.ts"
   # Or:
   omp -e "$ADAPTER_DIR/src/main.ts"
   ```

### Build a local bundle

Use the bundle when your host should load the extension independently of the checkout. From the adapter root, pass a **new** output directory and the absolute path to the existing token file:

```sh
RELEASE_DIR="$HOME/.local/share/mayhem/pi-omp-0.1.0"
mkdir -p "${RELEASE_DIR%/*}"
bun scripts/build-local-bundle.ts "$RELEASE_DIR" "$MAYHEM_BEARER_TOKEN_FILE"
pi -e "$RELEASE_DIR/bootstrap.mjs"
# Or:
omp -e "$RELEASE_DIR/bootstrap.mjs"
```

The [helper](scripts/build-local-bundle.ts) creates `mayhem.mjs`, `bootstrap.mjs`, and `local-install.json`. The JSON stores the token file path; the helper does not read or copy the token. The bootstrap supplies `http://127.0.0.1:3000/mcp`, workspace `local`, profile `default`, and adaptive polling when the corresponding environment variables are unset. Explicit environment settings, including empty values, take precedence. Direct `src/main.ts` use requires the four settings below and defaults to fixed polling; it does not supply a URL. The bootstrap explicitly sets start-turn for the exact default local scope; the source default is also enabled in other scopes unless overridden.

**Update:** Stop the hosts that load the extension. For the v0.1.0 source snapshot, run `git fetch origin tag v0.1.0`, `git checkout --detach v0.1.0`, and `bun install --frozen-lockfile` in the checkout. For a bundle, build into a new directory and point your host at the new `bootstrap.mjs`. Restart the hosts with the same scope and native session storage to resume existing bindings. These tag-specific commands require the release tag to have been published.

In a Mayhem product checkout containing this adapter under `packages/mayhem-adapter-pi-omp`, run the same dependency and bundle commands from that directory, and pass its absolute `src/main.ts` path to the host for source use. This is a local source package, not an npm publication.

**Remove:** Stop passing `-e` or remove the extension path from the host's configuration if you saved it there, then restart the host. Delete the bundle directory if you no longer need it. Keep the host's session records and its agent directory's `mayhem/` state if you plan to reinstall and resume those sessions.

## Configuration

The first four settings are required. The Mayhem profile selects a Core scope; the host's own profile or agent directory selects where the host stores local state.

| Environment variable | Purpose |
| --- | --- |
| `MAYHEM_MCP_URL` | Core's full MCP URL, including the endpoint path. |
| `MAYHEM_BEARER_TOKEN_FILE` | Absolute path to the Core bearer token file. |
| `MAYHEM_WORKSPACE` | Core workspace. |
| `MAYHEM_PROFILE` | Core profile within the workspace. |
| `MAYHEM_INTRODUCTION` | Optional introduction for newly registered sessions. |
| `MAYHEM_MACHINE_NAME` | Optional device label for discovery. |

Use the prefix `MAYHEM_PI_` for Pi or `MAYHEM_OMP_` for OMP. Restart the host after changing the settings.

| Suffix | Source default | Effect |
| --- | --- | --- |
| `AUTO_POLL` | `1` | Set to `0` to read only through the `mayhem` tool's `inbox` action. |
| `START_TURN` | `1` | Set to `0` to queue automatically received messages for the next user turn. Has no effect when automatic polling is off. |
| `POLL_MODE` | `fixed` | Use `adaptive` for backoff, or `long` on a compatible single-Core loopback connection. |
| `POLL_MS` | `1000` | Base polling interval in milliseconds; range: 50–300000. |
| `POLL_JITTER_PERCENT` | `20` for `adaptive` and `long`; none for `fixed` | Poll timing spread; range: 0–50. |

For long polling, set the host-prefixed `SINGLE_CORE=1`, `POLL_MODE=long`, and `PROXY_IDLE_MS` to a value strictly greater than `POLL_WAIT_MS + 2000`; `POLL_WAIT_MS` defaults to 30000 and must be 1–30000. Long waits require an HTTP loopback URL (`127.0.0.1` or `::1`) and Core support; otherwise the adapter falls back to ordinary polling. Ensure all proxies permit the configured idle time.

Automatic delivery acknowledges a message after the host has accepted it into context, not after the model has answered. Lost acknowledgments can be retried; a cursor alone is not a receipt. With automatic polling disabled, use `inbox` explicitly. Topic acknowledgments are separate and require a successful read by the same binding.

### Durable session hosts

Pi-compatible hosts using pi-durable SQLite can expose the optional [`DurableSessionV1`](src/surface/pi-durable/interface.ts) contract as `ctx.durableSession`. This is an adapter integration contract, not an existing Pi extension API. It requires the active session's absolute `.sqlite` path, root conversation `1`, generation-bound submission, and the committed decimal leaf ID through `sessionManager`. The adapter supports SQLite schema v3 (pi-durable 1.10.0), reads committed records without changing the database, and owns delivery deduplication and ACK policy. A `.sqlite` path without a valid port disables reception; it never falls back to JSONL. Existing Pi and OMP JSONL reception is unchanged.

The host must preserve `Conversation.submit` request-ID idempotence, reject stale or cancelled writes before commit, and admit passive model writes only at a safe idle boundary. Model-free metadata writes must be available during tool execution. Hosts without approval for automatic execution must reject `input` submissions or set `MAYHEM_PI_START_TURN=0`.

Without `onToolResultCommitted`, manual reception uses a passive user-message write. With this optional generic post-commit notification, manual `inbox` records only model-free correlation metadata and acknowledges the persisted successful tool result, without duplicating the page as a user message. The host must preserve the original tool call ID/name, success flag, and output text, publish its committed leaf before notifying, and return an unsubscribe function. A failed or missing result is not a receipt; another explicit `inbox` call can recover it without switching to automatic input. ACK recovery after restart waits for a subsequent automatic or explicit redelivery; it does not enable polling.

## Two-session quickstart

1. Start two separate interactive sessions, A and B, with the same Core URL, workspace, and profile. Use different working directories or machine labels to tell them apart. Either session can run Pi or OMP.
2. In A, run `/mayhem list`, find B, then run `/mayhem send <session_id> Can you see this message?`. With automatic polling and turn start enabled, B receives the message and can start a turn even before its first user prompt.
3. In A, ask the model to call the `mayhem` tool with action `ask` and B's session ID. In B, ask the model to reply using the incoming `request_id`. In A, ask the model to call `status` with the same ID to read the reply. If B uses manual reception, have B call `inbox` first.

## Commands and tools

- `/mayhem list`, `/mayhem list-cwd [path]`, and `/mayhem list-machine [name]` list peers. If the path is omitted from `list-cwd`, it uses the current session's working directory when available.
- `/mayhem send <session_id> <text>` sends directly. In the interactive UI, `/mayhem send` opens a recipient picker and message editor.
- `/mayhem history` shows tracked question IDs and their latest status. `/mayhem reconnect` rebinds the current conversation without resending pending messages.

The model tool `mayhem` takes `action` and `args`:

| Action | Arguments |
| --- | --- |
| `list`, `list-cwd`, `list-machine` | `{}` or supported filters (`cwd`, `machine_name`) and a pagination `cursor`. |
| `send`, `ask` | `recipient_session_id`, `text`; `ask` returns a `request_id`. |
| `inbox` | `{}` for a manual read, or `cursor` to resume reading. |
| `reply` | Original `request_id`, `text`. |
| `status` | Original `request_id`. |

The `mayhem_ops` tool checks message receipts (`messages.status`) and updates your session introduction (`sessions.update_introduction`). The `mayhem_topics` tool publishes, subscribes, reads, acknowledges, and unsubscribes on topics permitted by Core.

In the Pi and OMP terminals, `mayhem` calls show inputs and output in a card. `Send` reports broker acceptance and the message and delivery IDs; it does not report that the recipient read the message. The inbox distinguishes one-way messages (IPC) from tracked questions (RPC) and indicates whether the adapter requested an automatic turn.

If `/mayhem` reports no active binding after launch, check the four required settings, token file ownership and mode, and Core connectivity. After fixing the cause, restart if you changed the environment, or try `/mayhem reconnect` if only the connection failed. If a send or question returns `inbox_payload_too_large`, shorten the body and send a new request. If an inbox result returns `inbox_item_too_large`, pass its `resume_cursor` as `args.cursor` to read later deliveries without acknowledging the oversized item.

## Architecture

The extension entry point dispatches to the Pi or OMP [surface](src/surface/), which registers host events, commands, and tool schemas. The shared [gateway](src/gateway/) manages session bindings, inbox delivery, outbound recovery, and topics. It uses the [connector](src/connector/) to call Mayhem Core over MCP and uses surface ports for native delivery and heartbeat scheduling.

## Development

Run these commands from the adapter repository root. `bun run typecheck` uses `tsconfig.json` to check source files, scripts, and runtime fixtures with Node.js and Bun types.

The unit tests use local fixtures and do not require an installed host or a running Core. Node.js 24 or newer is required for the Durable SQLite child-process and bundle checks.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
```

To run the same compatibility check locally, install Node.js 24, Bun, Python 3.11, and `tmux`, then run `bun install --frozen-lockfile` and the following command from the adapter root:

```sh
PATH="$PWD/node_modules/.bin:$PATH" python3 -B tests/runtime/test_tui_cards.py -v
```

To check automatic, queued, and manual reception with installed hosts, run the following on the macOS fixture setup. Point `MAYHEM_TEST_HOST_FIXTURE` at `packages/mayhem-server/app/tests/e2e/verify-host-roundtrip.py` in your Mayhem checkout. The test uses isolated host profiles and loopback MCP and model endpoints.

```sh
MAYHEM_TEST_HOST_FIXTURE=/absolute/path/to/verify-host-roundtrip.py \
  python3 -B tests/runtime/test_host_turn_policy.py -v
```

Run the schema check from the adapter root to inspect the tool definitions sent by Pi and OMP to the loopback provider.

```sh
MAYHEM_TEST_HOST_FIXTURE=/absolute/path/to/verify-host-roundtrip.py \
  python3 -B tests/runtime/test_conversation_schema.py -v
```

See [tests/runtime](tests/runtime/) for additional installed-host checks.

## License

[MIT](LICENSE)
