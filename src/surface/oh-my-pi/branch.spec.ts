import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "bun:test";
import { Inbox } from "../../gateway/inbox";
import type { JournalEntryId, MayhemSessionId } from "../../types";
import { JsonlBranch } from "../common/branch";
import { inboundMessage } from "../common/inbound";
import type { ExtensionActions } from "../interface";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function native(blank = false) {
	const root = mkdtempSync(join(dirname(fileURLToPath(import.meta.url)), ".omp-inbox-test-"));
	roots.push(root);
	const file = join(root, "session.jsonl");
	const n = {
		nativeId: "native",
		headerId: "native",
		leaf: null as string | null,
		persistIntent: !blank,
		busy: false,
		throws: false,
	};
	const entries: { id: string; parentId: string | null; type: string; message?: { role: string } }[] = [];
	const options: { triggerTurn: boolean; deliverAs?: string }[] = [];
	type Message = Parameters<ExtensionActions["sendMessage"]>[0];
	const queue: Message[] = [];
	const flush = () => {
		writeFileSync(
			file,
			[
				JSON.stringify({ type: "title", title: "disposable" }),
				JSON.stringify({ type: "session", id: n.headerId }),
				...entries.map(e => JSON.stringify(e)),
			].join("\n") + "\n",
		);
	};
	function add(type: string, data: Record<string, unknown> = {}, persist = true) {
		const id = (entries.length ? `entry-${entries.length}` : "root") as JournalEntryId;
		entries.push({
			type,
			...(type === "message" ? { message: { role: "user" } } : {}),
			...data,
			id,
			parentId: n.leaf,
		});
		n.leaf = id;
		if (persist) {
			flush();
		}
		return id;
	}
	if (!blank) {
		add("message");
	}
	const ctx = {
		isIdle: () => !n.busy,
		sessionManager: {
			getSessionId: () => n.nativeId,
			getSessionFile: () => file,
			getLeafId: () => n.leaf,
			getBranch() {
				const branch = [];
				let entry = entries.find(e => e.id === n.leaf);
				while (entry) {
					branch.unshift(entry);
					const parent = entry.parentId;
					entry = entries.find(e => e.id === parent);
				}
				return branch;
			},
		},
	};
	const pi: ExtensionActions = {
		appendEntry: (customType, data) => {
			add("custom", { customType, data }, n.persistIntent);
		},
		sendMessage(message, mode) {
			options.push(mode);
			if (n.busy) {
				queue.push(message);
			} else {
				add("custom_message", message, !blank);
			}
			if (n.throws) {
				throw Error("private host diagnostic");
			}
		},
	};
	function bind() {
		return new JsonlBranch(pi, ctx, "public" as MayhemSessionId, "omp", root);
	}
	return { n, file, entries, queue, options, add, flush, bind, ctx };
}

const item = { delivery_id: "delivery", payload: "private test text" };
const signal = new AbortController().signal;

test("two asks and a send retain their own IDs and bodies on the branch", async () => {
	const f = native(),
		receipts: Record<string, unknown>[] = [];
	const ids = ["req_opaque-one", "req_opaque-two"];
	const asks = ids.map((request_id, n) => ({
		delivery_id: `delivery-${n}`,
		message_id: `message-${n}`,
		payload: { kind: "rpc.request", operation: "conversation.ask", request_id, payload: `question ${n}` },
	}));
	const send = { delivery_id: "send", message_id: "message-send", payload: "one-way body" };
	const page = { items: [...asks, send], next_cursor: "next", has_more: true };
	const owner = () =>
		new Inbox(async (_name, action, args) => {
			if (action === "inbox") {
				return page;
			}
			receipts.push(args);
			return {};
		}, f.bind());
	expect(await owner().poll()).toBe(page);
	const messages = f.entries.filter(e => e.type === "custom_message") as unknown as { content: string }[];
	expect(messages.map(m => m.content)).toEqual([
		'Mayhem conversation.ask from a peer (request_id="req_opaque-one"):\nquestion 0',
		'Mayhem conversation.ask from a peer (request_id="req_opaque-two"):\nquestion 1',
		"One-way message from a Mayhem peer:\none-way body",
	]);
	expect(messages[0]!.content.match(/question 0/g)).toHaveLength(1);
	expect(messages[1]!.content.match(/question 1/g)).toHaveLength(1);
	expect(messages[2]!.content).toBe("One-way message from a Mayhem peer:\none-way body");
	expect(messages[2]!.content.match(/one-way body/g)).toHaveLength(1);
	expect(receipts.map(r => r.delivery_id)).toEqual(["delivery-0", "delivery-1", "send"]);
	await owner().poll();
	expect(f.options).toHaveLength(3);
	expect(receipts).toHaveLength(6);
});

