import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { BranchTarget, InboxDelivery } from "../../gateway";
import type { JournalEntryId, NativeSessionId, ToolCallId } from "../../types";
import { inboundMessage } from "../common/inbound";
import { durableSchema } from "./fixture";
import type { DurableDraft, DurableSessionV1 } from "./interface";
import { PiDurableJournal, type DurableSnapshot } from "./journal";
import { PiDurableToolResults, type DurableToolDecision, type DurableToolResults } from "./tool-results";

const nativeId = "native" as NativeSessionId;
const sessionId = "public";
const item = { delivery_id: "d", message_id: "m", payload: "hello 한글", recipient_session_id: sessionId };
const callOne = "call-one" as ToolCallId;
const callTwo = "call-two" as ToolCallId;
const manual = { kind: "manual", proof: null } satisfies DurableToolDecision;
const requestId = (deliveryId: string) => `base:${deliveryId}`;
const entryId = (id: number) => String(id) as JournalEntryId;
const evidence = (tip: number, entry: number, delivery = item.delivery_id) => ({
	source: "pi_session_branch" as const,
	host_session_id: nativeId,
	session_id: sessionId,
	branch_id: entryId(tip),
	entry_id: entryId(entry),
	delivery_id: delivery,
});

function callMessage(id = callOne, action = "inbox") {
	return {
		role: "assistant",
		stopReason: "toolUse",
		content: [{ type: "toolCall", id, name: "mayhem", arguments: { action, args: {} } }],
	};
}

function resultMessage(callId = callOne, overrides: Record<string, unknown> = {}) {
	return {
		role: "toolResult",
		toolName: "mayhem",
		toolCallId: callId,
		isError: false,
		content: [
			{ type: "text", text: JSON.stringify({ items: [item] }) },
			{ type: "text", text: "<harness>diagnostic</harness>" },
		],
		...overrides,
	};
}

type Fixture = {
	db: Database;
	host(capable?: boolean, register?: DurableSessionV1["onToolResultCommitted"]): DurableToolResults;
	inspect(callId?: ToolCallId, delivery?: InboxDelivery, host?: DurableToolResults): DurableToolDecision | null;
	entry(id: number, kind: string, fields?: Record<string, unknown>, conversation?: number): void;
	submission(id: number, key: string, entry: number, status?: string, conversation?: number): void;
	commit(draft: DurableDraft, id: number, status?: string): void;
	seed(): void;
	proofs(id: number, signal?: AbortSignal, target?: BranchTarget): Promise<unknown>;
	subscribe(notify: (id: JournalEntryId) => void): () => void;
	emit(id: number, toolName?: string): void;
};

