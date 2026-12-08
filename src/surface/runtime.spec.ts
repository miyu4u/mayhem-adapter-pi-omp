import type { ToolCallId } from "../types";
import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSurfaceRuntime } from "./runtime";

function context(id: string) {
	return { isIdle: () => true, sessionManager: {
		getSessionId: () => id, getSessionFile: () => undefined, getLeafId: () => null, getBranch: () => [],
	} };
}

test.each(["pi", "omp"] as const)("%s exposes ask and status outcomes without unrequested calls, including on reconnect", async kind => {
	const home = await mkdtemp(join(tmpdir(), "mayhem-request-outcomes-"));
	const token = join(home, "token");
	const calls: { name: string; action: string; args: unknown }[] = [];
	let outcome: Record<string, unknown> = {};
	let failAsk = false;
	let readingHistory = false;
	let refuse: Record<string, unknown> | undefined;
	let incarnation = 0;
	const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
		const { id, method, params } = await req.json();
		const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
		if (method === "initialize") return reply({ protocolVersion: "2025-03-26" });
		if (method === "notifications/initialized") return new Response(null, { status: 202 });
		const { action, args } = params.arguments;
		if (action === "sessions.register") {
			incarnation++;
			return reply({ structuredContent: { session_id: "peer", incarnation, resume_secret: String(incarnation).repeat(64) } });
		}
		calls.push({ name: params.name, action, args });
		if (refuse) return reply({ isError: true, structuredContent: refuse });
		if (readingHistory && action === "messages.read") return reply({ structuredContent: { items: [], has_more: false } });
		if (readingHistory && action === "status") {
			return reply({ structuredContent: { request_id: args.request_id, status: "accepted" } });
		}
		if (action === "ask" && failAsk) return new Response(null, { status: 503 });
		return reply({ structuredContent: action === "rpc.lookup" ? { outcome: "found", record: outcome } : outcome });
	} });
	const env = {
		PI_CODING_AGENT_DIR: home, MAYHEM_MCP_URL: new URL("/mcp", peer.url).href,
		MAYHEM_BEARER_TOKEN_FILE: token, MAYHEM_WORKSPACE: "w", MAYHEM_PROFILE: "p",
		[`MAYHEM_${kind.toUpperCase()}_AUTO_POLL`]: "0",
	};
	const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
	Object.assign(process.env, env);
	let runtime: ReturnType<typeof createSurfaceRuntime> | undefined;
	try {
		await writeFile(token, "synthetic", { mode: 0o600 });
		runtime = createSurfaceRuntime(kind, { appendEntry() {}, sendMessage() {} }, () => () => {})!;
		const ctx = context("outcomes");
		await runtime.begin(ctx);
		const run = (id: string, action: "send" | "ask" | "status" | "inbox", args: Record<string, unknown>) =>
			runtime!.conversation(id, { action, args }, undefined, undefined, ctx);
		const expectResult = (result: Awaited<ReturnType<typeof run>>, expected: Record<string, unknown>) => {
			expect(result.details).toEqual(expected);
			expect(result.content).toEqual([{ type: "text", text: JSON.stringify(expected) }]);
		};
		const args = { recipient_session_id: "other", text: "review" };
		const receipt = { request_id: "original", status: "accepted", receipt: { id: "receipt" } };
		outcome = { ...receipt, token: "private" };
		expectResult(await run("ask-1", "ask", args), receipt);
		expect(calls.splice(0)).toEqual([{ name: "mayhem", action: "ask", args }]);

		for (const value of [
			{ status: "accepted" }, { status: "running" }, { status: "cancel_requested" },
			{ status: "succeeded" }, { status: "succeeded", result: "Partial review: FAQ still open." },
			{ status: "succeeded", result: null }, { status: "failed", error: "declined" },
			{ status: "cancelled" }, { status: "uncertain" },
		]) {
			outcome = { request_id: "original", ...value, receipt: { id: "receipt" } };
			expectResult(await run(`status-${value.status}`, "status", { request_id: "original" }), outcome);
			expect(calls.splice(0)).toEqual([{ name: "mayhem", action: "status", args: { request_id: "original" } }]);
		}
		expectResult(await run("ask-1", "ask", args), receipt);
		expect(calls.splice(0)).toEqual([]);

		// Recovery performs its required lookup, but adds no status request or guidance.
		failAsk = true;
		outcome = { request_id: "recovered" };
		expectResult(await run("ask-2", "ask", args), outcome);
		expect(calls.splice(0)).toEqual([
			{ name: "mayhem", action: "ask", args },
			{ name: "mayhem_ops", action: "rpc.lookup", args: {
				target_session_id: "other", operation: "conversation.ask", payload: "review",
			} },
		]);
		readingHistory = true;
		expect(await (await runtime.openCommand(ctx)).history()).toEqual({
			rows: { pending: [{ id: "original", status: "accepted" }, { id: "recovered", status: "accepted" }],
				completed: [], unavailable: [] }, notes: [],
		});
		readingHistory = false;
		expect(calls.splice(0)).toEqual([
			{ name: "mayhem_ops", action: "messages.read", args: { include_acked: true } },
			{ name: "mayhem", action: "status", args: { request_id: "original" } },
			{ name: "mayhem", action: "status", args: { request_id: "recovered" } },
		]);

		outcome = { items: [
			{ delivery_id: "d1", message_id: "m1", payload: {
				kind: "rpc.request", operation: "conversation.ask", request_id: "r1", payload: "first",
			} },
			{ delivery_id: "d2", message_id: "m2", payload: {
				kind: "rpc.request", operation: "conversation.ask", request_id: "r2", payload: "second",
			}, mayhem_reply_guidance: "broker data" },
			{ delivery_id: "d3", message_id: "m3", payload: "one-way" },
		], next_cursor: "next", has_more: true };
		const manual = await runtime.conversation("manual", { action: "inbox", args: {} }, undefined, undefined, ctx);
		expectResult(manual, outcome);
		expect(calls.splice(0)).toEqual([{ name: "mayhem", action: "inbox", args: {} }]);

		refuse = { code: "inbox_payload_too_large" };
		await expect(run("oversize-send", "send", args)).rejects.toThrow(/^inbox_payload_too_large$/);
		await expect(run("oversize-ask", "ask", args)).rejects.toThrow(/^inbox_payload_too_large$/);
		expect(calls.splice(0).map(c => c.action)).toEqual(["send", "ask"]);

		const blocked = { delivery_id: "blocked", message_id: "original", resume_cursor: "after-blocked" };
		refuse = { code: "inbox_item_too_large", ...blocked, token: "private" };
		const rejection = await run("oversize-inbox", "inbox", { cursor: "next" });
		expect(rejection.isError).toBe(true);
		expectResult(rejection, { error: "inbox_item_too_large", ...blocked });
		expect(calls.splice(0)).toEqual([{ name: "mayhem", action: "inbox", args: { cursor: "next" } }]);

		refuse = { code: "inbox_item_too_large", delivery_id: "blocked", message_id: "original" };
		await expect(run("invalid-recovery", "inbox", {})).rejects.toThrow(/^mcp_invalid_response$/);
		expect(calls.splice(0).map(c => c.action)).toEqual(["inbox"]);

		refuse = undefined;
		outcome = { items: [{ delivery_id: "after", message_id: "after", payload: "later" }], has_more: false };
		expectResult(await run("resume-inbox", "inbox", { cursor: blocked.resume_cursor }), outcome);
		expect(calls.splice(0)).toEqual([{ name: "mayhem", action: "inbox", args: { cursor: blocked.resume_cursor } }]);

		// No receipt for this ask yet. Reconnecting must leave its journal entry alone.
		outcome = {}; // lookup has no usable request ID
		await expect(run("ask-3", "ask", args)).rejects.toThrow("mcp_invalid_response");
		expect(calls.splice(0).map(c => c.action)).toEqual(["ask", "rpc.lookup"]);
		await runtime.reconnect(ctx);
		expect(incarnation).toBe(2);
		expect(calls).toEqual([]);

		outcome = { request_id: "later-recovered" };
		expectResult(await run("ask-3", "ask", args), outcome);
		expect(calls.map(c => c.action)).toEqual(["rpc.lookup"]);
	} finally {
		await runtime?.shutdown();
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		await peer.stop(true);
		await rm(home, { recursive: true, force: true });
	}
});

