import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { JournalEntryId, MayhemSessionId } from "../../types";
import { durableRequestId, PiDurableBranch } from "./branch";
import { durableSchema } from "./fixture";
import type { DurableDraft, DurableSessionV1 } from "./interface";
import { PiDurableJournal, type DurableSnapshot } from "./journal";
import { selectPiJournal } from "./validation";

const scope = { endpoint: "https://broker.example/mcp", workspace: "workspace", profile: "profile" };
const publicId = "public" as MayhemSessionId;

test("only an explicit valid root port selects SQLite for Pi", () => {
	const file = "/tmp/durable.sqlite";
	const port: DurableSessionV1 = { version: 1, file, conversationId: 1, isActive: () => true, async submit() {} };
	expect(selectPiJournal(port, undefined)).toBe(port);
	expect(selectPiJournal(port, file)).toBe(port);
	expect(selectPiJournal(undefined, undefined)).toBe("jsonl");
	expect(selectPiJournal(undefined, "/tmp/legacy.jsonl")).toBe("jsonl");
	for (const [candidate, path] of [
		[undefined, file],
		[port, "/tmp/another.sqlite"],
		[port, "/tmp/legacy.jsonl"],
		[{ ...port, version: 2 }, file],
		[{ ...port, conversationId: 2 }, file],
		[{ ...port, file: "relative.sqlite" }, undefined],
		[{ ...port, file: "/tmp/db.jsonl" }, undefined],
		[{ ...port, submit: undefined }, file],
		[{ ...port, onToolResultCommitted: null }, file],
		[null, file],
	] as const) {
		expect(selectPiJournal(candidate, path)).toBeNull();
	}
});

test("request identity uses the stable UTF-8 scope tuple, not invocation state", () => {
	const request = durableRequestId(scope, "native", publicId, "d-한글");
	expect(request).toBe("mayhem.inbox.v1:ef64d0497049d0565f56781cad9a46239fe9ec01b6de147e0087692a6d114157");
	for (const field of ["endpoint", "workspace", "profile"] as const) {
		expect(durableRequestId({ ...scope, [field]: "other" }, "native", publicId, "d-한글")).not.toBe(request);
	}
	expect(durableRequestId(scope, "other", publicId, "d-한글")).not.toBe(request);
	expect(durableRequestId(scope, "native", "other", "d-한글")).not.toBe(request);
	expect(durableRequestId(scope, "native", publicId, "other")).not.toBe(request);
});