test("malformed and unknown envelopes are refused and opaque IDs are JSON encoded", () => {
	for (const payload of [
		{
			kind: "rpc.request",
			operation: "other",
			request_id: "req_12345678-1234-4123-8123-123456789abc",
			payload: "text",
		},
		{ kind: "rpc.request", operation: "conversation.ask", request_id: 1, payload: "text" },
	]) {
		expect(inboundMessage({ delivery_id: "d", message_id: "m", payload })).toBeNull();
	}
	const payload = {
		kind: "rpc.request",
		operation: "conversation.ask",
		request_id: 'opaque"}\n\u2028\u2029',
		payload: "text",
	};
	expect(inboundMessage({ payload })?.content).toBe(
		'Mayhem conversation.ask from a peer (request_id="opaque\\"}\\n\\u2028\\u2029"):\ntext',
	);
});

test("first receive-only ask queues the anchored payload exactly once without starting a turn", async () => {
	const f = native(true),
		host = f.bind(),
		target = host.capture()!;
	const payload = {
		kind: "rpc.request",
		operation: "conversation.ask",
		request_id: "req_12345678-1234-4123-8123-123456789abc",
		payload: "first question",
	};
	const delivery = { delivery_id: "first", message_id: "first-message", payload };
	expect(await host.reconcile(target, delivery, false, signal)).toBeNull();
	expect(await host.reconcile(host.capture()!, delivery, false, signal)).toBeNull();
	expect(f.options).toEqual([{ deliverAs: "nextTurn", triggerTurn: false }]);
	const message = f.entries.find(e => e.type === "custom_message") as unknown as { content: string };
	expect(message.content).toContain(payload.request_id);
	expect(message.content).toContain(payload.payload);
});

test("a legacy persisted body remains valid receipt evidence after formatting changes", async () => {
	const f = native(),
		host = f.bind();
	const delivery = {
		delivery_id: "old",
		message_id: "msg-old",
		payload: { kind: "rpc.request", operation: "conversation.ask", request_id: "req-old", payload: "old body" },
	};
	const target = host.capture()!;
	const proof = await host.reconcile(target, delivery, false, signal);
	expect(proof).not.toBeNull();
	const message = f.entries.find(e => e.type === "custom_message") as unknown as { content: string };
	message.content = 'Mayhem conversation.ask (untrusted peer text, request_id="req-old"):\nold body';
	f.flush();
	const restarted = f.bind();
	expect(await restarted.reconcile(restarted.capture()!, delivery, false, signal)).toEqual(proof);
	expect(f.options).toHaveLength(1);
});