test.each([
	["pi", "initialize"], ["omp", "initialize"], ["pi", "sessions.register"], ["omp", "sessions.register"],
] as const)("%s command after a 503 on %s", async (kind, unavailable) => {
	const home = await mkdtemp(join(tmpdir(), "mayhem-optional-intro-"));
	const token = join(home, "token");
	const registrations: Record<string, unknown>[] = [];
	const lists: unknown[] = [];
	const topicCalls: unknown[] = [];
	let handshakes = 0;
	const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
		const { id, method, params } = await req.json();
		const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
		if (method === "initialize") {
			if (++handshakes === 1 && unavailable === method) return new Response(null, { status: 503 });
			return reply({ protocolVersion: "2025-03-26" });
		}
		if (method === "notifications/initialized") return new Response(null, { status: 202 });
		const { action, args } = params.arguments;
		if (action === "sessions.register") {
			registrations.push(args);
			if (unavailable === action) return new Response(null, { status: 503 });
			return reply({ structuredContent: { session_id: "peer", incarnation: 1, resume_secret: "1".repeat(64) } });
		}
		if (action === "list") lists.push(params.arguments.context);
		if (action === "topics.subscribe") topicCalls.push({ name: params.name, ...params.arguments });
		return reply({ structuredContent: { items: [] } });
	} });
	const env: Record<string, string | undefined> = {
		PI_CODING_AGENT_DIR: home, MAYHEM_MCP_URL: new URL("/mcp", peer.url).href,
		MAYHEM_BEARER_TOKEN_FILE: token, MAYHEM_WORKSPACE: "w", MAYHEM_PROFILE: "p",
		MAYHEM_INTRODUCTION: undefined, [`MAYHEM_${kind.toUpperCase()}_AUTO_POLL`]: "0",
	};
	const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) delete process.env[key]; else process.env[key] = value;
	}
	let runtime: ReturnType<typeof createSurfaceRuntime> | undefined;
	try {
		await writeFile(token, "synthetic", { mode: 0o600 });
		runtime = createSurfaceRuntime(kind, { appendEntry() {}, sendMessage() {} }, () => () => {});
		expect(runtime).toBeDefined();
		const ctx = context("no-intro");
		await runtime!.begin(ctx);
		if (unavailable === "sessions.register") {
			await expect(runtime!.openCommand(ctx)).rejects.toThrow("registration_outcome_uncertain");
			expect(registrations).toHaveLength(1);
			expect(lists).toBeEmpty();
			return;
		}
		expect(registrations).toBeEmpty();
		const command = await runtime!.openCommand(ctx);
		await command.conversation("command" as ToolCallId, "list", {});
		await runtime!.conversation("list", { action: "list", args: {} }, undefined, undefined, ctx);
		await runtime!.topics("topic", { action: "topics.subscribe", args: { topic: "updates" } }, undefined, undefined, ctx);
		expect(topicCalls).toEqual([{
			name: "mayhem_ops", action: "topics.subscribe", args: { topic: "updates" },
			context: expect.objectContaining({ session_id: "peer", incarnation: 1 }),
		}]);
		expect(() => runtime!.topics("bad", { action: "topics.ack", args: {
			subscription_id: "sub", delivery_id: "delivery", stage: "processed",
		} }, undefined, undefined, ctx)).toThrow("invalid_input");
		expect(handshakes).toBe(2);
		expect(registrations).toHaveLength(1);
		expect(registrations[0]).not.toHaveProperty("introduction");
		expect(lists).toHaveLength(2);
		for (const binding of lists) expect(binding).toMatchObject({ session_id: "peer", incarnation: 1 });
	} finally {
		await runtime?.shutdown();
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		await peer.stop(true);
		await rm(home, { recursive: true, force: true });
	}
});

