import type { ToolCallId } from "../types";
import { expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conversation as runConversation, persistOutboundMarker, publicError, recoverOutbound, validAction, type Args, type Call } from "./conversation";
import { McpError } from "../connector/mcp/errors";

test("known adapter failures remain actionable without exposing raw diagnostics", () => {
	for (const code of ["binding_owned_elsewhere", "resume_outcome_uncertain", "invalid_bearer_file", "mcp_action_rejected"]) {
		expect(publicError(new Error(code))).toBe(code);
	}
	expect(publicError(new McpError("mcp_forbidden"))).toBe("forbidden");
	expect(publicError(new Error("private response details"))).toBe("mayhem_unavailable");
});

test("each public action accepts only its own fields, never a caller-supplied binding", () => {
	for (const [action, args] of [
		["list", {}], ["list-cwd", {}], ["list-machine", {}], ["inbox", { cursor: "next" }],
		["list", { cwd: "/a b", machine_name: "desk one" }],
		["list-cwd", { cwd: "/a b" }], ["list-machine", { machine_name: "desk one" }],
		["send", { recipient_session_id: "peer", text: "note" }],
		["ask", { recipient_session_id: "peer", text: "question" }],
		["reply", { request_id: "r", text: "answer" }], ["status", { request_id: "r" }],
	]) expect(validAction({ action, args })).toBe(true);
	for (const value of [
		{ action: "list", args: { session_id: "peer" } }, { action: "ask", args: { text: "q" } },
		{ action: "list-cwd", args: { machine_name: "desk" } },
		{ action: "list-cwd", args: { request_id: "unused", text: "unused" } },
		{ action: "ask", args: { recipient_session_id: "peer", text: "question", cursor: "unused" } },
		{ action: "list-machine", args: { cwd: "/a" } },
		{ action: "reply", args: { request_id: "r", text: "  " } },
		{ action: "messages.ack", args: {} }, { action: "__proto__", args: {} },
		{ action: "send", args: { recipient_session_id: "p", text: "note", deadline_ms: 42 } },
		{ action: "inbox", args: {}, context: {} },
	]) expect(validAction(value)).toBe(false);
});