async function withFixture(run: (fixture: Fixture) => Promise<void>) {
	const folder = mkdtempSync(join(tmpdir(), "durable-manual-result-"));
	const file = join(folder, "branch.sqlite");
	const db = new Database(file);
	try {
		db.exec(durableSchema);
		const journal = new PiDurableJournal(file);
		await journal.load();
		const target: BranchTarget = { nativeId, file, leaf: null };
		const signal = new AbortController().signal;
		const read = <T>(branch: BranchTarget, cancel: AbortSignal, inspect: (snapshot: DurableSnapshot) => T) => {
			try {
				return branch.nativeId === nativeId && branch.file === file && !cancel.aborted
					? journal.read(cancel, inspect)
					: null;
			} catch {
				return null;
			}
		};
		let listener: ((event: { entryId: number; toolName: string }) => void) | undefined;
		const host: Fixture["host"] = (capable = true, register) => {
			const port: DurableSessionV1 = {
				version: 1,
				file,
				conversationId: 1,
				isActive: () => true,
				async submit() {
					throw new Error("fixture commits only returned drafts");
				},
				...(capable && {
					onToolResultCommitted:
						register ??
						(notify => {
							listener = notify;
							return () => {}; // Simulate a callback already dispatched when the port unsubscribes.
						}),
				}),
			};
			return new PiDurableToolResults({
				port,
				nativeId,
				sessionId,
				requestId,
				read: async (...args) => read(...args),
				evidence,
			});
		};
		const main = host();
		const toolResults = main.toolResults;
		if (!toolResults) {
			throw new Error("missing result capability");
		}
		const inspect: Fixture["inspect"] = (id, delivery = item, factory = main) => {
			const incoming = inboundMessage(delivery);
			if (!incoming) {
				throw new Error("invalid fixture delivery");
			}
			return read(target, signal, snapshot => factory.inspect(snapshot, delivery, incoming.content, id));
		};
		const entry: Fixture["entry"] = (id, kind, fields = {}, conversationId = 1) => {
			db.query("INSERT INTO entries VALUES (?, ?, ?, ?, ?)").run(
				id,
				conversationId,
				typeof fields.head === "number" ? fields.head : null,
				id,
				JSON.stringify({ ...fields, id, conversationId, kind }),
			);
		};
		const submission: Fixture["submission"] = (id, key, entry, status = "done", conversationId = 1) => {
			db.query("INSERT INTO submissions VALUES (?, ?, ?, ?, ?)").run(
				id,
				conversationId,
				key,
				status,
				JSON.stringify({ id, conversationId, requestId: key, type: "write", status, entry }),
			);
		};
		const commit: Fixture["commit"] = (draft, id, status) => {
			if (draft.type !== "write") {
				throw new Error("manual turned into an input");
			}
			db.transaction(() => {
				entry(id, draft.entry.kind, { data: draft.entry.data, model: draft.entry.model });
				submission(id, draft.requestId, id, status);
			})();
		};
		await run({
			db,
			host,
			inspect,
			entry,
			submission,
			commit,
			seed() {
				entry(2, "pi.assistant", { model: [callMessage()] });
				const decision = inspect(callOne);
				if (decision?.kind !== "manual" || !decision.draft) {
					throw new Error("expected a first marker draft");
				}
				commit(decision.draft, 4);
			},
			proofs: (id, cancel = signal, branch = target) => toolResults.proofs(branch, entryId(id), cancel),
			subscribe: notify => toolResults.subscribe(notify),
			emit: (id, toolName = "mayhem") => listener?.({ toolName, entryId: id }),
		});
	} finally {
		db.close();
		rmSync(folder, { recursive: true, force: true });
	}
}

test("manual admission stores only the stable delivery-keyed marker; general admissions stay on the core path", () =>
	withFixture(async f => {
		f.entry(2, "pi.assistant", { model: [callMessage()] });
		const content = inboundMessage(item)?.content;
		if (!content) {
			throw new Error("missing fixture content");
		}
		const decision = f.inspect(callOne);
		expect(decision).toEqual({
			...manual,
			draft: {
				type: "write",
				requestId: "base:d",
				entry: {
					kind: "mayhem.inbox.intent",
					data: {
						version: 1,
						nativeSessionId: nativeId,
						sessionId,
						deliveryId: "d",
						messageId: "m",
						callEntryId: 2,
						toolCallId: callOne,
						contentHash: createHash("sha256").update(content, "utf8").digest("hex"),
					},
				},
			},
		});
		expect(f.inspect()).toEqual({ kind: "core" });
		expect(f.inspect(callOne, item, f.host(false))).toEqual({ kind: "core" });
		expect(f.inspect("" as ToolCallId)).toEqual(manual);
		expect(f.inspect(callTwo)).toEqual(manual);
		f.entry(3, "mayhem.inbox");
		f.submission(4, "base:d", 3);
		expect(f.inspect(callOne)).toEqual({ kind: "core" });
	}));