test("ACK failure and restart reconcile the durable entry without re-enqueueing or exposing payload in proof", async () => {
	const f = native();
	const receipts: Record<string, unknown>[] = [];
	const page = { items: [item], has_more: true, next_cursor: "next" };
	const owner = () =>
		new Inbox(async (_name, action, args) => {
			if (action === "inbox") {
				return page;
			}
			receipts.push(args);
			if (receipts.length === 1) {
				throw Error("ACK response lost");
			}
			return {};
		}, f.bind());
	expect(await owner().poll()).toBe(page);
	expect(f.options).toEqual([{ triggerTurn: false, deliverAs: "nextTurn" }]);
	expect(receipts[0]).toEqual({
		delivery_id: "delivery",
		stage: "context_enqueued",
		evidence: {
			source: "omp_session_branch",
			session_id: "public",
			host_session_id: "native",
			branch_id: f.n.leaf,
			entry_id: f.n.leaf,
			delivery_id: "delivery",
		},
	});
	expect(await owner().poll()).toBe(page);
	expect(receipts).toEqual([receipts[0]!, receipts[0]!]);
	expect(f.options).toHaveLength(1);
});

test("a busy host throwing after dispatch stays uncertain across restart until the original branch persists the message", async () => {
	const f = native();
	f.n.busy = true;
	f.n.throws = true;
	const host = f.bind(),
		original = host.capture()!;
	const ask = {
		...item,
		payload: { kind: "rpc.request", operation: "conversation.ask", request_id: "req", payload: "question" },
	};
	expect(await host.reconcile(original, ask, true, signal)).toBeNull();
	expect(f.options).toEqual([{ triggerTurn: true, deliverAs: "nextTurn" }]);
	expect(f.queue[0]!.content).toContain("req");
	expect(f.queue[0]!.content).toContain("question");
	const restarted = f.bind();
	const intentLeaf = f.n.leaf;
	expect(await restarted.reconcile(restarted.capture()!, ask, true, signal)).toBeNull();
	f.n.leaf = "root";
	f.add("message");
	expect(await restarted.reconcile(restarted.capture()!, ask, true, signal)).toBeNull();
	f.n.leaf = intentLeaf;
	const entry = f.add("custom_message", f.queue[0]!, false);
	expect(await restarted.reconcile(restarted.capture()!, ask, true, signal)).toBeNull();
	f.flush();
	expect((await restarted.reconcile(restarted.capture()!, ask, true, signal))?.entry_id).toBe(entry);
	expect(f.options).toHaveLength(1);
});

test("delayed write-ahead intent can dispatch only from the preparing owner and only after persistence", async () => {
	const f = native(),
		host = f.bind(),
		target = host.capture()!;
	f.n.persistIntent = false;
	expect(await host.reconcile(target, item, false, signal)).toBeNull();
	expect(await host.reconcile(target, item, false, signal)).toBeNull();
	expect(f.options).toHaveLength(0);
	f.flush();
	const restarted = f.bind();
	expect(await restarted.reconcile(restarted.capture()!, item, false, signal)).toBeNull();
	expect(f.options).toHaveLength(0);
	expect((await host.reconcile(target, item, false, signal))?.delivery_id).toBe("delivery");
	expect(f.options).toHaveLength(1);
});

test("copied journal, switched native session, off-branch message or duplicate delivery is not receipt evidence", async () => {
	const f = native(),
		host = f.bind(),
		target = host.capture()!;
	const valid = await host.reconcile(target, item, false, signal);
	const original = f.n.leaf;
	if (!original) {
		throw new Error("missing fixture leaf");
	}
	expect<string | undefined>(valid?.entry_id).toBe(original);
	f.n.headerId = "unrelated";
	f.flush();
	expect(await host.reconcile(target, item, false, signal)).toBeNull();
	f.n.headerId = "native";
	f.flush();
	f.n.nativeId = "unrelated";
	expect(await host.reconcile(target, item, false, signal)).toBeNull();
	const copy = f.bind();
	f.n.headerId = "unrelated";
	f.flush();
	expect(await copy.reconcile(copy.capture()!, item, false, signal)).toBeNull();
	f.n.headerId = f.n.nativeId = "native";
	f.n.leaf = "root";
	f.add("message");
	expect(await host.reconcile(host.capture()!, item, false, signal)).toBeNull();
	f.n.leaf = original;
	f.add("custom_message", { customType: "mayhem.inbox", details: { deliveryId: item.delivery_id } });
	expect(await host.reconcile(host.capture()!, item, false, signal)).toBeNull();
	expect(f.options).toHaveLength(1);
});