test("rejects obsolete ports, malformed and regressed leaves, and replacement files at the same path", () => {
	const dir = mkdtempSync(join(tmpdir(), "mayhem-durable-owner-"));
	try {
		const file = join(dir, "session.sqlite");
		writeFileSync(file, "");
		let active = true,
			nativeId = "native",
			leaf = "2";
		const port: DurableSessionV1 = {
			version: 1,
			file,
			conversationId: 1,
			isActive: () => active,
			async submit() {},
		};
		const ctx = {
			durableSession: port,
			isIdle: () => true,
			sessionManager: {
				getSessionId: () => nativeId,
				getSessionFile: () => undefined,
				getLeafId: () => leaf,
				getBranch: () => [],
			},
		};
		const host = new PiDurableBranch(ctx, publicId, scope);
		const target = host.capture()!;
		expect(target).toMatchObject({ nativeId: "native", file, leaf: "2" });
		leaf = "5";
		expect(host.isCurrent(target)).toBe(true);
		expect(host.isCurrent(target, "2" as JournalEntryId)).toBe(false);
		leaf = "1";
		expect(host.isCurrent(target)).toBe(false);
		for (const invalid of ["02", "2e1", "0", "-1", "9007199254740992"]) {
			leaf = invalid;
			expect(host.capture()).toBeNull();
		}
		leaf = "5";
		active = false;
		expect(host.capture()).toBeNull();
		active = true;
		nativeId = "other";
		expect(host.capture()).toBeNull();
		nativeId = "native";
		ctx.durableSession = { ...port };
		expect(host.capture()).toBeNull();
		ctx.durableSession = port;
		const saved = join(dir, "old.sqlite");
		const beforeFirstCapture = new PiDurableBranch(ctx, publicId, scope);
		renameSync(file, saved);
		expect(host.capture()).toBeNull();
		const whileMissing = new PiDurableBranch(ctx, publicId, scope);
		symlinkSync(saved, file);
		expect(host.capture()).toBeNull();
		rmSync(file);
		writeFileSync(file, "");
		expect(host.capture()).toBeNull();
		expect(beforeFirstCapture.capture()).toBeNull();
		expect(whileMissing.capture()).toBeNull();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

async function withDatabase<T>(run: (fixture: { file: string; db: Database }) => Promise<T>): Promise<T> {
	const dir = mkdtempSync(join(tmpdir(), "mayhem-durable-wal-"));
	const file = join(dir, "session.sqlite");
	const db = new Database(file);
	try {
		db.exec(durableSchema);
		db.exec(`
	CREATE INDEX entriesByConversation ON entries(conversation_id, id DESC);
	CREATE INDEX entryHeadsByConversation ON entries(conversation_id, id DESC) WHERE head IS NOT NULL;
	CREATE INDEX submissionsByRequest ON submissions(conversation_id, request_id);`);
		return await run({ file, db });
	} finally {
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

function addEntry(db: Database, id: number, kind: string, fields: Record<string, unknown> = {}, conversationId = 1) {
	db.query("INSERT INTO entries VALUES (?, ?, ?, ?, ?)").run(
		id,
		conversationId,
		typeof fields.head === "number" ? fields.head : null,
		id,
		JSON.stringify({ id, conversationId, kind, ...fields }),
	);
}

function addSubmission(
	db: Database,
	id: number,
	requestId: string,
	fields: Record<string, unknown>,
	status = String(fields.status),
	conversationId = 1,
) {
	db.query("INSERT INTO submissions VALUES (?, ?, ?, ?, ?)").run(
		id,
		conversationId,
		requestId,
		status,
		JSON.stringify({ id, requestId, conversationId, ...fields }),
	);
}

test("separate read-only connections see only committed WAL data and reject schema or root drift", async () =>
	withDatabase(async ({ file, db }) => {
		const journal = new PiDurableJournal(file);
		const open = await journal.load();
		const read = () => journal.read(new AbortController().signal, snapshot => snapshot.tip);
		expect(read()).toBeNull();
		db.exec("BEGIN IMMEDIATE");
		addEntry(db, 2, "pi.user");
		addEntry(db, 3, "pi.user", {}, 2);
		expect(read()).toBeNull();
		db.exec("COMMIT");
		expect(read()).toBe(2);
		const conn = open(file);
		try {
			expect(() => conn.exec("UPDATE durable_schema SET version = 2")).toThrow();
		} finally {
			conn.close();
		}
		db.exec("UPDATE durable_schema SET version = 2");
		expect(read).toThrow();
		db.exec("UPDATE durable_schema SET version = 3; UPDATE conversations SET owner_task_id = 1");
		expect(read).toThrow();
		db.exec(
			'UPDATE conversations SET owner_task_id = NULL; UPDATE entries SET record = \'{"id":9,"conversationId":1,"kind":"pi.user"}\' WHERE id = 2',
		);
		expect(read).toThrow();
	}));

test("latest head and in-range last edit govern model evidence; submissions are exact root-keyed records", async () =>
	withDatabase(async ({ file, db }) => {
		const journal = new PiDurableJournal(file);
		await journal.load();
		const signal = new AbortController().signal;
		const read = <T>(fn: (snapshot: DurableSnapshot) => T) => journal.read(signal, fn);
		addEntry(db, 2, "pi.user", { model: [{ role: "user", content: "old" }] });
		addEntry(db, 3, "mayhem.inbox", { model: [{ role: "user", content: "original" }] });
		addEntry(db, 4, "pi.head", { head: 3, edits: [{ action: "omit", target: 3 }] });
		addEntry(db, 5, "pi.edit", {
			edits: [{ action: "replace", target: 3, messages: [{ role: "user", content: "replacement" }] }],
		});
		addSubmission(db, 6, "key", { type: "write", status: "done", entry: 3 });
		addSubmission(db, 7, "key", { type: "write", status: "done", entry: 2 }, "done", 2);
		read(snapshot => {
			expect(snapshot.head).toBe(3);
			expect(snapshot.activeModel(snapshot.entry(2)!)).toBeUndefined();
			expect(snapshot.activeModel(snapshot.entry(4)!)).toEqual([]);
			expect(snapshot.activeModel(snapshot.entry(3)!)).toEqual([{ role: "user", content: "replacement" }]);
			expect(snapshot.submission("key")).toEqual({ type: "write", status: "done", entry: 3 });
			expect(snapshot.submission("other")).toBeUndefined();
		});
		addSubmission(db, 8, "key", { type: "write", status: "done", entry: 3 });
		expect(() => read(snapshot => snapshot.submission("key"))).toThrow();
		addEntry(db, 9, "pi.head", { head: 8 });
		expect(() => read(snapshot => snapshot.head)).toThrow();
	}));

test("only the current head contributes its model, including replacements, omission and a self head", async () =>
	withDatabase(async ({ file, db }) => {
		const journal = new PiDurableJournal(file);
		await journal.load();
		const read = <T>(fn: (snapshot: DurableSnapshot) => T) => journal.read(new AbortController().signal, fn);
		addEntry(db, 2, "pi.user", { model: [{ role: "user", content: "cut" }] });
		addEntry(db, 3, "pi.user", { model: [{ role: "user", content: "kept" }] });
		addEntry(db, 4, "pi.head", { head: 3, model: [{ role: "user", content: "older head" }] });
		addEntry(db, 5, "pi.head", {
			head: 3,
			model: [
				{ role: "assistant", stopReason: "error", content: [] },
				{ role: "user", content: "current head" },
			],
		});
		read(snapshot => {
			expect(snapshot.activeModel(snapshot.entry(2)!)).toBeUndefined();
			expect(snapshot.activeModel(snapshot.entry(3)!)).toEqual([{ role: "user", content: "kept" }]);
			expect(snapshot.activeModel(snapshot.entry(4)!)).toBeUndefined();
			expect(snapshot.activeModel(snapshot.entry(5)!)).toEqual([{ role: "user", content: "current head" }]);
		});
		addEntry(db, 6, "pi.edit", {
			edits: [{ action: "replace", target: 5, messages: [{ role: "user", content: "edited head" }] }],
		});
		read(snapshot =>
			expect(snapshot.activeModel(snapshot.entry(5)!)).toEqual([{ role: "user", content: "edited head" }]),
		);
		addEntry(db, 7, "pi.edit", { edits: [{ action: "omit", target: 5 }] });
		read(snapshot => expect(snapshot.activeModel(snapshot.entry(5)!)).toBeUndefined());
		addEntry(db, 8, "pi.head", { head: 8, model: [{ role: "user", content: "reset head" }] });
		read(snapshot => {
			expect(snapshot.head).toBe(8);
			expect(snapshot.activeModel(snapshot.entry(5)!)).toBeUndefined();
			expect(snapshot.activeModel(snapshot.entry(8)!)).toEqual([{ role: "user", content: "reset head" }]);
		});
	}));

const signal = new AbortController().signal;
const item = { delivery_id: "d", message_id: "m", payload: "hello" };
const storedContent = "One-way message from a Mayhem peer:\nhello";

function liveHost(file: string, submit: DurableSessionV1["submit"], initialLeaf: string | null) {
	const state = { leaf: initialLeaf, idle: true, active: true };
	const ctx = {
		durableSession: {
			version: 1,
			conversationId: 1,
			file,
			isActive: () => state.active,
			submit,
		} satisfies DurableSessionV1,
		isIdle: () => state.idle,
		sessionManager: {
			getSessionId: () => "native",
			getSessionFile: () => undefined,
			getLeafId: () => state.leaf,
			getBranch: () => [],
		},
	};
	return { state, ctx, host: new PiDurableBranch(ctx, publicId, scope) };
}

function commitDraft(
	db: Database,
	draft: DurableDraft,
	entry: number,
	submission: number,
	status = draft.type === "write" ? "done" : "placed",
) {
	const model =
		draft.type === "write" ? draft.entry.model : [{ role: "user", content: draft.content, timestamp: 42 }];
	addEntry(db, entry, draft.entry.kind, { data: draft.entry.data, model });
	addSubmission(db, submission, draft.requestId, { type: draft.type, status, entry });
}

test("receive-only writes one model contribution, and reopen recovers it without changing delivery mode", async () =>
	withDatabase(async ({ file, db }) => {
		addEntry(db, 2, "pi.user");
		const drafts: DurableDraft[] = [];
		const { host, state, ctx } = liveHost(
			file,
			async draft => {
				drafts.push(draft);
				db.transaction(() => commitDraft(db, draft, 5, 6))();
				state.leaf = "5";
			},
			"2",
		);
		const target = host.capture()!;
		const evidence = {
			source: "pi_session_branch",
			host_session_id: "native",
			session_id: "public",
			branch_id: "5",
			entry_id: "5",
			delivery_id: "d",
		};
		expect(await host.reconcile(target, item, false, signal)).toMatchObject(evidence);
		expect(host.isCurrent(target, "5" as JournalEntryId)).toBe(true);
		expect(drafts).toHaveLength(1);
		expect(drafts[0]).toMatchObject({
			type: "write",
			entry: {
				data: {
					version: 1,
					nativeSessionId: "native",
					sessionId: "public",
					deliveryId: "d",
					messageId: "m",
					targetLeafId: "2",
					firstTurn: false,
					presentation: { kind: "ipc", messageId: "m", turn: "receive" },
				},
				model: [{ role: "user", content: storedContent }],
			},
		});
		const reopened = new PiDurableBranch(ctx, publicId, scope);
		const replayTarget = reopened.capture()!;
		expect(reopened.isCurrent(replayTarget, "5" as JournalEntryId)).toBe(false);
		expect(await reopened.reconcile(replayTarget, item, true, signal)).toMatchObject(evidence);
		expect(reopened.isCurrent(replayTarget, "5" as JournalEntryId)).toBe(true);
		expect(
			await reopened.reconcile(reopened.capture()!, { ...item, payload: "tampered" }, true, signal),
		).toBeNull();
		expect(drafts).toHaveLength(1);
		addEntry(db, 7, "pi.note");
		expect(host.isCurrent(target, "5" as JournalEntryId)).toBe(false);
	}));

test("first input waits for queued → placed → answered WAL records and never resubmits", async () =>
	withDatabase(async ({ file, db }) => {
		const drafts: DurableDraft[] = [];
		const { host, state } = liveHost(
			file,
			async draft => {
				drafts.push(draft);
				addSubmission(db, 2, draft.requestId, { type: "input", status: "queued" });
				return { status: "done", entry: 999 };
			},
			null,
		);
		const rpc = {
			...item,
			payload: {
				kind: "rpc.request",
				operation: "conversation.ask",
				request_id: "peer-id",
				payload: "embedded request_id=another",
			},
		};
		const target = host.capture()!;
		state.idle = false;
		expect(await host.reconcile(target, rpc, true, signal)).toBeNull();
		state.idle = true;
		expect(await host.reconcile(target, { ...rpc, message_id: undefined }, true, signal)).toBeNull();
		expect(await host.reconcile(target, rpc, true, signal)).toBeNull();
		expect(drafts).toHaveLength(1);
		const draft = drafts[0]!;
		expect(draft).toMatchObject({
			type: "input",
			content: 'Mayhem conversation.ask from a peer (request_id="peer-id"):\nembedded request_id=another',
			whenBusy: "followUp",
			onAbort: "keep",
			entry: {
				data: { targetLeafId: null, firstTurn: true, presentation: { requestId: "peer-id", turn: "first" } },
			},
		});
		expect(await host.reconcile(target, rpc, true, signal)).toBeNull();
		db.transaction(() => {
			db.exec("DELETE FROM submissions WHERE id = 2");
			commitDraft(db, draft, 3, 2);
		})();
		state.leaf = "3";
		expect(await host.reconcile(target, rpc, false, signal)).toBeNull();
		db.transaction(() => {
			addEntry(db, 4, "pi.assistant", {
				model: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "response" }] }],
			});
			db.query(
				"UPDATE submissions SET status = 'done', record = json_set(record, '$.status', 'done', '$.answer', 4) WHERE id = 2",
			).run();
		})();
		state.leaf = "4";
		expect(await host.reconcile(target, rpc, false, signal)).toMatchObject({
			branch_id: "4",
			entry_id: "3",
			delivery_id: "d",
		});
		expect(drafts).toHaveLength(1);
	}));

test("first input retains proof when the current head contributes an assistant tool-use message", async () =>
	withDatabase(async ({ file, db }) => {
		let submits = 0;
		const { host, state } = liveHost(
			file,
			async draft => {
				submits++;
				db.transaction(() => {
					commitDraft(db, draft, 2, 3, "placed");
					addEntry(db, 4, "pi.assistant", {
						head: 2,
						model: [
							{
								role: "assistant",
								stopReason: "toolUse",
								content: [{ type: "toolCall", id: "check", name: "check", arguments: {} }],
							},
						],
					});
					addEntry(db, 5, "pi.assistant", {
						model: [
							{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "response" }] },
						],
					});
					db.exec(
						"UPDATE submissions SET status = 'done', record = json_set(record, '$.status', 'done', '$.answer', 5)",
					);
				})();
				state.leaf = "5";
			},
			null,
		);
		const target = host.capture()!;
		expect(await host.reconcile(target, item, true, signal)).toMatchObject({
			branch_id: "5",
			entry_id: "2",
			delivery_id: "d",
		});
		expect(host.isCurrent(target, "5" as JournalEntryId)).toBe(true);
		expect(await host.reconcile(host.capture()!, item, false, signal)).toMatchObject({ entry_id: "2" });
		expect(submits).toBe(1);
	}));