test("an ask with a lost acceptance recovers the original ID without resubmitting after resume", async () => {
	const root = await mkdtemp(join(tmpdir(), "mayhem-ask-"));
	try {
		const context = { scope: { workspace: "fixture", profile: "p" }, session_id: "s", incarnation: 1 };
		const args = { recipient_session_id: "peer", text: "fixture question" };
		const seen: Args[] = [];
		const call: Call = async (name, action, payload, bound) => {
			const key = String(bound.idempotency_key);
			const path = join(root, "ask", `${key}.json`);
			expect((await stat(path)).mode & 0o777).toBe(0o600);
			const intent = JSON.parse(await readFile(path, "utf8"));
			expect(intent.session_id).toBe("s");
			expect(intent.idempotency_key).toBe(key);
			expect(intent.payload).toBe(args.text);
			seen.push({ name, action, key, incarnation: bound.incarnation });
			if (action === "ask") throw new Error("mcp_response_unavailable");
			expect(payload).toEqual({ target_session_id: "peer", operation: "conversation.ask", payload: args.text });
			return { outcome: "found", record: { request_id: "original", status: "accepted" } };
		};
		for (const incarnation of [1, 2]) {
			expect(await conversation(call, root, "endpoint", { ...context, incarnation }, "native-call", "ask", args))
				.toEqual({ request_id: "original", status: "accepted" });
		}
		expect(seen.map(x => x.action)).toEqual(["ask", "rpc.lookup"]);
		expect(seen.map(x => x.incarnation)).toEqual([1, 1]);
		expect(seen[0].key).toBe(seen[1].key);
		await expect(conversation(call, root, "endpoint", context, "native-call", "ask", { ...args, text: "changed" }))
			.rejects.toThrow("idempotency_conflict");
		expect(seen.length).toBe(2);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("an accepted ask replays its original public result without a transport call", async () => {
	const root = await mkdtemp(join(tmpdir(), "mayhem-accepted-"));
	try {
		const context = { scope: { workspace: "fixture", profile: "p" }, session_id: "s", incarnation: 1 };
		const args = { recipient_session_id: "peer", text: "question" };
		const accepted = { request_id: "original", status: "accepted", extra: { value: 42 } };
		let calls = 0;
		const call: Call = async () => { calls++; return accepted; };
		expect(await conversation(call, root, "endpoint", context, "native-call", "ask", args)).toEqual(accepted);
		expect(await conversation(call, root, "endpoint", { ...context, incarnation: 2 }, "native-call", "ask", args)).toEqual(accepted);
		await expect(conversation(call, root, "endpoint", context, "native-call", "ask", { ...args, text: "different" }))
			.rejects.toThrow("idempotency_conflict");
		expect(calls).toBe(1);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("resume saves a completed lookup result and replay returns it without another call", async () => {
	const root = await mkdtemp(join(tmpdir(), "mayhem-completed-"));
	try {
		const context = { scope: { workspace: "fixture", profile: "p" }, session_id: "s", incarnation: 1 };
		const resumed = { ...context, incarnation: 2 };
		const args = { recipient_session_id: "peer", text: "question" };
		const completed = { request_id: "original", status: "succeeded", response: { text: "answer" } };
		const calls: string[] = [];
		const call: Call = async (_name, action) => {
			calls.push(action);
			if (action === "ask") throw new Error("mcp_response_unavailable");
			if (calls.length === 2) throw new Error("mcp_unavailable");
			return { outcome: "found", record: completed };
		};
		await expect(conversation(call, root, "endpoint", context, "native-call", "ask", args)).rejects.toThrow("mcp_unavailable");
		expect(await recoverOutbound(call, root, "endpoint", resumed, new AbortController().signal)).toEqual(["original"]);
		expect(await conversation(call, root, "endpoint", resumed, "native-call", "ask", args)).toEqual(completed);
		await expect(conversation(call, root, "endpoint", resumed, "native-call", "ask", { ...args, text: "different" }))
			.rejects.toThrow("idempotency_conflict");
		expect(calls).toEqual(["ask", "rpc.lookup", "rpc.lookup"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("an older ID-only ask record replays without a status lookup", async () => {
	const root = await mkdtemp(join(tmpdir(), "mayhem-old-"));
	try {
		const context = { scope: { workspace: "fixture", profile: "p" }, session_id: "s", incarnation: 1 };
		const args = { recipient_session_id: "peer", text: "question" };
		let key = "";
		let calls = 0;
		const call: Call = async (_name, _action, _args, bound) => {
			calls++;
			key = String(bound.idempotency_key);
			return { request_id: "original", status: "accepted" };
		};
		await conversation(call, root, "endpoint", context, "native-call", "ask", args);
		await writeFile(join(root, "ask", `${key}.result`), JSON.stringify({ request_id: "original" }));
		expect(await conversation(call, root, "endpoint", { ...context, incarnation: 2 }, "native-call", "ask", args))
			.toEqual({ request_id: "original" });
		expect(calls).toBe(1);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test.each(["permissions", "symlink"])("a saved result with unsafe %s is not replayed", async kind => {
	const root = await mkdtemp(join(tmpdir(), "mayhem-result-private-"));
	try {
		const context = { scope: { workspace: "w", profile: "p" }, session_id: "s", incarnation: 1 };
		const args = { recipient_session_id: "peer", text: "question" };
		let key = "";
		let calls = 0;
		const call: Call = async (_name, _action, _args, bound) => {
			calls++;
			key = String(bound.idempotency_key);
			return { request_id: "original" };
		};
		const run = () => conversation(call, root, "endpoint", context, "same", "ask", args);
		await run();
		const result = join(root, "ask", `${key}.result`);
		if (kind === "permissions") {
			await chmod(result, 0o644);
		} else {
			await rename(result, `${result}.saved`);
			await symlink(`${result}.saved`, result);
		}
		await expect(run()).rejects.toThrow("outbound_journal_unavailable");
		expect(calls).toBe(1);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test.each(["root", "action", "pending", "marker"])("an unprivate %s blocks send and recovery", async part => {
	const root = await mkdtemp(join(tmpdir(), "mayhem-journal-private-"));
	try {
		const context = { scope: { workspace: "w", profile: "p" }, session_id: "s", incarnation: 1 };
		const args = { recipient_session_id: "peer", text: "note" };
		const accepted = { message_id: "m", delivery_id: "d" };
		const keys: unknown[] = [];
		const call: Call = async (_name, _action, _args, bound) => {
			keys.push(bound.idempotency_key);
			if (keys.length === 1) throw new Error("mcp_response_unavailable");
			return accepted;
		};
		const run = () => conversation(call, root, "endpoint", context, "same", "send", args);
		await expect(run()).rejects.toThrow("mcp_response_unavailable");
		const action = join(root, "send");
		const pending = join(root, (await readdir(root)).find(name => name.startsWith("pending-"))!);
		const marker = join(pending, `send-${keys[0]}`);
		const target = { root, action, pending, marker }[part]!;
		if (part === "marker") {
			const content = await readFile(marker);
			await rm(marker);
			await writeFile(marker, content, { mode: 0o644 });
		} else {
			await chmod(target, 0o755);
		}
		let diagnostics = 0;
		const signal = new AbortController().signal;
		const recover = () => recoverOutbound(call, root, "endpoint", context, signal, () => { diagnostics++; });
		expect(await recover()).toEqual([]);
		expect(diagnostics).toBe(1);
		await expect(run()).rejects.toThrow("outbound_journal_unavailable");
		expect(keys).toHaveLength(1);
		await chmod(target, part === "marker" ? 0o600 : 0o700);
		await recover();
		expect(await run()).toEqual(accepted);
		expect(keys).toEqual([keys[0], keys[0]]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("an ambiguous lookup stays ambiguous on redelivery without creating another ask", async () => {
	const root = await mkdtemp(join(tmpdir(), "mayhem-unresolved-"));
	try {
		const actions: string[] = [];
		const call: Call = async (_name, action) => {
			actions.push(action);
			if (action === "ask") throw new Error("uncertain");
			return { outcome: "ambiguous" };
		};
		const context = { scope: { workspace: "fixture", profile: "p" }, session_id: "s", incarnation: 1 };
		for (let i = 0; i < 2; i++) {
			expect(await conversation(call, root, "endpoint", context, "native-call", "ask",
				{ recipient_session_id: "peer", text: "fixture question" })).toEqual({ outcome: "ambiguous" });
		}
		expect(actions).toEqual(["ask", "rpc.lookup", "rpc.lookup"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test.each(["mcp_forbidden", "forbidden"])("a send rejected with %s is never replayed on reconnect", async code => {
	const root = await mkdtemp(join(tmpdir(), "mayhem-denied-send-"));
	try {
		const context = { scope: { workspace: "fixture", profile: "p" }, session_id: "s", incarnation: 1 };
		const resumed = { ...context, incarnation: 2 };
		const endpoint = "http://fixture/mcp";
		const args = { recipient_session_id: "peer", text: "denied message" };
		const sends: string[] = [];
		const call: Call = async (_name, _action, payload, binding) => {
			sends.push(String(payload.text));
			if (binding.incarnation === 1) throw new McpError(code);
			return { message_id: "new-message", delivery_id: "new-delivery" };
		};
		await expect(conversation(call, root, endpoint, context, "denied", "send", args)).rejects.toThrow(code);
		await recoverOutbound(call, root, endpoint, resumed, new AbortController().signal);
		expect(sends).toEqual(["denied message"]);
		expect(await conversation(call, root, endpoint, resumed, "new", "send", { ...args, text: "new message" }))
			.toEqual({ message_id: "new-message", delivery_id: "new-delivery" });
		expect(sends).toEqual(["denied message", "new message"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a send with a lost response is recovered using its original idempotency key", async () => {
	const root = await mkdtemp(join(tmpdir(), "mayhem-unconfirmed-send-"));
	try {
		const context = { scope: { workspace: "fixture", profile: "p" }, session_id: "s", incarnation: 1 };
		const resumed = { ...context, incarnation: 2 };
		const endpoint = "http://fixture/mcp";
		const args = { recipient_session_id: "peer", text: "accepted but unconfirmed" };
		const accepted = { message_id: "original-message", delivery_id: "original-delivery" };
		const calls: { incarnation: unknown; key: unknown }[] = [];
		const call: Call = async (_name, action, payload, binding) => {
			expect(action).toBe("send");
			expect(payload).toEqual(args);
			calls.push({ incarnation: binding.incarnation, key: binding.idempotency_key });
			if (binding.incarnation === 1) throw new McpError("mcp_response_unavailable", true);
			return accepted;
		};
		await expect(conversation(call, root, endpoint, context, "original", "send", args))
			.rejects.toThrow("mcp_response_unavailable");
		await recoverOutbound(call, root, endpoint, resumed, new AbortController().signal);
		expect(await conversation(call, root, endpoint, resumed, "original", "send", args)).toEqual(accepted);
		expect(calls.map(c => c.incarnation)).toEqual([1, 2]);
		expect(calls[0].key).toBeString();
		expect(calls[1].key).toBe(calls[0].key);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("failed marker sync rolls back before recovery can dispatch", async () => {
	const root = await mkdtemp(join(tmpdir(), "mayhem-marker-rollback-"));
	try {
		const context = { scope: { workspace: "w", profile: "p" }, session_id: "s", incarnation: 1 };
		const key = "0".repeat(64);
		const intent = JSON.stringify({ scope: context.scope, session_id: context.session_id, idempotency_key: key,
			target_session_id: "peer", operation: "conversation.send", payload: "undispatched" });
		const path = join(root, "outbound.json");
		await writeFile(path, intent, { mode: 0o600 });
		const args = { recipient_session_id: "peer", text: "establish pending directory" };
		const sent: string[] = [];
		const call: Call = async (_name, action) => {
			sent.push(action);
			return { message_id: "m", delivery_id: "d" };
		};
		await conversation(call, root, "endpoint", context, "existing", "send", args);
		const pending = join(root, (await readdir(root)).find(name => name.startsWith("pending-"))!);
		const marker = join(pending, `send-${key}`);
		let syncs = 0;
		await expect(persistOutboundMarker(path, marker, intent, async () => {
			if (++syncs === 1) throw new Error("sync failed");
		})).rejects.toThrow("sync failed");
		expect(syncs).toBe(2);
		await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
		await recoverOutbound(call, root, "endpoint", context, new AbortController().signal);
		expect(sent).toEqual(["send"]);
		await writeFile(marker, "corrupt", { mode: 0o600 });
		await expect(persistOutboundMarker(path, marker, intent)).rejects.toThrow("outbound_journal_unavailable");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("same-key ask can dispatch after a failed pre-dispatch journal write is repaired", async () => {
	const root = await mkdtemp(join(tmpdir(), "mayhem-journal-retry-"));
	try {
		const context = { scope: { workspace: "w", profile: "p" }, session_id: "s", incarnation: 1 };
		const args = { recipient_session_id: "peer", text: "question" };
		const calls: string[] = [];
		const call: Call = async (_name, action) => {
			calls.push(action);
			return { request_id: "req_one" };
		};
		const run = () => conversation(call, root, "endpoint", context, "same", "ask", args);
		await writeFile(join(root, "ask"), "blocked");
		await expect(run()).rejects.toThrow("outbound_journal_unavailable");
		expect(calls).toEqual([]);
		await rm(join(root, "ask"));
		await expect(run()).resolves.toEqual({ request_id: "req_one" });
		await expect(run()).resolves.toEqual({ request_id: "req_one" });
		expect(calls).toEqual(["ask"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("resume retains unreadable and foreign intents while recovering the sender's other message", async () => {
	const root = await mkdtemp(join(tmpdir(), "mayhem-partial-replay-"));
	try {
		const context = { scope: { workspace: "w", profile: "p" }, session_id: "s", incarnation: 1 };
		const args = { recipient_session_id: "peer", text: "valid" };
		let key: unknown;
		await expect(conversation(async (_tool, _action, _args, bound) => {
			key = bound.idempotency_key;
			throw new Error("mcp_response_unavailable");
		}, root, "endpoint", context, "call", "send", args)).rejects.toThrow("mcp_response_unavailable");
		const pending = join(root, (await readdir(root)).find(name => name.startsWith("pending-"))!);
		const valid = JSON.parse(await readFile(join(pending, `send-${key}`), "utf8"));
		const damaged = join(pending, `send-${"0".repeat(64)}`);
		const foreign = join(pending, `send-${"1".repeat(64)}`);
		const other = JSON.stringify({ ...valid, session_id: "other", idempotency_key: "1".repeat(64) });
		await writeFile(damaged, "{", { mode: 0o600 });
		await writeFile(foreign, other, { mode: 0o600 });
		const sent: unknown[] = [];
		const call: Call = async (_tool, action, payload, bound) => {
			sent.push([action, payload, bound.idempotency_key]);
			return { message_id: "m", delivery_id: "d" };
		};
		const resumed = { ...context, incarnation: 2 };
		const signal = new AbortController().signal;
		await recoverOutbound(call, root, "endpoint", resumed, signal);
		let diagnostics = 0;
		const onUnreadable = () => { diagnostics++; };
		await recoverOutbound(call, root, "endpoint", resumed, signal, onUnreadable);
		expect(diagnostics).toBe(1);
		expect(sent).toEqual([["send", args, key]]);
		expect(await readFile(damaged, "utf8")).toBe("{");
		expect(await readFile(foreign, "utf8")).toBe(other);
		await rename(pending, `${pending}.saved`);
		await writeFile(pending, "unavailable");
		await expect(recoverOutbound(call, root, "endpoint", resumed, signal, onUnreadable)).resolves.toEqual([]);
		expect(diagnostics).toBe(2);
		await expect(conversation(call, root, "endpoint", resumed, "new", "send", args)).rejects.toThrow("outbound_journal_unavailable");
		expect(sent).toHaveLength(1);
		expect(await readFile(pending, "utf8")).toBe("unavailable");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

function conversation(
	call: Parameters<typeof runConversation>[0], root: string, endpoint: string,
	context: Parameters<typeof runConversation>[3], callId: string, action: Parameters<typeof runConversation>[5],
	args: Parameters<typeof runConversation>[6], signal?: AbortSignal,
) {
	return runConversation(call, root, endpoint, context, callId as ToolCallId | "", action, args, signal);
}