test.each(["missing", "failed", "compacted", "truncated", "omitted", "summarized"])(
	"%s result recovers only through a fresh explicit call, then replays read-only",
	state =>
		withFixture(async f => {
			f.seed();
			if (state !== "missing") {
				f.entry(5, "pi.tool-result", {
					model: [
						resultMessage(callOne, {
							isError: state === "failed",
							...(state === "truncated" && {
								content: [{ type: "text", text: '{"items":[{"delivery_id":"d"' }],
							}),
						}),
					],
				});
			}
			if (state === "compacted") {
				f.entry(6, "pi.reset", { head: 6 });
			}
			if (state === "omitted") {
				f.entry(6, "pi.edit", { edits: [{ action: "omit", target: 5 }] });
			}
			if (state === "summarized") {
				f.entry(6, "pi.edit", {
					edits: [
						{
							action: "replace",
							target: 5,
							messages: [
								resultMessage(callOne, {
									content: [{ type: "text", text: "One peer delivery received." }],
								}),
							],
						},
					],
				});
			}
			await expect(f.proofs(5)).resolves.toEqual([]);
			expect(f.inspect()).toEqual(manual);
			expect(f.inspect(callOne)).toEqual(manual);
			const laterCall = state === "omitted" ? callOne : callTwo;
			f.entry(8, "pi.assistant", { model: [callMessage(laterCall)] });
			expect(f.inspect()).toEqual(manual);
			expect(f.inspect(laterCall, item, f.host(false))).toEqual(manual);
			expect(f.inspect(laterCall, { ...item, payload: "changed" })).toEqual(manual);
			expect(f.inspect(laterCall, { ...item, message_id: "changed" })).toEqual(manual);
			expect(f.inspect(laterCall, { ...item, recipient_session_id: "other" })).toEqual(manual);
			const retry = f.inspect(laterCall);
			if (retry?.kind !== "manual" || retry.draft?.type !== "write") {
				throw new Error("expected a metadata-only retry");
			}
			const hash = createHash("sha256")
				.update(JSON.stringify([8, laterCall]), "utf8")
				.digest("hex");
			expect(retry.draft.requestId).toBe(`base:d:tool:${hash}`);
			expect(retry.draft.entry.model).toBeUndefined();
			f.commit(retry.draft, 9);
			expect(f.inspect(laterCall)).toEqual(manual);
			await expect(f.proofs(9)).resolves.toEqual([]);
			f.entry(11, "pi.tool-result", { model: [resultMessage(laterCall)] });
			await expect(f.proofs(11)).resolves.toEqual([evidence(11, 11)]);
			const restarted = f.host(false);
			expect(restarted.toolResults).toBeUndefined();
			expect(f.inspect(undefined, item, restarted)).toEqual({ kind: "manual", proof: evidence(11, 11) });
			expect(f.inspect(laterCall, item, restarted)).toEqual({ kind: "manual", proof: evidence(11, 11) });
			expect(f.db.query("SELECT COUNT(*) AS n FROM submissions").get()).toEqual({ n: 2 });
		}),
);

test("reused call IDs keep proof ownership in their own active assistant rounds", () =>
	withFixture(async f => {
		f.seed();
		f.entry(7, "pi.tool-result", { model: [resultMessage()] });
		f.entry(8, "pi.assistant", { model: [callMessage()] });
		const second = { ...item, delivery_id: "other" };
		const decision = f.inspect(callOne, second);
		if (decision?.kind !== "manual" || decision.draft?.type !== "write") {
			throw new Error("latest call should admit the second delivery");
		}
		expect(decision.draft.entry.data.callEntryId).toBe(8);
		f.commit(decision.draft, 9);
		f.entry(11, "pi.tool-result", {
			model: [
				resultMessage(callOne, {
					content: [{ type: "text", text: JSON.stringify({ items: [second, item] }) }],
				}),
			],
		});
		await expect(f.proofs(7)).resolves.toEqual([evidence(11, 7)]);
		await expect(f.proofs(11)).resolves.toEqual([evidence(11, 11, "other")]);
		expect(f.inspect()).toEqual({ kind: "manual", proof: evidence(11, 7) });
		expect(f.inspect(undefined, second)).toEqual({ kind: "manual", proof: evidence(11, 11, "other") });
	}));

