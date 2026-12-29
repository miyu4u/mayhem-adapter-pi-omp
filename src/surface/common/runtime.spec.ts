import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { ToolCallId } from "../../types";
import type { SurfaceContext, ToolOutput } from "../interface";
import { OmpRuntime } from "../oh-my-pi/runtime";
import { PiRuntime } from "../pi/runtime";
import { SurfaceRuntime } from "./runtime";
import { context } from "./runtime-fixture";

const runtimes = { pi: PiRuntime, omp: OmpRuntime };

test.each(["pi", "omp"] as const)(
	"%s exposes ask and status outcomes without unrequested calls, including on reconnect",
	async kind => {
		const home = await mkdtemp(join(tmpdir(), "mayhem-request-outcomes-"));
		const token = join(home, "token");
		const calls: { name: string; action: string; args: unknown }[] = [];
		let outcome: Record<string, unknown> = {};
		let failAsk = false;
		let readingHistory = false;
		let refuse: Record<string, unknown> | undefined;
		let incarnation = 0;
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
				const { action, args } = params.arguments;
				if (action === "sessions.register") {
					incarnation++;
					return reply({
						structuredContent: {
							session_id: "peer",
							incarnation,
							resume_secret: String(incarnation).repeat(64),
						},
					});
				}
				calls.push({ name: params.name, action, args });
				if (refuse) {
					return reply({ isError: true, structuredContent: refuse });
				}
				if (readingHistory && action === "messages.read") {
					return reply({ structuredContent: { items: [], has_more: false } });
				}
				if (readingHistory && action === "status") {
					return reply({ structuredContent: { request_id: args.request_id, status: "accepted" } });
				}
				if (action === "ask" && failAsk) {
					return new Response(null, { status: 503 });
				}
				return reply({
					structuredContent: action === "rpc.lookup" ? { outcome: "found", record: outcome } : outcome,
				});
			},
		});
		const env = {
			PI_CODING_AGENT_DIR: home,
			MAYHEM_MCP_URL: new URL("/mcp", peer.url).href,
			MAYHEM_BEARER_TOKEN_FILE: token,
			MAYHEM_WORKSPACE: "w",
			MAYHEM_PROFILE: "p",
			[`MAYHEM_${kind.toUpperCase()}_AUTO_POLL`]: "0",
		};
		const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
		Object.assign(process.env, env);
		let runtime: SurfaceRuntime<SurfaceContext> | undefined;
		try {
			await writeFile(token, "synthetic", { mode: 0o600 });
			runtime = SurfaceRuntime.connect(
				new runtimes[kind]({ appendEntry() {}, sendMessage() {} }, () => () => {}),
			)!;
			const ctx = context("outcomes");
			await runtime.begin(ctx);
			// SDKs retain each execute callback without its original receiver.
			const { conversation, operations } = runtime;
			const run = (id: string, action: "send" | "ask" | "status" | "inbox", args: Record<string, unknown>) =>
				conversation(id, { action, args }, undefined, undefined, ctx);
			const expectResult = (result: ToolOutput, expected: Record<string, unknown>) => {
				expect(result.details).toEqual(expected);
				expect(result.content).toEqual([{ type: "text", text: JSON.stringify(expected) }]);
			};
			const lookup = { action: "messages.status", args: { message_id: "sent" } };
			outcome = { message_id: "sent", status: "delivered" };
			expectResult(await operations("lookup", lookup, undefined, undefined, ctx), outcome);
			expect(calls.splice(0)).toEqual([{ name: "mayhem_ops", ...lookup }]);

			const args = { recipient_session_id: "other", text: "review" };
			const receipt = { request_id: "original", status: "accepted", receipt: { id: "receipt" } };
			outcome = { ...receipt, token: "private" };
			expectResult(await run("ask-1", "ask", args), receipt);
			expect(calls.splice(0)).toEqual([{ name: "mayhem", action: "ask", args }]);

			for (const value of [
				{ status: "accepted" },
				{ status: "running" },
				{ status: "cancel_requested" },
				{ status: "succeeded" },
				{ status: "succeeded", result: "Partial review: FAQ still open." },
				{ status: "succeeded", result: null },
				{ status: "failed", error: "declined" },
				{ status: "cancelled" },
				{ status: "uncertain" },
			]) {
				outcome = { request_id: "original", ...value, receipt: { id: "receipt" } };
				expectResult(await run(`status-${value.status}`, "status", { request_id: "original" }), outcome);
				expect(calls.splice(0)).toEqual([
					{ name: "mayhem", action: "status", args: { request_id: "original" } },
				]);
			}
			expectResult(await run("ask-1", "ask", args), receipt);
			expect(calls.splice(0)).toEqual([]);

			// Recovery performs its required lookup, but adds no status request or guidance.
			failAsk = true;
			outcome = { request_id: "recovered" };
			expectResult(await run("ask-2", "ask", args), outcome);
			expect(calls.splice(0)).toEqual([
				{ name: "mayhem", action: "ask", args },
				{
					name: "mayhem_ops",
					action: "rpc.lookup",
					args: {
						target_session_id: "other",
						operation: "conversation.ask",
						payload: "review",
					},
				},
			]);
			readingHistory = true;
			expect(await (await runtime.openCommand(ctx)).history()).toEqual({
				rows: {
					pending: [
						{ id: "original", status: "accepted" },
						{ id: "recovered", status: "accepted" },
					],
					completed: [],
					unavailable: [],
				},
				notes: [],
			});
			readingHistory = false;
			expect(calls.splice(0)).toEqual([
				{ name: "mayhem_ops", action: "messages.read", args: { include_acked: true } },
				{ name: "mayhem", action: "status", args: { request_id: "original" } },
				{ name: "mayhem", action: "status", args: { request_id: "recovered" } },
			]);

			outcome = {
				items: [
					{
						delivery_id: "d1",
						message_id: "m1",
						payload: {
							kind: "rpc.request",
							operation: "conversation.ask",
							request_id: "r1",
							payload: "first",
						},
					},
					{
						delivery_id: "d2",
						message_id: "m2",
						payload: {
							kind: "rpc.request",
							operation: "conversation.ask",
							request_id: "r2",
							payload: "second",
						},
						mayhem_reply_guidance: "broker data",
					},
					{ delivery_id: "d3", message_id: "m3", payload: "one-way" },
				],
				next_cursor: "next",
				has_more: true,
			};
			const manual = await runtime.conversation(
				"manual",
				{ action: "inbox", args: {} },
				undefined,
				undefined,
				ctx,
			);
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
			expect(calls.splice(0)).toEqual([
				{ name: "mayhem", action: "inbox", args: { cursor: blocked.resume_cursor } },
			]);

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
				if (value === undefined) {
					delete process.env[key];
				} else {
					process.env[key] = value;
				}
			}
			await peer.stop(true);
			await rm(home, { recursive: true, force: true });
		}
	},
);