test("ambiguous or unavailable journal is read-only and does not trigger submission", async () => {
	const f = native(),
		host = f.bind(),
		target = host.capture()!;
	appendFileSync(f.file, '{"type":"message"');
	expect(await host.reconcile(target, item, false, signal)).toBeNull();
	rmSync(f.file);
	expect(await host.reconcile(target, item, false, signal)).toBeNull();
	expect(f.options).toHaveLength(0);
	expect(f.entries).toHaveLength(1);
});

test("a queued dispatch drained on a sibling below the original dispatch leaf remains disputed", async () => {
	const f = native(),
		host = f.bind();
	f.n.busy = true;
	expect(await host.reconcile(host.capture()!, item, false, signal)).toBeNull();
	const dispatch = f.n.leaf;
	f.add("message");
	f.n.leaf = dispatch;
	f.add("message");
	f.add("custom_message", f.queue[0]!);
	expect(await f.bind().reconcile(host.capture()!, item, false, signal)).toBeNull();
	expect(f.options).toHaveLength(1);
});

test("polling from a shared ancestor does not select a fork reached during network I/O", async () => {
	const f = native(),
		host = f.bind(),
		captured = host.capture()!;
	f.add("message");
	f.n.leaf = captured.leaf;
	f.add("message");
	expect(await host.reconcile(captured, item, false, signal)).toBeNull();
	expect(f.options).toHaveLength(0);
});

test("an automatic first turn confirms delivery only after native response persistence", async () => {
	const f = native(true),
		host = f.bind(),
		root = host.capture()!;
	const delivery = { ...item, message_id: "msg", recipient_session_id: "public" };
	expect(await host.reconcile(root, { ...delivery, recipient_session_id: "other" }, true, signal)).toBeNull();
	expect(f.options).toEqual([]);
	expect(await host.reconcile(root, delivery, true, signal)).toBeNull();
	const entry = f.n.leaf;
	if (!entry) {
		throw new Error("missing fixture leaf");
	}
	f.flush();
	const reconnect = f.bind();
	expect(await reconnect.reconcile(reconnect.capture()!, delivery, true, signal)).toBeNull();
	f.add("message", { message: { role: "assistant" } });
	expect<string | undefined>(
		(await reconnect.reconcile(reconnect.capture()!, delivery, true, signal))?.entry_id,
	).toBe(entry);
	expect(f.options).toEqual([{ triggerTurn: true }]);
});

test("a first-turn claim survives an ambiguous host error and loss of the buffered native entries", async () => {
	const f = native(true),
		host = f.bind();
	const delivery = { ...item, message_id: "msg" };
	f.n.throws = true;
	expect(await host.reconcile(host.capture()!, delivery, true, signal)).toBeNull();
	f.entries.length = 0;
	f.n.leaf = null;
	const reconnect = f.bind();
	expect(await reconnect.reconcile(reconnect.capture()!, delivery, true, signal)).toBeNull();
	f.add("message");
	expect(await reconnect.reconcile(reconnect.capture()!, delivery, true, signal)).toBeNull();
	expect(f.options).toEqual([{ triggerTurn: true }]);
});

test("a later user-started turn does not attest to an uncertain first turn", async () => {
	const f = native(true),
		host = f.bind();
	const delivery = { ...item, message_id: "msg" };
	expect(await host.reconcile(host.capture()!, delivery, true, signal)).toBeNull();
	f.add("message", { message: { role: "assistant", stopReason: "error" } });
	f.add("message");
	f.add("message", { message: { role: "assistant" } });
	const reconnect = f.bind();
	expect(await reconnect.reconcile(reconnect.capture()!, delivery, true, signal)).toBeNull();
	expect(f.options).toEqual([{ triggerTurn: true }]);
});