test("the current head's assistant model is not a later native tool round or receipt owner", () =>
	withFixture(async f => {
		f.seed();
		f.entry(6, "pi.head", { head: 2, model: [callMessage(callTwo)] });
		f.entry(7, "pi.tool-result", { model: [resultMessage()] });
		await expect(f.proofs(7)).resolves.toEqual([evidence(7, 7)]);
		expect(f.inspect()).toEqual({ kind: "manual", proof: evidence(7, 7) });
		f.entry(8, "pi.tool-result", { model: [resultMessage(callTwo)] });
		await expect(f.proofs(8)).resolves.toEqual([]);
		f.entry(9, "pi.assistant", { model: [callMessage(callTwo)] });
		const decision = f.inspect(callTwo, { ...item, delivery_id: "other" });
		if (decision?.kind !== "manual" || !decision.draft) {
			throw new Error("expected the native call's metadata marker");
		}
		expect(decision.draft.entry.data.callEntryId).toBe(9);
	}));

test("omitting a newer assistant cannot transfer its result to an earlier marker with the same call ID", () =>
	withFixture(async f => {
		f.seed();
		f.entry(6, "pi.assistant", { model: [callMessage()] });
		f.entry(7, "pi.tool-result", { model: [resultMessage()] });
		f.entry(8, "pi.edit", { edits: [{ action: "omit", target: 6 }] });
		await expect(f.proofs(7)).resolves.toEqual([]);
		expect(f.inspect()).toEqual(manual);
		expect(f.inspect(callOne, { ...item, delivery_id: "new" })).toEqual(manual);
		f.entry(9, "pi.assistant", { model: [callMessage(callTwo)] });
		const retry = f.inspect(callTwo);
		if (retry?.kind !== "manual" || !retry.draft) {
			throw new Error("expected a fresh metadata retry");
		}
		f.commit(retry.draft, 10);
		f.entry(11, "pi.tool-result", { model: [resultMessage(callTwo)] });
		await expect(f.proofs(11)).resolves.toEqual([evidence(11, 11)]);
	}));

test("a replacement that changes result identity cannot prove or authorize a retry", () =>
	withFixture(async f => {
		f.seed();
		f.entry(5, "pi.tool-result", { model: [resultMessage()] });
		f.entry(6, "pi.edit", {
			edits: [{ action: "replace", target: 5, messages: [resultMessage(callOne, { toolName: "other" })] }],
		});
		f.entry(8, "pi.assistant", { model: [callMessage(callTwo)] });
		await expect(f.proofs(5)).resolves.toEqual([]);
		expect(f.inspect()).toEqual(manual);
		expect(f.inspect(callTwo)).toEqual(manual);
	}));

test("commit callbacks are signals only; the read connection ignores pre-commit and stopped notifications", () =>
	withFixture(async f => {
		f.seed();
		const signals: JournalEntryId[] = [];
		const stop = f.subscribe(id => signals.push(id));
		f.emit(7, "other");
		f.emit(0);
		f.db.exec("BEGIN IMMEDIATE");
		f.entry(7, "pi.tool-result", { model: [resultMessage()] });
		f.emit(7);
		expect(signals).toEqual([entryId(7)]);
		await expect(f.proofs(7)).resolves.toEqual([]);
		f.db.exec("COMMIT");
		await expect(f.proofs(7)).resolves.toEqual([evidence(7, 7)]);
		await expect(
			f.proofs(7, undefined, { nativeId: "other" as NativeSessionId, file: "elsewhere", leaf: null }),
		).resolves.toEqual([]);
		stop();
		f.emit(7);
		expect(signals).toEqual([entryId(7)]);
		const cancel = new AbortController();
		const queued = f.proofs(7, cancel.signal);
		cancel.abort();
		await expect(queued).resolves.toEqual([]);
		expect(f.inspect(undefined, item, f.host(false))).toEqual({ kind: "manual", proof: evidence(7, 7) });
		expect(f.db.query("SELECT COUNT(*) AS n FROM submissions").get()).toEqual({ n: 1 });
	}));

