import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { ToolCallId } from "../../types";
import { SurfaceRuntime } from "../common/runtime";
import { context } from "../common/runtime-fixture";
import { PiRuntime } from "./runtime";

test("an adaptive owner obeys a real HTTP 429 floor independently of manual inbox and heartbeat, then aborts the pending read on shutdown", async () => {
	const home = await mkdtemp(join(tmpdir(), "mayhem-poll-"));
	const token = join(home, "token");
	const hits: number[] = [],
		actions: string[] = [];
	const refused = Promise.withResolvers<void>(),
		pending = Promise.withResolvers<void>(),
		closed = Promise.withResolvers<void>();
	const peer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const { id, method, params } = await req.json();
			const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
			if (method === "initialize") {
				return reply({ protocolVersion: "2025-03-26" });
			}
			if (method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}
			const { action } = params.arguments;
			actions.push(action);
			if (action === "sessions.register") {
				return reply({
					structuredContent: {
						session_id: "polling",
						incarnation: 1,
						resume_secret: "a".repeat(64),
					},
				});
			}
			if (action === "inbox") {
				hits.push(performance.now());
				if (hits.length === 1) {
					refused.resolve();
					return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
				}
				if (hits.length === 3) {
					pending.resolve();
					await new Promise<void>(resolve =>
						req.signal.addEventListener(
							"abort",
							() => {
								closed.resolve();
								resolve();
							},
							{ once: true },
						),
					);
				}
			}
			return reply({ structuredContent: { items: [] } });
		},
	});
	const env = {
		PI_CODING_AGENT_DIR: home,
		MAYHEM_MCP_URL: new URL("/mcp", peer.url).href,
		MAYHEM_BEARER_TOKEN_FILE: token,
		MAYHEM_WORKSPACE: "w",
		MAYHEM_PROFILE: "p",
		MAYHEM_INTRODUCTION: "T",
		MAYHEM_PI_AUTO_POLL: "1",
		MAYHEM_PI_START_TURN: "0",
		MAYHEM_PI_POLL_MODE: "adaptive",
		MAYHEM_PI_POLL_MS: "50",
		MAYHEM_PI_POLL_JITTER_PERCENT: "0",
	};
	const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
	Object.assign(process.env, env);
	let tick: (() => Promise<void>) | undefined;
	const runtime = SurfaceRuntime.connect(
		new PiRuntime({ appendEntry() {}, sendMessage() {} }, (_ctx, heartbeat, interval) => {
			expect(interval).toBe(30_000);
			tick = heartbeat;
			return () => {
				tick = undefined;
			};
		}),
	);
	try {
		if (!runtime) {
			throw Error("missing runtime");
		}
		await writeFile(token, "synthetic", { mode: 0o600 });
		const ctx = context("adaptive");
		await runtime.begin(ctx);
		await refused.promise;
		await Bun.sleep(25);
		await tick?.();
		await runtime.conversation("manual", { action: "inbox", args: {} }, undefined, undefined, ctx);
		expect(hits).toHaveLength(2);
		expect(hits[1] - hits[0]).toBeLessThan(1000);
		await pending.promise;
		expect(hits[2] - hits[0]).toBeGreaterThanOrEqual(990);
		await runtime.shutdown();
		await closed.promise;
		expect(tick).toBeUndefined();
		expect(actions).toEqual(["sessions.register", "inbox", "sessions.heartbeat", "inbox", "inbox"]);
	} finally {
		await runtime?.shutdown();
		for (const [key, value] of previous) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		await peer.stop(true);
		await rm(home, { recursive: true, force: true });
	}
}, 5000);