test("a model-bearing head is not accepted as the first input's answer", async () =>
	withDatabase(async ({ file, db }) => {
		let submits = 0;
		const { host, state } = liveHost(
			file,
			async draft => {
				submits++;
				db.transaction(() => {
					commitDraft(db, draft, 2, 3, "placed");
					addEntry(db, 4, "pi.assistant", {
						head: 2,
						model: [
							{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "response" }] },
						],
					});
					db.exec(
						"UPDATE submissions SET status = 'done', record = json_set(record, '$.status', 'done', '$.answer', 4)",
					);
				})();
				state.leaf = "4";
			},
			null,
		);
		expect(await host.reconcile(host.capture()!, item, true, signal)).toBeNull();
		expect(await host.reconcile(host.capture()!, item, false, signal)).toBeNull();
		expect(submits).toBe(1);
	}));

test.each(["error", "aborted", "deferred", "user", "unrelated-success"])(
	"first turn rejects an earlier %s before the claimed answer",
	async kind =>
		withDatabase(async ({ file, db }) => {
			const { host, state } = liveHost(
				file,
				async draft => {
					db.transaction(() => {
						commitDraft(db, draft, 2, 3, "placed");
						addEntry(db, 4, kind === "user" ? "pi.user" : "pi.assistant", {
							model: [
								{
									role: kind === "user" ? "user" : "assistant",
									stopReason: kind === "unrelated-success" ? "stop" : kind,
									content: [],
								},
							],
						});
						addEntry(db, 5, "pi.assistant", {
							model: [{ role: "assistant", stopReason: "stop", content: [] }],
						});
						db.exec(
							"UPDATE submissions SET status = 'done', record = json_set(record, '$.status', 'done', '$.answer', 5)",
						);
					})();
					state.leaf = "5";
				},
				null,
			);
			const target = host.capture()!;
			expect(await host.reconcile(target, item, true, signal)).toBeNull();
			expect(await host.reconcile(target, item, false, signal)).toBeNull();
		}),
);