test.each([
	["pi", "initialize"],
	["omp", "initialize"],
	["pi", "sessions.register"],
	["omp", "sessions.register"],
] as const)("%s command after a 503 on %s", async (kind, unavailable) => {
	const home = await mkdtemp(join(tmpdir(), "mayhem-optional-intro-"));
	const token = join(home, "token");
	const registrations: Record<string, unknown>[] = [];
	const lists: unknown[] = [];
	const topicCalls: unknown[] = [];
	let handshakes = 0;
	const peer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const { id, method, params } = await req.json();
			const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
			if (method === "initialize") {
				if (++handshakes === 1 && unavailable === method) {
					return new Response(null, { status: 503 });
				}
				return reply({ protocolVersion: "2025-03-26" });
			}
			if (method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}
			const { action, args } = params.arguments;
			if (action === "sessions.register") {
				registrations.push(args);
				if (unavailable === action) {
					return new Response(null, { status: 503 });
				}
				return reply({
					structuredContent: { session_id: "peer", incarnation: 1, resume_secret: "1".repeat(64) },
				});
			}
			if (action === "list") {
				lists.push(params.arguments.context);
			}
			if (action === "topics.subscribe") {
				topicCalls.push({ name: params.name, ...params.arguments });
			}
			return reply({ structuredContent: { items: [] } });
		},
	});
	const env: Record<string, string | undefined> = {
		PI_CODING_AGENT_DIR: home,
		MAYHEM_MCP_URL: new URL("/mcp", peer.url).href,
		MAYHEM_BEARER_TOKEN_FILE: token,
		MAYHEM_WORKSPACE: "w",
		MAYHEM_PROFILE: "p",
		MAYHEM_INTRODUCTION: undefined,
		[`MAYHEM_${kind.toUpperCase()}_AUTO_POLL`]: "0",
	};
	const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}
	let runtime: SurfaceRuntime<SurfaceContext> | undefined;
	try {
		await writeFile(token, "synthetic", { mode: 0o600 });
		runtime = SurfaceRuntime.connect(new runtimes[kind]({ appendEntry() {}, sendMessage() {} }, () => () => {}));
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
		const { topics } = runtime!;
		await topics("topic", { action: "topics.subscribe", args: { topic: "updates" } }, undefined, undefined, ctx);
		expect(topicCalls).toEqual([
			{
				name: "mayhem_ops",
				action: "topics.subscribe",
				args: { topic: "updates" },
				context: expect.objectContaining({ session_id: "peer", incarnation: 1 }),
			},
		]);
		expect(() =>
			topics(
				"bad",
				{
					action: "topics.ack",
					args: {
						subscription_id: "sub",
						delivery_id: "delivery",
						stage: "processed",
					},
				},
				undefined,
				undefined,
				ctx,
			),
		).toThrow("invalid_input");
		expect(handshakes).toBe(2);
		expect(registrations).toHaveLength(1);
		expect(registrations[0]).not.toHaveProperty("introduction");
		expect(lists).toHaveLength(2);
		for (const binding of lists) {
			expect(binding).toMatchObject({ session_id: "peer", incarnation: 1 });
		}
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
});