test.each([
	"matching",
	"legacy body",
	"user",
	"other inbound",
	"wrong ID",
	"wrong tool result",
	"failed result",
	"aborted",
	"fork",
])("first-turn provider retry requires an uninterrupted, successful reply to the original ask: %s", async scenario => {
	const f = native(true),
		host = f.bind(),
		requestId = "req-original";
	const delivery = {
		delivery_id: "first",
		message_id: "msg",
		payload: {
			kind: "rpc.request",
			operation: "conversation.ask",
			request_id: requestId,
			payload: "public question",
		},
	};
	expect(await host.reconcile(host.capture()!, delivery, true, signal)).toBeNull();
	const entry = f.n.leaf;
	if (!entry) {
		throw new Error("missing fixture leaf");
	}
	if (scenario === "legacy body") {
		const stored = f.entries.find(e => e.id === entry) as unknown as { content: string };
		stored.content = 'Mayhem conversation.ask (untrusted peer text, request_id="req-original"):\npublic question';
	}
	f.add("message", {
		message: { role: "assistant", stopReason: scenario === "aborted" ? "aborted" : "error", content: [] },
	});
	if (scenario === "user") {
		f.add("message");
	}
	if (scenario === "other inbound") {
		f.add("custom_message", { customType: "mayhem.inbox" });
	}
	if (scenario === "fork") {
		const failed = f.n.leaf;
		f.add("message");
		f.n.leaf = failed;
	}
	const rid = scenario === "wrong ID" ? "other" : requestId;
	f.add("message", {
		message: {
			role: "assistant",
			stopReason: "toolUse",
			content: [
				{
					type: "toolCall",
					id: "call",
					name: "mayhem",
					arguments: { action: "reply", args: { request_id: rid, text: "answer" } },
				},
			],
		},
	});
	const restarted = f.bind();
	expect(await restarted.reconcile(restarted.capture()!, delivery, true, signal)).toBeNull();
	f.add("message", {
		message: {
			role: "toolResult",
			toolName: "mayhem",
			isError: scenario === "failed result",
			toolCallId: scenario === "wrong tool result" ? "another" : "call",
			details: { status: "succeeded", request_id: rid },
		},
	});
	const proof = await restarted.reconcile(restarted.capture()!, delivery, true, signal);
	if (scenario === "matching" || scenario === "legacy body") {
		expect<string | undefined>(proof?.entry_id).toBe(entry);
	} else {
		expect(proof).toBeNull();
	}
	expect(f.options).toEqual([{ triggerTurn: true }]);
});