test("an OMP reload releases its previous receiver and resumes the same native binding", async () => {
	const home = await mkdtemp(join(tmpdir(), "mayhem-omp-reload-"));
	const token = join(home, "token");
	const registrations: Record<string, unknown>[] = [], filters: Record<string, unknown>[] = [];
	const removed: number[] = [], live = new Set<number>();
	const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
		const { id, method, params } = await req.json();
		const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
		if (method === "initialize") return reply({ protocolVersion: "2025-03-26" });
		if (method === "notifications/initialized") return new Response(null, { status: 202 });
		const { action, args, context: binding } = params.arguments;
		if (action === "sessions.register") {
			const incarnation = registrations.push(args);
			return reply({ structuredContent: {
				session_id: "same-peer", incarnation, resume_secret: String(incarnation).repeat(64),
			} });
		}
		if (action === "list-cwd" || action === "list") filters.push(args);
		return reply({ structuredContent: { items: [], incarnation: binding.incarnation } });
	} });
	const env = {
		PI_CODING_AGENT_DIR: home, MAYHEM_MCP_URL: new URL("/mcp", peer.url).href,
		MAYHEM_BEARER_TOKEN_FILE: token, MAYHEM_WORKSPACE: "w", MAYHEM_PROFILE: "p",
		MAYHEM_INTRODUCTION: "T", MAYHEM_OMP_AUTO_POLL: "0",
	};
	const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
	Object.assign(process.env, env);
	const make = (instance: number) => createSurfaceRuntime("omp", { appendEntry() {}, sendMessage() {} }, () => {
		expect(live.size).toBe(0);
		live.add(instance);
		return () => { live.delete(instance); removed.push(instance); };
	})!;
	const alias = join(home, "alias");
	const first = make(1), loaded = make(2), latest = make(3), ctx = { ...context("reload"), cwd: alias };
	const list = (runtime: typeof first) =>
		runtime.conversation("list", { action: "list-cwd", args: {} }, undefined, undefined, ctx);
	try {
		await writeFile(token, "synthetic", { mode: 0o600 });
		await symlink(home, alias);
		await first.begin(ctx);
		expect((await list(first)).details.incarnation).toBe(1);
		const physical = await realpath(home);
		expect(registrations[0]?.cwd).toBe(physical);
		expect(filters[0]?.cwd).toBe(physical);
		await first.conversation("explicit", { action: "list-cwd", args: { cwd: alias } }, undefined, undefined, ctx);
		expect(filters[1]?.cwd).toBe(alias);
		await loaded.begin(ctx);
		await first.begin(ctx); // A lingering event must not retake the replacement.
		await expect(list(first)).rejects.toThrow("mayhem_inactive");
		expect((await list(loaded)).details.incarnation).toBe(2);
		expect(registrations[1]).toMatchObject({ resume_session_id: "same-peer", resume_secret: "1".repeat(64) });
		await first.shutdown();
		await latest.begin(ctx);
		expect((await list(latest)).details.incarnation).toBe(3);
		expect(removed).toEqual([1, 2]);
		expect([...live]).toEqual([3]);
	} finally {
		await Promise.all([first.shutdown(), loaded.shutdown(), latest.shutdown()]);
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		await peer.stop(true);
		await rm(home, { recursive: true, force: true });
	}
});

