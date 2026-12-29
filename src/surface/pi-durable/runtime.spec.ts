import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { SurfaceRuntime } from "../common/runtime";
import { PiRuntime } from "../pi/runtime";
import type { DurableDraft, DurableSessionV1 } from "./interface";
import { durableSchema } from "./fixture";

function barrier() {
	const { promise, resolve } = Promise.withResolvers<void>();
	return { promise, release: resolve };
}

test.each([true, false])(
	"Durable manual result receipt survives a lost ACK and restart (notifications: %s)",
	async notifications => {
		const home = await mkdtemp(join(tmpdir(), "mayhem-durable-runtime-"));
		const file = join(home, "session.sqlite"),
			token = join(home, "token");
		const db = new Database(file);
		db.exec(durableSchema);
		let leaf: string | null = null;
		const append = (id: number, kind: string, fields: Record<string, unknown>) => {
			db.query("INSERT INTO entries VALUES (?,1,NULL,?,?)").run(
				id,
				id,
				JSON.stringify({ id, conversationId: 1, kind, ...fields }),
			);
			leaf = String(id);
		};
		append(1, "pi.user", { model: [{ role: "user", content: "fixture", timestamp: 1 }] });
		const call = (id: number, toolCallId: string) =>
			append(id, "pi.assistant", {
				model: [
					{
						role: "assistant",
						stopReason: "toolUse",
						content: [
							{
								type: "toolCall",
								name: "mayhem",
								id: toolCallId,
								arguments: { action: "inbox", args: {} },
							},
						],
					},
				],
			});
		call(2, "call-1");
		const drafts: DurableDraft[] = [];
		let notify!: (event: { entryId: number; toolName: string }) => void;
		let unsubscribed = 0;
		const port: DurableSessionV1 = {
			version: 1,
			file,
			conversationId: 1,
			isActive: () => true,
			async submit(draft) {
				drafts.push(draft);
				expect(draft.type).toBe("write");
				expect("model" in draft.entry).toBe(false);
				const id = Number(leaf) + 2;
				db.exec("BEGIN IMMEDIATE");
				append(id, draft.entry.kind, { data: draft.entry.data });
				db.query("INSERT INTO submissions VALUES (?,1,?,'done',?)").run(
					id,
					draft.requestId,
					JSON.stringify({
						id,
						conversationId: 1,
						requestId: draft.requestId,
						type: "write",
						status: "done",
						entry: id,
					}),
				);
				db.exec("COMMIT");
			},
			onToolResultCommitted(listener) {
				notify = listener;
				return () => {
					unsubscribed++;
				};
			},
		};
		const ctx = {
			durableSession: port,
			isIdle: () => false,
			sessionManager: {
				getSessionId: () => "native",
				getSessionFile: () => undefined,
				getLeafId: () => leaf,
				getBranch: () => [],
			},
		};
		const page = {
			items: [{ delivery_id: "d", message_id: "m", recipient_session_id: "peer", payload: "hello" }],
			has_more: false,
		};
		const actions: string[] = [],
			acknowledgements: Record<string, unknown>[] = [];
		let incarnation = 0;
		let acked = barrier();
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
				actions.push(action);
				if (action === "sessions.register") {
					return reply({
						structuredContent: {
							session_id: "peer",
							incarnation: ++incarnation,
							resume_secret: String(incarnation).repeat(64),
						},
					});
				}
				if (action === "inbox") {
					return reply({ structuredContent: page });
				}
				if (action === "messages.ack") {
					acknowledgements.push(args);
					acked.release();
					if (acknowledgements.length === 1) {
						return new Response(null, { status: 503 });
					}
				}
				return reply({ structuredContent: {} });
			},
		});
		const env = {
			PI_CODING_AGENT_DIR: home,
			MAYHEM_MCP_URL: new URL("/mcp", peer.url).href,
			MAYHEM_BEARER_TOKEN_FILE: token,
			MAYHEM_WORKSPACE: "w",
			MAYHEM_PROFILE: "p",
			MAYHEM_PI_AUTO_POLL: "0",
		};
		const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
		Object.assign(process.env, env);
		const make = () =>
			SurfaceRuntime.connect(
				new PiRuntime(
					{
						appendEntry() {
							throw Error("unexpected JSONL write");
						},
						sendMessage() {
							throw Error("unexpected JSONL input");
						},
					},
					() => () => {},
				),
			)!;
		let runtime = make();
		try {
			await writeFile(token, "synthetic", { mode: 0o600 });
			await runtime.begin(ctx);
			const result = await runtime.conversation(
				"call-1",
				{ action: "inbox", args: {} },
				undefined,
				undefined,
				ctx,
			);
			expect(result.details).toEqual(page);
			expect(result.content).toEqual([{ type: "text", text: JSON.stringify(page) }]);
			expect(drafts).toHaveLength(1);
			expect(acknowledgements).toHaveLength(0);
			expect(String(leaf)).toBe("4");
			append(7, "pi.tool-result", {
				model: [
					{
						role: "toolResult",
						toolName: "mayhem",
						toolCallId: "call-1",
						isError: false,
						content: [...result.content, { type: "text", text: "<harness>fixture diagnostic</harness>" }],
						timestamp: 7,
					},
				],
				data: { diagnostics: [] },
			});
			notify({ entryId: 7, toolName: "other" });
			expect(acknowledgements).toHaveLength(0);
			notify({ entryId: 7, toolName: "mayhem" });
			notify({ entryId: 7, toolName: "mayhem" });
			await acked.promise;
			expect(acknowledgements[0]).toEqual({
				delivery_id: "d",
				stage: "context_enqueued",
				evidence: {
					source: "pi_session_branch",
					host_session_id: "native",
					session_id: "peer",
					branch_id: "7",
					entry_id: "7",
					delivery_id: "d",
				},
			});
			expect(actions.filter(action => action === "inbox")).toHaveLength(1);
			const oldNotify = notify;
			await runtime.shutdown();
			expect(unsubscribed).toBe(1);
			oldNotify({ entryId: 7, toolName: "mayhem" });
			if (!notifications) {
				ctx.durableSession = { ...port, onToolResultCommitted: undefined };
			}
			acked = barrier();
			runtime = make();
			await runtime.begin(ctx);
			expect(actions.filter(action => action === "inbox")).toHaveLength(1);
			call(8, "call-2");
			await runtime.conversation("call-2", { action: "inbox", args: {} }, undefined, undefined, ctx);
			await acked.promise;
			expect(drafts).toHaveLength(1);
			expect(acknowledgements).toHaveLength(2);
			expect(acknowledgements[1]).toEqual({
				delivery_id: "d",
				stage: "context_enqueued",
				evidence: {
					source: "pi_session_branch",
					host_session_id: "native",
					session_id: "peer",
					branch_id: "8",
					entry_id: "7",
					delivery_id: "d",
				},
			});
			expect(actions.filter(action => action === "inbox")).toHaveLength(2);
		} finally {
			await runtime.shutdown();
			for (const [key, value] of previous) {
				if (value === undefined) {
					delete process.env[key];
				} else {
					process.env[key] = value;
				}
			}
			await peer.stop(true);
			db.close();
			await rm(home, { recursive: true, force: true });
		}
	},
);