const rejected: [string, (f: Fixture) => void][] = [
	["wrong tool call", f => f.entry(7, "pi.tool-result", { model: [resultMessage(callTwo)] })],
	["wrong tool name", f => f.entry(7, "pi.tool-result", { model: [resultMessage(callOne, { toolName: "other" })] })],
	["wrong conversation", f => f.entry(7, "pi.tool-result", { model: [resultMessage()] }, 2)],
	[
		"details or diagnostic only",
		f =>
			f.entry(7, "pi.tool-result", {
				model: [
					resultMessage(callOne, {
						content: [
							{ type: "text", text: "not JSON" },
							{ type: "text", text: JSON.stringify({ items: [item] }) },
						],
						details: { items: [item] },
					}),
				],
			}),
	],
	[
		"duplicate delivery",
		f =>
			f.entry(7, "pi.tool-result", {
				model: [
					resultMessage(callOne, {
						content: [{ type: "text", text: JSON.stringify({ items: [item, { delivery_id: "d" }] }) }],
					}),
				],
			}),
	],
	[
		"different payload",
		f =>
			f.entry(7, "pi.tool-result", {
				model: [
					resultMessage(callOne, {
						content: [
							{ type: "text", text: JSON.stringify({ items: [{ ...item, payload: "different" }] }) },
						],
					}),
				],
			}),
	],
	[
		"different message ID",
		f =>
			f.entry(7, "pi.tool-result", {
				model: [
					resultMessage(callOne, {
						content: [
							{ type: "text", text: JSON.stringify({ items: [{ ...item, message_id: "different" }] }) },
						],
					}),
				],
			}),
	],
	[
		"different recipient",
		f =>
			f.entry(7, "pi.tool-result", {
				model: [
					resultMessage(callOne, {
						content: [
							{
								type: "text",
								text: JSON.stringify({ items: [{ ...item, recipient_session_id: "other" }] }),
							},
						],
					}),
				],
			}),
	],
	[
		"result in a later assistant round without its own marker",
		f => {
			f.entry(6, "pi.assistant", { model: [callMessage()] });
			f.entry(7, "pi.tool-result", { model: [resultMessage()] });
		},
	],
	[
		"duplicate tool call in the same assistant",
		f => {
			f.db.exec(
				"UPDATE entries SET record=json_insert(record, '$.model[0].content[#]', json_extract(record, '$.model[0].content[0]')) WHERE id=2",
			);
			f.entry(7, "pi.tool-result", { model: [resultMessage()] });
		},
	],
	[
		"duplicate result",
		f => {
			f.entry(7, "pi.tool-result", { model: [resultMessage()] });
			f.entry(8, "pi.tool-result", { model: [resultMessage()] });
		},
	],
	[
		"intervening assistant contribution",
		f => {
			f.entry(5, "custom.entry", { model: [{ role: "assistant", content: [], stopReason: "stop" }] });
			f.entry(7, "pi.tool-result", { model: [resultMessage()] });
		},
	],
	["result before marker", f => f.entry(3, "pi.tool-result", { model: [resultMessage()] })],
	[
		"edited call arguments",
		f => {
			f.entry(7, "pi.tool-result", { model: [resultMessage()] });
			f.entry(8, "pi.edit", {
				edits: [{ action: "replace", target: 2, messages: [callMessage(callOne, "list")] }],
			});
		},
	],
	[
		"omitted result",
		f => {
			f.entry(7, "pi.tool-result", { model: [resultMessage()] });
			f.entry(8, "pi.edit", { edits: [{ action: "omit", target: 7 }] });
		},
	],
	[
		"head outside the call",
		f => {
			f.entry(7, "pi.tool-result", { model: [resultMessage()] });
			f.entry(8, "pi.reset", { head: 8 });
		},
	],
	[
		"marker with model contribution",
		f => {
			f.db.exec("UPDATE entries SET record=json_set(record, '$.model', json('[]')) WHERE id=4");
			f.entry(7, "pi.tool-result", { model: [resultMessage()] });
		},
	],
	[
		"marker as head",
		f => {
			f.db.exec("UPDATE entries SET head=2, record=json_set(record, '$.head', 2) WHERE id=4");
			f.entry(7, "pi.tool-result", { model: [resultMessage()] });
		},
	],
	[
		"marker with edits",
		f => {
			f.db.exec("UPDATE entries SET record=json_set(record, '$.edits', json('[]')) WHERE id=4");
			f.entry(7, "pi.tool-result", { model: [resultMessage()] });
		},
	],
];

