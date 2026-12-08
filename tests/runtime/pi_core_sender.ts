import { randomUUID } from "node:crypto";
import { createMayhemAdapter, McpError } from "../../src/connector";

// Independent synthetic peer for the real Core gate. Only public IDs leave this process.
const [url, tokenFile, workspace, profile, recipient, expectation] = process.argv.slice(2);
if (!url || new URL(url).hostname !== "127.0.0.1" || !tokenFile || !workspace || !profile || !recipient) {
	throw new Error("isolated_core_inputs_required");
}
const client = createMayhemAdapter(url, tokenFile);
const scope = { workspace, profile };
const { session_id, incarnation } = await client.call("mayhem_ops", "sessions.register", {
	host_kind: expectation === "list" ? "hermes" : "pi", introduction: "Pi acceptance peer", capabilities: [],
}, { scope });
if (typeof session_id !== "string" || !Number.isSafeInteger(incarnation)) throw new Error("peer_binding_missing");
if (expectation === "list") {
	const { items } = await client.call("mayhem", "list", {}, { scope, session_id, incarnation });
	if (!Array.isArray(items)) throw new Error("peer_list_missing");
	console.log(JSON.stringify(items.filter(item => item.session_id === recipient)));
	process.exit(0);
}
const result: Record<string, unknown> = await client.call("mayhem", "send", {
	recipient_session_id: recipient, text: "Pi real Core acceptance message",
}, { scope, session_id, incarnation, idempotency_key: randomUUID() }).catch((error: unknown) => {
	if (expectation === "forbidden" && error instanceof McpError && error.message === "forbidden") {
		return { rejected: error.message };
	}
	throw error;
});
if (expectation === "forbidden") {
	if (!("rejected" in result)) throw new Error("ungranted_send_accepted");
} else if (typeof result.message_id !== "string" || typeof result.delivery_id !== "string") {
	throw new Error("peer_send_missing");
}
const { message_id, delivery_id, rejected } = result;
console.log(JSON.stringify({ message_id, delivery_id, rejected }));