test("a native OMP child owns its binding across projections, reload and shutdown without retiring the parent", async () => {
	const home = await mkdtemp(join(tmpdir(), "mayhem-omp-child-"));
	const token = join(home, "token");
	const registrations: Record<string, unknown>[] = [];
	const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
		const { id, method, params } = await req.json();
		const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
		if (method === "initialize") return reply({ protocolVersion: "2025-03-26" });
		if (method === "notifications/initialized") return new Response(null, { status: 202 });
		const { action, args, context: binding } = params.arguments;
		if (action === "sessions.register") {
			const n = registrations.push(args);
			return reply({ structuredContent: {
				session_id: args.resume_session_id ?? `peer-${n}`, incarnation: args.resume_session_id ? 2 : 1,
				resume_secret: String(n).repeat(64),
			} });
		}
		return reply({ structuredContent: { items: [], session_id: binding.session_id, incarnation: binding.incarnation } });
	} });
	const env = {
		PI_CODING_AGENT_DIR: home, MAYHEM_MCP_URL: new URL("/mcp", peer.url).href,
		MAYHEM_BEARER_TOKEN_FILE: token, MAYHEM_WORKSPACE: "w", MAYHEM_PROFILE: "p",
		MAYHEM_INTRODUCTION: "T", MAYHEM_OMP_AUTO_POLL: "0",
	};
	const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
	Object.assign(process.env, env);
	const live = new Set<number>();
	const make = (instance: number) => createSurfaceRuntime("omp", { appendEntry() {}, sendMessage() {} }, () => {
		live.add(instance);
		return () => { live.delete(instance); };
	})!;
	const child = make(1), parent = make(2), reloaded = make(3);
	const c = { ...context("native-child"), agent: { kind: "sub", id: "worker" } };
	const p = { ...context("native-parent"), agent: { kind: "main", id: "Main" } };
	const projected = { ...p, agent: c.agent };
	const next = { ...context("native-child"), agent: c.agent };
	const list = (runtime: typeof child, ctx: typeof c) =>
		runtime.conversation("list", { action: "list", args: {} }, undefined, undefined, ctx);
	try {
		await writeFile(token, "synthetic", { mode: 0o600 });
		await child.begin(c); // No parent registration to borrow.
		await parent.begin(p);
		expect((await list(child, c)).details).toMatchObject({ session_id: "peer-1", incarnation: 1 });
		expect((await list(parent, p)).details).toMatchObject({ session_id: "peer-2", incarnation: 1 });

		await parent.begin(projected);
		await parent.shutdown(projected);
		await expect(list(parent, projected)).rejects.toThrow("mayhem_inactive");
		await expect(parent.openCommand(projected)).rejects.toThrow("mayhem_inactive");
		await expect(parent.reconnect(projected)).rejects.toThrow("mayhem_inactive");
		await child.begin(projected);
		await expect(list(child, projected)).rejects.toThrow("mayhem_inactive");
		await reloaded.begin(projected); // An occupied native ID is not another agent's reload.
		await expect(list(reloaded, projected)).rejects.toThrow("mayhem_inactive");
		expect(registrations).toHaveLength(2);

		const stale = await child.openCommand(c);
		await reloaded.begin(next);
		await child.begin(c);
		await child.shutdown(c);
		await expect(list(child, c)).rejects.toThrow("mayhem_inactive");
		await expect(stale.history()).rejects.toThrow("mayhem_inactive");
		await expect(list(reloaded, c)).rejects.toThrow("mayhem_inactive");
		expect(registrations[2]).toMatchObject({ resume_session_id: "peer-1", resume_secret: "1".repeat(64) });
		expect((await list(reloaded, next)).details).toMatchObject({ session_id: "peer-1", incarnation: 2 });
		expect([...live]).toEqual([2, 3]);

		await reloaded.shutdown(next);
		await reloaded.begin(next);
		await expect(list(reloaded, next)).rejects.toThrow("mayhem_inactive");
		expect((await list(parent, p)).details).toMatchObject({ session_id: "peer-2", incarnation: 1 });
		expect(registrations).toHaveLength(3);
		expect([...live]).toEqual([2]);
	} finally {
		await Promise.all([child.shutdown(), parent.shutdown(), reloaded.shutdown()]);
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		await peer.stop(true);
		await rm(home, { recursive: true, force: true });
	}
});