test.each(rejected)("%s cannot prove a delivery from either recovery path", (_reason, arrange) =>
	withFixture(async f => {
		f.seed();
		arrange(f);
		for (const id of [3, 7, 8]) {
			await expect(f.proofs(id)).resolves.toEqual([]);
		}
		expect(f.inspect()).toEqual(manual);
	}),
);

test("queued or duplicate base admission cannot yield proofs or retries", () =>
	withFixture(async f => {
		f.seed();
		f.db.exec("UPDATE submissions SET status='queued', record=json_set(record, '$.status', 'queued') WHERE id=4");
		f.entry(7, "pi.tool-result", { model: [resultMessage()] });
		f.entry(8, "pi.assistant", { model: [callMessage(callTwo)] });
		await expect(f.proofs(7)).resolves.toEqual([]);
		expect(f.inspect(callTwo)).toBeNull();
		f.db.exec("UPDATE submissions SET status='done', record=json_set(record, '$.status', 'done') WHERE id=4");
		f.submission(9, "base:d", 4);
		await expect(f.proofs(7)).resolves.toEqual([]);
		expect(f.inspect(callTwo)).toBeNull();
	}));

test.each(["throws", "malformed"])("subscription that %s blocks new markers, not core or read-only recovery", failure =>
	withFixture(async f => {
		f.seed();
		f.entry(5, "pi.tool-result", { model: [resultMessage()] });
		f.entry(7, "pi.assistant", { model: [callMessage(callTwo)] });
		const host = f.host(true, notify => {
			notify({ entryId: 9, toolName: "mayhem" });
			if (failure === "throws") {
				throw new Error("subscription failed");
			}
			return null as unknown as () => void;
		});
		const toolResults = host.toolResults;
		if (!toolResults) {
			throw new Error("missing result capability");
		}
		const fresh = { ...item, delivery_id: "fresh" };
		expect(f.inspect(callTwo, fresh, host)).toMatchObject({ draft: { requestId: "base:fresh" } });
		const signals: string[] = [];
		expect(() => toolResults.subscribe(id => signals.push(id))).toThrow(
			failure === "throws" ? "subscription failed" : "Invalid Durable tool result subscription",
		);
		expect(signals).toEqual([]);
		expect(f.inspect(callTwo, fresh, host)).toEqual(manual);
		expect(f.inspect(undefined, fresh, host)).toEqual({ kind: "core" });
		expect(f.inspect(callTwo, item, host)).toEqual({ kind: "manual", proof: evidence(7, 5) });
		expect(f.inspect(undefined, item, host)).toEqual({ kind: "manual", proof: evidence(7, 5) });
	}),
);

test.each(["aborted", "error", "deferred"])(
	"an assistant with %s stop reason does not separate an inbox call from its result",
	stopReason =>
		withFixture(async f => {
			f.seed();
			f.entry(5, "pi.assistant", { model: [{ role: "assistant", content: [], stopReason }] });
			f.entry(7, "pi.tool-result", { model: [resultMessage()] });
			await expect(f.proofs(7)).resolves.toEqual([evidence(7, 7)]);
		}),
);