test("a late registering tool cannot take over the replacement session or lose the old resume proof", async () => {
	const home = await mkdtemp(join(tmpdir(), "mayhem-owner-"));
	const registering = Promise.withResolvers<void>(),
		finish = Promise.withResolvers<void>();
	const registrations: Record<string, unknown>[] = [];
	const calls: { action: string; session_id: string; incarnation: number }[] = [];
	const proof = (n: number) => n.toString(16).padStart(64, "0");
	let handshakes = 0;
	const peer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const { id, method, params } = await req.json();
			const result = (body: unknown) => Response.json({ jsonrpc: "2.0", id, result: body });
			if (method === "initialize") {
				handshakes++;
				return result({ protocolVersion: "2025-03-26" });
			}
			if (method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}
			const { action, args, context } = params.arguments;
			if (action === "sessions.register") {
				const n = registrations.push(args);
				if (n <= 2) {
					return result({ isError: true, structuredContent: { code: "forbidden" } });
				}
				if (n === 3) {
					registering.resolve();
					await finish.promise;
				}
				return result({
					structuredContent: {
						session_id: n === 4 || n === 7 ? "logical-B" : "logical-A",
						incarnation: n,
						resume_secret: proof(n),
					},
				});
			}
			calls.push({ action, session_id: context.session_id, incarnation: context.incarnation });
			return result({ structuredContent: { items: [], has_more: false } });
		},
	});

	const token = join(home, "bearer");
	const timers = new Map<string, () => Promise<void>>();
	const noDelivery = () => {
		throw new Error("unexpected_delivery");
	};
	function makeRuntime() {
		const env: Record<string, string> = {
			PI_CODING_AGENT_DIR: home,
			MAYHEM_MCP_URL: new URL("/mcp", peer.url).href,
			MAYHEM_BEARER_TOKEN_FILE: token,
			MAYHEM_WORKSPACE: "workspace",
			MAYHEM_PROFILE: "profile",
			MAYHEM_INTRODUCTION: "Synthetic owner",
			MAYHEM_PI_AUTO_POLL: "0",
			MAYHEM_PI_POLL_MS: "1000",
		};
		const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
		Object.assign(process.env, env);
		try {
			const runtime = SurfaceRuntime.connect(
				new PiRuntime({ appendEntry: noDelivery, sendMessage: noDelivery }, (ctx, tick) => {
					const id = ctx.sessionManager.getSessionId();
					expect(timers.size).toBe(0);
					timers.set(id, tick);
					return () => {
						timers.delete(id);
					};
				}),
			);
			if (!runtime) {
				throw new Error("missing_runtime");
			}
			return runtime;
		} finally {
			for (const [key, value] of previous) {
				if (value === undefined) {
					delete process.env[key];
				} else {
					process.env[key] = value;
				}
			}
		}
	}
	const runtime = makeRuntime();
	const a = context("A"),
		b = context("B");
	const list = (ctx: typeof a) =>
		runtime.conversation("tool", { action: "list", args: {} }, undefined, undefined, ctx);
	try {
		await writeFile(token, "synthetic", { mode: 0o600 });
		await runtime.begin(a); // The startup bind is rejected; so is the next, explicitly requested bind.
		await expect(list(a)).rejects.toThrow("forbidden");
		const old = list(a).then(
			() => "incorrectly completed",
			(error: Error) => error.message,
		);
		await Promise.race([
			registering.promise,
			old.then(() => {
				throw new Error("no_explicit_rebind");
			}),
		]);
		const stopping = runtime.shutdown();
		const starting = runtime.begin(b);
		await expect(list(a)).rejects.toThrow("mayhem_inactive");
		finish.resolve();
		await Promise.all([starting, stopping]);
		expect(await old).toBe("mayhem_unavailable");
		expect([...timers.keys()]).toEqual(["B"]);
		await list(b);
		const lateHeartbeat = timers.get("B");
		if (!lateHeartbeat) {
			throw new Error("missing_B_heartbeat");
		}
		await runtime.begin(a);
		await lateHeartbeat();
		await list(a);
		expect(registrations[4]).toMatchObject({ resume_session_id: "logical-A", resume_secret: proof(3) });
		expect(calls).toEqual([
			{ action: "list", session_id: "logical-B", incarnation: 4 },
			{ action: "list", session_id: "logical-A", incarnation: 5 },
		]);

		const oldCommand = await runtime.openCommand(a);
		await Promise.all([runtime.reconnect(a), runtime.reconnect(a)]);
		expect(registrations).toHaveLength(6);
		expect(registrations[5]).toMatchObject({ resume_session_id: "logical-A", resume_secret: proof(5) });
		expect(handshakes).toBe(2);
		await expect(
			oldCommand.conversation("old" as ToolCallId, "send", { recipient_session_id: "peer", text: "old" }),
		).rejects.toThrow("mayhem_inactive");
		const resumed = await runtime.openCommand(a);
		await resumed.history();
		expect(calls.at(-1)).toEqual({ action: "messages.read", session_id: "logical-A", incarnation: 6 });
		expect([...timers.keys()]).toEqual(["A"]);

		const obsoleteReconnect = runtime.reconnect(a);
		const switched = runtime.begin(b);
		await expect(obsoleteReconnect).rejects.toThrow("mayhem_inactive");
		await switched;
		expect(registrations).toHaveLength(7);
		expect(registrations[6]).toMatchObject({ resume_session_id: "logical-B", resume_secret: proof(4) });
		expect([...timers.keys()]).toEqual(["B"]);
		expect(calls.some(call => call.action === "send")).toBe(false);
		await runtime.shutdown();
		await expect(runtime.reconnect(b)).rejects.toThrow("mayhem_inactive");
		await expect(list(a)).rejects.toThrow("mayhem_inactive");
		expect(timers.size).toBe(0);
	} finally {
		finish.resolve();
		try {
			await runtime.shutdown();
		} finally {
			await peer.stop(true);
			await rm(home, { recursive: true, force: true });
		}
	}
});
