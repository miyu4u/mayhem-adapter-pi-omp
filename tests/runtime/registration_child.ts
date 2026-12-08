import type { NativeSessionId } from "../../src/types";
import { join } from "node:path";
import { writeSync } from "node:fs";
import { BindingStore } from "../../src/gateway/binding-store";
import { createMayhemAdapter } from "../../src/connector";

const [kind, nativeId, phase, endpoint, bearer, workspace, profile, root] = process.argv.slice(2);
if (kind !== "pi" && kind !== "omp") throw new Error("invalid_host_kind");
const emit = (value: object) => writeSync(1, JSON.stringify(value) + "\n");
const client = createMayhemAdapter(endpoint, bearer);
const call = client.call.bind(client);
let registrationCalls = 0;
client.call = async (tool, action, args, context, signal) => {
	if (action === "sessions.register") registrationCalls++;
	const result = await call(tool, action, args, context, signal);
	if (phase === "lose_reply" && action === "sessions.register") {
		// Core committed and returned a proof. Exit before BindingStore can persist it.
		emit({ committed: result.session_id });
		process.exit(79);
	}
	return result;
};
const store = new BindingStore(join(root, "mayhem"), endpoint, { workspace, profile }, undefined, client, kind);
try {
	const bindings = await Promise.all(Array.from({ length: phase === "parallel" ? 3 : 1 }, () => store.bind(nativeId as NativeSessionId)));
	emit({ registrationCalls, bindings: bindings.map(({ session_id, incarnation }) => ({ session_id, incarnation })) });
	await store.release(nativeId as NativeSessionId);
} catch (error) {
	emit({ registrationCalls, error: error instanceof Error ? error.message : String(error) });
}