test("an adaptive owner obeys a real HTTP 429 floor independently of manual inbox and heartbeat, then aborts the pending read on shutdown", async () => {
	const home = await mkdtemp(join(tmpdir(), "mayhem-poll-"));
	const token = join(home, "token");
	const hits: number[] = [], actions: string[] = [];
	const refused = Promise.withResolvers<void>(), pending = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
	const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
		const { id, method, params } = await req.json();
		const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
		if (method === "initialize") return reply({ protocolVersion: "2025-03-26" });
		if (method === "notifications/initialized") return new Response(null, { status: 202 });
		const { action } = params.arguments;
		actions.push(action);
		if (action === "sessions.register") return reply({ structuredContent: {
			session_id: "polling", incarnation: 1, resume_secret: "a".repeat(64),
		} });
		if (action === "inbox") {
			hits.push(performance.now());
			if (hits.length === 1) {
				refused.resolve();
				return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
			}
			if (hits.length === 3) {
				pending.resolve();
				await new Promise<void>(resolve => req.signal.addEventListener("abort", () => { closed.resolve(); resolve(); }, { once: true }));
			}
		}
		return reply({ structuredContent: { items: [] } });
	} });
	const env = {
		PI_CODING_AGENT_DIR: home, MAYHEM_MCP_URL: new URL("/mcp", peer.url).href,
		MAYHEM_BEARER_TOKEN_FILE: token, MAYHEM_WORKSPACE: "w", MAYHEM_PROFILE: "p", MAYHEM_INTRODUCTION: "T",
		MAYHEM_PI_AUTO_POLL: "1", MAYHEM_PI_START_TURN: "0", MAYHEM_PI_POLL_MODE: "adaptive",
		MAYHEM_PI_POLL_MS: "50", MAYHEM_PI_POLL_JITTER_PERCENT: "0",
	};
	const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
	Object.assign(process.env, env);
	let tick: (() => Promise<void>) | undefined;
	const runtime = createSurfaceRuntime("pi", { appendEntry() {}, sendMessage() {} }, (_ctx, heartbeat, interval) => {
		expect(interval).toBe(30_000);
		tick = heartbeat;
		return () => { tick = undefined; };
	});
	try {
		if (!runtime) throw Error("missing runtime");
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
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		await peer.stop(true);
		await rm(home, { recursive: true, force: true });
	}
}, 5000);