test.each([
	{ contribution: "active custom user", role: "user" },
	{ contribution: "replacement user", role: "toolResult", edit: "replace" },
	{ contribution: "custom user omitted after the answer", role: "user", edit: "omit" },
	{ contribution: "pi.user steer omitted after the answer", kind: "pi.user", role: "user", edit: "omit" },
	{ contribution: "pi.user without a model message", kind: "pi.user" },
	{ contribution: "unrelated custom assistant", role: "assistant", stopReason: "stop" },
	{ contribution: "failed custom assistant", role: "assistant", stopReason: "error" },
])(
	"first turn rejects $contribution between a tool round and the answer",
	async ({ kind = "app.steer", role, edit, stopReason }) =>
		withDatabase(async ({ file, db }) => {
			const { host, state } = liveHost(
				file,
				async draft => {
					db.transaction(() => {
						commitDraft(db, draft, 2, 3, "placed");
						addEntry(db, 4, "pi.assistant", {
							model: [
								{
									role: "assistant",
									stopReason: "toolUse",
									content: [{ type: "toolCall", id: "call", name: "check", arguments: {} }],
								},
							],
						});
						addEntry(
							db,
							5,
							kind,
							role ? { model: [{ role, stopReason, content: [], timestamp: 42 }] } : {},
						);
						addEntry(db, 6, "pi.assistant", {
							model: [
								{
									role: "assistant",
									stopReason: "stop",
									content: [{ type: "text", text: "response" }],
								},
							],
						});
						if (edit === "replace") {
							addEntry(db, 7, "app.edit", {
								edits: [
									{
										target: 5,
										action: "replace",
										messages: [{ role: "user", content: "steer", timestamp: 43 }],
									},
								],
							});
						}
						if (edit === "omit") {
							addEntry(db, 7, "app.edit", { edits: [{ target: 5, action: "omit" }] });
						}
						db.exec(
							"UPDATE submissions SET status = 'done', record = json_set(record, '$.status', 'done', '$.answer', 6)",
						);
					})();
					state.leaf = edit ? "7" : "6";
				},
				null,
			);
			expect(await host.reconcile(host.capture()!, item, true, signal)).toBeNull();
		}),
);

