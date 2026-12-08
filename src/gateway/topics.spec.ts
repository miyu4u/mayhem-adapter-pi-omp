import { expect, test } from "bun:test";
import type { Call, Context } from "./conversation";
import { TopicReader } from "./topics";

const binding: Context = { scope: { workspace: "w", profile: "p" }, session_id: "session", incarnation: 1 };
const signal = new AbortController().signal;
const read = { action: "topics.read", args: { subscription_id: "owned" } } as const;
const ack = { action: "topics.ack", args: { subscription_id: "owned", delivery_id: "first", stage: "delivered" } } as const;

test("a topic ACK needs a read by this binding and subscription", async () => {
	const actions: string[] = [];
	const call: Call = async (_tool, action, _args, context) => {
		expect(context).toEqual(binding);
		actions.push(action);
		return action === "topics.read" ? { items: [{ delivery_id: "first" }] } : { cursor_sequence: 17 };
	};
	const topics = new TopicReader(call, binding);
	await expect(topics.execute(ack, signal)).rejects.toThrow("not_found");
	const unreadResult = await topics.execute(read, signal);
	await expect(topics.execute(ack, signal)).rejects.toThrow("not_found");
	topics.observe(read, unreadResult);
	await expect(topics.execute({ ...ack, args: { ...ack.args, subscription_id: "another" } }, signal)).rejects.toThrow("not_found");
	await expect(new TopicReader(call, binding).execute(ack, signal)).rejects.toThrow("not_found");
	await expect(topics.execute(ack, signal)).resolves.toEqual({ cursor_sequence: 17 });
	await expect(topics.execute(ack, signal)).resolves.toEqual({ cursor_sequence: 17 });
	expect(actions).toEqual(["topics.read", "topics.ack", "topics.ack"]);
});

test("a failed ACK retains its evidence until ACK succeeds or the subscription is removed", async () => {
	let attempts = 0;
	const topics = new TopicReader(async (_tool, action) => {
		if (action === "topics.read") return { items: [{ delivery_id: "first" }] };
		if (action === "topics.ack" && ++attempts === 1) throw new Error("mcp_response_unavailable");
		return {};
	}, binding);
	topics.observe(read, await topics.execute(read, signal));
	await expect(topics.execute(ack, signal)).rejects.toThrow("mcp_response_unavailable");
	await topics.execute(ack, signal);
	topics.observe(read, await topics.execute(read, signal));
	await topics.execute({ action: "topics.unsubscribe", args: read.args }, signal);
	await expect(topics.execute(ack, signal)).rejects.toThrow("not_found");
	expect(attempts).toBe(2);
});