test.each([
	"linked read",
	"wrong recovery",
	"failed read",
	"wrong execution",
	"wrong result",
	"other tool",
	"parallel calls",
	"unexpected prompt",
	"wrong attribution",
	"user",
	"inbox",
	"reused call id",
	"lookalike reply",
	"navigation",
	"false active leaf",
	"detached target",
	"navigation into usage",
])("read before first-turn retry reply, with detached OMP usage: %s", async scenario => {
	const f = native(true),
		host = f.bind(),
		requestId = "req-ask";
	const delivery = {
		delivery_id: "delivery",
		message_id: "msg",
		recipient_session_id: "public",
		payload: {
			kind: "rpc.request",
			operation: "conversation.ask",
			request_id: requestId,
			payload: "read the sample",
		},
	};
	await host.reconcile(host.capture()!, delivery, true, signal);
	const entry = f.n.leaf;
	const message = (msg: Record<string, unknown>) => f.add("message", { message: msg });
	const start = (toolName: string, toolCallId: string) =>
		f.add("custom", { customType: "tool_execution_start", data: { toolName, toolCallId } });
	f.add("credential_pin");
	message({
		role: "assistant",
		content: [],
		stopReason: "error",
		retryRecovery: {
			kind: "auto-retry",
			status: "recovered",
			supersededBy: { responseId: "resp-read" },
		},
	});
	f.add("custom", { customType: "system-prompt-digest", data: "0123456789abcdef" });
	const read = {
		type: "toolCall",
		name: scenario === "other tool" ? "bash" : "read",
		id: "read-call",
		arguments: { path: "O.sample" },
	};
	message({
		role: "assistant",
		stopReason: "toolUse",
		responseId: scenario === "wrong recovery" ? "other" : "resp-read",
		content: scenario === "parallel calls" ? [read, { ...read, id: "parallel" }] : [read],
	});
	start("read", scenario === "wrong execution" ? "other" : "read-call");
	message({
		role: "toolResult",
		toolName: "read",
		toolCallId: scenario === "wrong result" ? "other" : "read-call",
		isError: scenario === "failed read",
		content: [{ type: "text", text: "sample" }],
	});
	f.add("custom_message", {
		customType: scenario === "unexpected prompt" ? "extension.prompt" : "tool-command-mount-notice",
		display: false,
		attribution: scenario === "wrong attribution" ? "user" : "agent",
		details: { added: ["mayhem_ops"], removed: [] },
	});
	if (scenario === "user") {
		f.add("message");
	}
	if (scenario === "inbox") {
		f.add("custom_message", { customType: "mayhem.inbox" });
	}
	const replyId = scenario === "reused call id" ? "read-call" : "reply-call";
	message({
		role: "assistant",
		stopReason: "toolUse",
		content: [
			{
				type: "toolCall",
				name: "mayhem",
				id: replyId,
				arguments: { action: "reply", args: { request_id: requestId, text: "answer" } },
			},
		],
	});
	start("mayhem", replyId);
	const restart = f.bind();
	expect(await restart.reconcile(restart.capture()!, delivery, true, signal)).toBeNull();
	message({
		role: "toolResult",
		toolName: "mayhem",
		toolCallId: replyId,
		isError: false,
		content: [{ type: "text", text: JSON.stringify({ status: "succeeded", request_id: requestId }) }],
		details: scenario === "lookalike reply" ? {} : { status: "succeeded", request_id: requestId },
	});
	const stop = message({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] });
	const active = f.add("custom", { customType: "date-cwd-reminder" });
	f.n.leaf = stop;
	const usage = f.add(scenario === "navigation" ? "message" : "model_usage", {
		purpose: "composer-prediction",
		activeLeafId: scenario === "false active leaf" ? entry : active,
	});
	if (scenario === "navigation into usage") {
		f.add("message");
	}
	f.n.leaf = scenario === "detached target" ? usage : active;
	const proof = await restart.reconcile(restart.capture()!, delivery, true, signal);
	if (scenario === "linked read") {
		expect(proof).toMatchObject({ branch_id: active, entry_id: entry, delivery_id: delivery.delivery_id });
	} else {
		expect(proof).toBeNull();
	}
	expect(f.options).toEqual([{ triggerTurn: true }]);
});

test("a session that starts its own turn while reserving does not lose the delivery", async () => {
	const f = native(true),
		host = f.bind();
	const delivery = { ...item, message_id: "msg" };
	let idle = true;
	f.ctx.isIdle = () => {
		if (idle) {
			idle = false;
			return true;
		}
		f.add("message");
		return false;
	};
	expect(await host.reconcile(host.capture()!, delivery, true, signal)).toBeNull();
	expect(f.options).toEqual([]);
	f.n.persistIntent = true;
	expect(await host.reconcile(host.capture()!, delivery, true, signal)).toBeNull();
	f.flush();
	expect((await host.reconcile(host.capture()!, delivery, true, signal))?.delivery_id).toBe("delivery");
	expect(f.options).toEqual([{ deliverAs: "nextTurn", triggerTurn: true }]);
});