test("a busy non-first input uses followUp and a committed write with lost reply recovers later", async () =>
	withDatabase(async ({ file, db }) => {
		addEntry(db, 2, "pi.user");
		let submitCount = 0;
		const { host, state } = liveHost(
			file,
			async draft => {
				const n = ++submitCount;
				if (n === 1) {
					expect(draft).toMatchObject({
						type: "input",
						whenBusy: "followUp",
						onAbort: "keep",
						entry: { data: { firstTurn: false } },
					});
				}
				db.transaction(() => commitDraft(db, draft, n * 2 + 1, n * 2 + 2))();
				state.leaf = String(n * 2 + 1);
				if (n === 2) {
					throw Error("response lost after commit");
				}
			},
			"2",
		);
		state.idle = false;
		const target = host.capture()!;
		expect(await host.reconcile(target, item, true, signal)).toMatchObject({ entry_id: "3" });
		const next = { ...item, delivery_id: "retry" };
		expect(await host.reconcile(target, next, false, signal)).toBeNull();
		expect(await host.reconcile(target, next, true, signal)).toMatchObject({ entry_id: "5" });
		expect(submitCount).toBe(2);
	}));

test("a child leaf, missing root leaf, invalid envelope, or cancelled read cannot submit", async () =>
	withDatabase(async ({ file, db }) => {
		addEntry(db, 2, "pi.user", {}, 2);
		addEntry(db, 3, "pi.user");
		let submits = 0;
		const { host, state } = liveHost(
			file,
			async () => {
				submits++;
			},
			"2",
		);
		const childTarget = host.capture()!;
		state.leaf = "3";
		expect(await host.reconcile(childTarget, item, false, signal)).toBeNull();
		const target = host.capture()!;
		state.leaf = null;
		expect(await host.reconcile(host.capture()!, item, false, signal)).toBeNull();
		state.leaf = "3";
		for (const invalid of [
			{ ...item, delivery_id: " " },
			{ ...item, message_id: "" },
			{ ...item, message_id: null },
			{ ...item, recipient_session_id: "another" },
			{ ...item, payload: { operation: "conversation.ask" } },
		]) {
			expect(await host.reconcile(target, invalid, false, signal)).toBeNull();
		}
		expect(await host.reconcile(target, item, true, AbortSignal.abort())).toBeNull();
		expect(submits).toBe(0);
	}));

