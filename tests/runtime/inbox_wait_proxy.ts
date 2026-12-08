import { createMayhemAdapter } from "../../src/connector";

// One disposable Core and bearer from test_inbox_wait_proxy.py, no operator profile.
const [url, bearer, workspace, profile] = process.argv.slice(2);
if (new URL(url).hostname !== "127.0.0.1") throw Error("expected fixture loopback Core");
let idleMs = 8000, idleClosures = 0;
const proxy = Bun.serve({
	hostname: "127.0.0.1", port: 0, idleTimeout: 15,
	async fetch(req) {
		const headers = new Headers(req.headers);
		headers.delete("host");
		const body = await req.text();
		const controller = new AbortController();
		const arm = () => setTimeout(() => { idleClosures++; controller.abort(); }, idleMs);
		let idle = arm();
		try {
			const response = await fetch(`${url}/mcp`, { method: "POST", body, headers,
				signal: AbortSignal.any([req.signal, controller.signal]) });
			clearTimeout(idle);
			const reader = response.body?.getReader();
			if (!reader) return new Response(null, { status: response.status, headers: response.headers });
			const relay = new ReadableStream<Uint8Array>({
				async pull(out) {
					idle = arm();
					try {
						const chunk = await reader.read();
						if (chunk.done) out.close(); else out.enqueue(chunk.value);
					} finally { clearTimeout(idle); }
				},
				cancel() { clearTimeout(idle); return reader.cancel(); },
			});
			return new Response(relay, { status: response.status, headers: response.headers });
		} catch {
			clearTimeout(idle);
			return new Response(null, { status: controller.signal.aborted ? 504 : 502 });
		}
	},
});
const client = createMayhemAdapter(new URL("/mcp", proxy.url).href, bearer);
try {
	const scope = { workspace, profile };
	const { session_id, incarnation } = await client.call("mayhem_ops", "sessions.register", {
		host_kind: "operator", introduction: "Synthetic proxy test", capabilities: [], presence_ttl_ms: 300000,
	}, { scope });
	if (!await client.supportsInboxWait(new AbortController().signal)) throw Error("inbox wait not advertised");
	const context = { scope, session_id, incarnation };
	const start = performance.now();
	const page = await client.call("mayhem", "inbox", { wait_ms: 2500 }, context);
	const passed = performance.now() - start;
	if (!Array.isArray(page.items) || page.items.length || passed < 2400 || passed >= 4500) throw Error("valid deadline rejected");
	idleMs = 300;
	const prior = idleClosures;
	const short = performance.now();
	let code = "";
	try { await client.call("mayhem", "inbox", { wait_ms: 5000 }, context); }
	catch (error) { if (error instanceof Error) code = error.message; }
	const ended = performance.now() - short;
	if (idleClosures === prior || !["mcp_unavailable", "mcp_response_unavailable", "mcp_invalid_response"].includes(code) || ended >= 5000) {
		throw Error(`expected short proxy idle timeout (${code}, ${Math.round(ended)}ms)`);
	}
	console.log(JSON.stringify({ core_ms: 2500, client_ms: 4500, proxy_idle_ms: 8000, empty_ms: Math.round(passed),
		short_proxy_idle_ms: idleMs, short_elapsed_ms: Math.round(ended), short_error: code }));
} finally {
	await proxy.stop(true);
}