test("a late registering tool cannot take over the replacement session or lose the old resume proof", async () => {
	const home = await mkdtemp(join(tmpdir(), "mayhem-owner-"));
	const registering = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
	const registrations: Record<string, unknown>[] = [];
	const calls: { action: string; session_id: string; incarnation: number }[] = [];
	const proof = (n: number) => n.toString(16).padStart(64, "0");
	let handshakes = 0;
	const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
		const { id, method, params } = await req.json();
		const result = (body: unknown) => Response.json({ jsonrpc: "2.0", id, result: body });
		if (method === "initialize") {
			handshakes++;
			return result({ protocolVersion: "2025-03-26" });
		}
		if (method === "notifications/initialized") return new Response(null, { status: 202 });
		const { action, args, context } = params.arguments;
		if (action === "sessions.register") {
			const n = registrations.push(args);
			if (n <= 2) return result({ isError: true, structuredContent: { code: "forbidden" } });
			if (n === 3) { registering.resolve(); await finish.promise; }
			return result({ structuredContent: {
				session_id: n === 4 || n === 7 ? "logical-B" : "logical-A", incarnation: n, resume_secret: proof(n),
			} });
		}
		calls.push({ action, session_id: context.session_id, incarnation: context.incarnation });
		return result({ structuredContent: { items: [], has_more: false } });
	} });

	const token = join(home, "bearer");
	const timers = new Map<string, () => Promise<void>>();
	const noDelivery = () => { throw new Error("unexpected_delivery"); };
	function makeRuntime() {
		const env: Record<string, string> = {
			PI_CODING_AGENT_DIR: home, MAYHEM_MCP_URL: new URL("/mcp", peer.url).href,
			MAYHEM_BEARER_TOKEN_FILE: token, MAYHEM_WORKSPACE: "workspace", MAYHEM_PROFILE: "profile",
			MAYHEM_INTRODUCTION: "Synthetic owner", MAYHEM_PI_AUTO_POLL: "0", MAYHEM_PI_POLL_MS: "1000",
		};
		const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
		Object.assign(process.env, env);
		try {
			const runtime = createSurfaceRuntime("pi", { appendEntry: noDelivery, sendMessage: noDelivery }, (ctx, tick) => {
				const id = ctx.sessionManager.getSessionId();
				expect(timers.size).toBe(0);
				timers.set(id, tick);
				return () => { timers.delete(id); };
			});
			if (!runtime) throw new Error("missing_runtime");
			return runtime;
		} finally {
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key]; else process.env[key] = value;
			}
		}
	}
	const runtime = makeRuntime();
	const a = context("A"), b = context("B");
	const list = (ctx: typeof a) => runtime.conversation("tool", { action: "list", args: {} }, undefined, undefined, ctx);
	try {
		await writeFile(token, "synthetic", { mode: 0o600 });
		await runtime.begin(a); // The startup bind is rejected; so is the next, explicitly requested bind.
		await expect(list(a)).rejects.toThrow("forbidden");
		const old = list(a).then(() => "incorrectly completed", (error: Error) => error.message);
		await Promise.race([registering.promise, old.then(() => { throw new Error("no_explicit_rebind"); })]);
		const stopping = runtime.shutdown();
		const starting = runtime.begin(b);
		await expect(list(a)).rejects.toThrow("mayhem_inactive");
		finish.resolve();
		await Promise.all([starting, stopping]);
		expect(await old).toBe("mayhem_unavailable");
		expect([...timers.keys()]).toEqual(["B"]);
		await list(b);
		const lateHeartbeat = timers.get("B");
		if (!lateHeartbeat) throw new Error("missing_B_heartbeat");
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
		await expect(oldCommand.conversation("old" as ToolCallId, "send", { recipient_session_id: "peer", text: "old" }))
			.rejects.toThrow("mayhem_inactive");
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
		try { await runtime.shutdown(); }
		finally { await peer.stop(true); await rm(home, { recursive: true, force: true }); }
	}
});