test("early host return never acknowledges an uncommitted write and a new binding can recover after commit", async () =>
	withDatabase(async ({ file, db }) => {
		addEntry(db, 2, "pi.user");
		let submits = 0;
		const first = liveHost(
			file,
			async draft => {
				submits++;
				db.exec("BEGIN IMMEDIATE");
				commitDraft(db, draft, 5, 6);
				return { status: "done", entry: 5 };
			},
			"2",
		);
		const target = first.host.capture()!;
		expect(await first.host.reconcile(target, item, false, signal)).toBeNull();
		db.exec("COMMIT");
		first.state.active = false;
		first.state.leaf = "5";
		expect(await first.host.reconcile(target, item, false, signal)).toBeNull();
		const reopened = liveHost(
			file,
			async () => {
				submits++;
			},
			"5",
		);
		expect(await reopened.host.reconcile(reopened.host.capture()!, item, false, signal)).toMatchObject({
			branch_id: "5",
			entry_id: "5",
		});
		expect(submits).toBe(1);
	}));

test.each(["omit", "replace", "head", "receipt-head", "owner", "anchor", "status"])(
	"rejects a stored receipt corrupted by %s without a replacement submission",
	async damage =>
		withDatabase(async ({ file, db }) => {
			addEntry(db, 2, "pi.user");
			let submits = 0;
			const { host, state } = liveHost(
				file,
				async draft => {
					submits++;
					commitDraft(db, draft, 5, 6);
					state.leaf = "5";
				},
				"2",
			);
			const target = host.capture()!;
			expect(await host.reconcile(target, item, false, signal)).toMatchObject({ entry_id: "5" });
			if (damage === "omit" || damage === "replace" || damage === "head") {
				addEntry(
					db,
					7,
					"pi.note",
					damage === "head"
						? { head: 7 }
						: {
								edits: [
									damage === "omit"
										? { action: "omit", target: 5 }
										: {
												action: "replace",
												target: 5,
												messages: [
													{
														role: "user",
														content: "different",
														timestamp: 42,
													},
												],
											},
								],
							},
				);
				state.leaf = "7";
			} else if (damage === "receipt-head") {
				db.exec("UPDATE entries SET head = 2, record = json_set(record, '$.head', 2) WHERE id = 5");
			} else if (damage === "status") {
				db.exec("UPDATE submissions SET status = 'queued'");
			} else {
				db.query("UPDATE entries SET record = json_set(record, ?, ?) WHERE id = 5").run(
					damage === "owner" ? "$.data.sessionId" : "$.data.targetLeafId",
					damage === "owner" ? "other" : "5",
				);
			}
			expect(await host.reconcile(target, item, true, signal)).toBeNull();
			expect(submits).toBe(1);
		}),
);