test.each(["pi", "omp"] as const)(
	"%s recovers an expired owner once and fences stale or uncertain outcomes",
	async kind => {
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
		const peer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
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
				if (method === "notifications/initialized") {
					return new Response(null, { status: 202 });
				}
				const { action, args, context } = params.arguments;
				if (action === "sessions.register") {
					resumes.push(args.resume_session_id);
					await resumeGate;
					if (registrationError === "lost") {
						return new Response(null, { status: 503 });
					}
					if (registrationError) {
						return error(registrationError);
					}
					incarnation++;
					return reply({
						structuredContent: {
							session_id: "logical",
							incarnation,
							resume_secret: String(incarnation).repeat(64),
						},
					});
				}
				if (action === "sessions.heartbeat") {
					heartbeats.push(context.incarnation);
					if (heartbeatError === "offline") {
						return new Response(null, { status: 503 });
					}
					if (heartbeatError) {
						return error(heartbeatError);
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
			["MAYHEM_" + kind.toUpperCase() + "_AUTO_POLL"]: "0",
		};
		const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
		Object.assign(process.env, env);
		const ticks = new Set<() => Promise<void>>();
		let runtime: SurfaceRuntime<SurfaceContext> | undefined;
		try {
			await writeFile(token, "synthetic", { mode: 0o600 });
			runtime = SurfaceRuntime.connect(
				new runtimes[kind]({ appendEntry() {}, sendMessage() {} }, (_ctx, tick) => {
					ticks.add(tick);
					return () => {
						ticks.delete(tick);
					};
				}),
			)!;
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
			resumeGate = new Promise(resolve => {
				releaseResume = resolve;
			});
			await Promise.all([oldTick!(), oldTick!()]);
			for (let tries = 0; resumes.length < 2 && tries < 200; tries++) {
				await Bun.sleep(10);
			}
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
				await expect(runtime.reconnect(next)).rejects.toThrow(
					failure === "lost" ? "resume_outcome_uncertain" : failure,
				);
				await runtime.begin(next);
				expect(resumes.length).toBe(before + 1);
				expect(ticks.size).toBe(0);
			}

			ctx.sessionManager.getSessionId = () => "close-during-resume";
			registrationError = "";
			heartbeatError = "inactive_session";
			await runtime.begin(ctx);
			const attemptsBeforeClose = resumes.length;
			resumeGate = new Promise(resolve => {
				releaseResume = resolve;
			});
			await [...ticks][0]!();
			for (let tries = 0; resumes.length === attemptsBeforeClose && tries < 200; tries++) {
				await Bun.sleep(10);
			}
			expect(resumes.length).toBe(attemptsBeforeClose + 1);
			const closed = runtime.shutdown();
			releaseResume!();
			await closed;
			expect(ticks.size).toBe(0);
		} finally {
			releaseResume?.();
			await runtime?.shutdown();
			peer.stop(true);
			for (const [key, value] of previous) {
				if (value === undefined) {
					delete process.env[key];
				} else {
					process.env[key] = value;
				}
			}
			await rm(home, { recursive: true, force: true });
		}
	},
);