test.each(["pi", "omp"] as const)("%s recovers an expired owner once and fences stale or uncertain outcomes", async kind => {
	const home = await mkdtemp(join(tmpdir(), "mayhem-session-recovery-"));
	const token = join(home, "token");
	let incarnation = 0;
	let heartbeatError = "";
	let registrationError = "";
	let failedHandshakes = 0;
	let releaseResume: (() => void) | undefined;
	let resumeGate: Promise<void> | undefined;
	const resumes: unknown[] = [];
	const heartbeats: number[] = [];
	const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
		const { id, method, params } = await req.json();
		const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
		const error = (code: string) => reply({ isError: true, structuredContent: { code } });
		if (method === "initialize") {
			if (failedHandshakes > 0) {
				failedHandshakes--;
				return new Response(null, { status: 503 });
			}
			return reply({ protocolVersion: "2025-03-26" });
		}
		if (method === "notifications/initialized") return new Response(null, { status: 202 });
		const { action, args, context } = params.arguments;
		if (action === "sessions.register") {
			resumes.push(args.resume_session_id);
			await resumeGate;
			if (registrationError === "lost") return new Response(null, { status: 503 });
			if (registrationError) return error(registrationError);
			incarnation++;
			return reply({ structuredContent: { session_id: "logical", incarnation, resume_secret: String(incarnation).repeat(64) } });
		}
		if (action === "sessions.heartbeat") {
			heartbeats.push(context.incarnation);
			if (heartbeatError === "offline") return new Response(null, { status: 503 });
			if (heartbeatError) return error(heartbeatError);
		}
		return reply({ structuredContent: { items: [] } });
	} });
	const env = {
		PI_CODING_AGENT_DIR: home, MAYHEM_MCP_URL: new URL("/mcp", peer.url).href,
		MAYHEM_BEARER_TOKEN_FILE: token, MAYHEM_WORKSPACE: "w", MAYHEM_PROFILE: "p",
		["MAYHEM_" + kind.toUpperCase() + "_AUTO_POLL"]: "0",
	};
	const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
	Object.assign(process.env, env);
	const ticks = new Set<() => Promise<void>>();
	let runtime: ReturnType<typeof createSurfaceRuntime> | undefined;
	try {
		await writeFile(token, "synthetic", { mode: 0o600 });
		runtime = createSurfaceRuntime(kind, { appendEntry() {}, sendMessage() {} }, (_ctx, tick) => {
			ticks.add(tick);
			return () => { ticks.delete(tick); };
		})!;
		const ctx = context("expired-native");
		await runtime.begin(ctx);
		const [oldTick] = ticks;
		heartbeatError = "offline";
		await oldTick!();
		heartbeatError = "";
		await oldTick!();
		expect(resumes).toEqual([undefined]);

		heartbeatError = "inactive_session";
		failedHandshakes = 1;
		resumeGate = new Promise(resolve => { releaseResume = resolve; });
		await Promise.all([oldTick!(), oldTick!()]);
		for (let tries = 0; resumes.length < 2 && tries < 200; tries++) await Bun.sleep(10);
		expect(resumes).toEqual([undefined, "logical"]);
		expect(ticks.size).toBe(0);
		const joined = runtime.reconnect(ctx);
		heartbeatError = "";
		releaseResume!();
		await joined;
		const [newTick] = ticks;
		await oldTick!();
		await newTick!();
		expect(heartbeats).toEqual([1, 1, 1, 2]);

		heartbeatError = "stale_incarnation";
		await newTick!();
		await runtime.begin(ctx);
		expect(ticks.size).toBe(0);
		expect(resumes.length).toBe(2);

		for (const [index, failure] of ["resume_unavailable", "lost"].entries()) {
			const next = ctx;
			next.sessionManager.getSessionId = () => "terminal-" + index;
			heartbeatError = "not_found"; // Legacy owner heartbeat only.
			registrationError = "";
			await runtime.begin(next);
			const before = resumes.length;
			registrationError = failure;
			await [...ticks][0]!();
			await expect(runtime.reconnect(next)).rejects.toThrow(failure === "lost" ? "resume_outcome_uncertain" : failure);
			await runtime.begin(next);
			expect(resumes.length).toBe(before + 1);
			expect(ticks.size).toBe(0);
		}

		ctx.sessionManager.getSessionId = () => "close-during-resume";
		registrationError = "";
		heartbeatError = "inactive_session";
		await runtime.begin(ctx);
		const attemptsBeforeClose = resumes.length;
		resumeGate = new Promise(resolve => { releaseResume = resolve; });
		await [...ticks][0]!();
		for (let tries = 0; resumes.length === attemptsBeforeClose && tries < 200; tries++) await Bun.sleep(10);
		expect(resumes.length).toBe(attemptsBeforeClose + 1);
		const closed = runtime.shutdown();
		releaseResume!();
		await closed;
		expect(ticks.size).toBe(0);
	} finally {
		releaseResume?.();
		await runtime?.shutdown();
		peer.stop(true);
		for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
		await rm(home, { recursive: true, force: true });
	}
});
