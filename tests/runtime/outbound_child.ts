import { writeSync } from "node:fs";
import { createSurfaceRuntime } from "../../src/surface/runtime";
import { McpAdapter } from "../../src/connector/adapter/mcp-adapter";

// The fixture can exit after Core commits, before the conversation handler sees the adapter result.
const [kind, native, phase, action, target, body] = process.argv.slice(2);
if (kind !== "pi" && kind !== "omp") throw new Error("invalid kind");
const trace = (record: object) => writeSync(1, JSON.stringify(record) + "\n");
const original = McpAdapter.prototype.call;
McpAdapter.prototype.call = async function(tool, op, args, context, signal, dispatch) {
	if (phase === "before" && op === action) process.exit(79);
	const result = await original.call(this, tool, op, args, context, signal, dispatch);
	trace({ op, result: op === "sessions.register" ? { session_id: result.session_id, incarnation: result.incarnation } : result });
	if (phase === "after" && op === action) process.exit(79);
	return result;
};
const unexpected = () => { throw new Error("unexpected delivery"); };
const runtime = createSurfaceRuntime(kind, { appendEntry: unexpected, sendMessage: unexpected }, () => () => {});
if (!runtime) throw new Error("missing runtime");
const ctx = { isIdle: () => true, sessionManager: {
	getSessionId: () => native, getSessionFile: () => undefined, getLeafId: () => null, getBranch: () => [],
} };
await runtime.begin(ctx);
if (phase !== "resume") {
	const id = phase === "before" ? "never-committed" : `call-${action}`;
	try {
		const args = action === "list" ? {} : { recipient_session_id: target, text: body };
		const result = await runtime.conversation(id, { action, args },
			undefined, undefined, ctx);
		trace({ output: result.details });
	} catch (error) {
		trace({ output: { error: (error as Error).message } });
	}
}
await runtime.shutdown();