test("the bundle loads through the installed host's import restrictions and Node reads the same WAL evidence", async () =>
	withDatabase(async ({ file, db }) => {
		addEntry(db, 2, "pi.user");
		const { host, state } = liveHost(
			file,
			async draft => {
				db.transaction(() => commitDraft(db, draft, 5, 6))();
				state.leaf = "5";
			},
			"2",
		);
		const evidence = await host.reconcile(host.capture()!, item, false, signal);
		expect(evidence).toMatchObject({ branch_id: "5", entry_id: "5" });

		const { outputs } = await Bun.build({
			entrypoints: [join(import.meta.dir, "branch.ts"), join(import.meta.dir, "../../main.ts")],
			target: "node",
			format: "esm",
			external: ["bun:sqlite"],
		});
		const branch = outputs.find(output => output.path.endsWith("/branch.js"))!;
		const main = outputs.find(output => output.path.endsWith("main.js"))!;
		const transpiler = new Bun.Transpiler({ loader: "js" });
		const extension = transpiler.transformSync(await main.text());
		for (const { path } of transpiler.scanImports(extension)) {
			expect(isBuiltin(path)).toBe(true);
		}
		// Exercise the same runtime-selected data URL used by the approved extension loader.
		const { default: factory } = await import(
			`data:text/javascript;base64,${Buffer.from(extension).toString("base64")}`
		);
		expect(typeof factory).toBe("function");

		const branchUrl = `data:text/javascript;base64,${Buffer.from(await branch.text()).toString("base64")}`;
		const node = Bun.spawnSync([
			"node",
			"--input-type=module",
			"-e",
			`
		import { PiDurableBranch } from ${JSON.stringify(branchUrl)};
		const [file, scope, item] = process.argv.slice(1);
		const ctx = { durableSession: { version: 1, conversationId: 1, file, isActive: () => true,
			submit() { throw Error('unexpected submission'); } }, isIdle: () => true,
			sessionManager: { getSessionId: () => 'native', getSessionFile: () => undefined, getLeafId: () => '5' } };
		const host = new PiDurableBranch(ctx, 'public', JSON.parse(scope));
		const target = host.capture();
		const proof = await host.reconcile(target, JSON.parse(item), true, new AbortController().signal);
		if (!proof || !host.isCurrent(target, proof.branch_id)) {
			process.exit(1);
		}
		console.log(JSON.stringify(proof));
	`,
			file,
			JSON.stringify(scope),
			JSON.stringify(item),
		]);
		expect(node.stderr.toString()).not.toContain("Error");
		expect(node.exitCode).toBe(0);
		expect(JSON.parse(node.stdout.toString())).toEqual(evidence);
	}));
