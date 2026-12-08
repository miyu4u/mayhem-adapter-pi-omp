import type { ToolCallId } from "../types";
import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGateway, type GatewayContext } from ".";

test("gateway forwards the bound identity and only acknowledges a successfully presented topic read", async () => {
	const home = await mkdtemp(join(tmpdir(), "mayhem-gateway-"));
	const token = join(home, "token");
	const calls: unknown[] = [];
	const peer = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
		const { id, method, params } = await request.json();
		const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
		if (method === "initialize") return reply({ protocolVersion: "2025-03-26" });
		if (method === "notifications/initialized") return new Response(null, { status: 202 });
		const { action, args, context } = params.arguments;
		calls.push({ tool: params.name, action, args, context });
		if (action === "sessions.register") {
			return reply({ structuredContent: { session_id: "bound", incarnation: 1, resume_secret: "1".repeat(64) } });
		}
		if (action === "topics.read") {
			return reply({ structuredContent: { items: [{ delivery_id: "delivery" }], has_more: false } });
		}
		if (action === "topics.ack") return reply({ structuredContent: { cursor_sequence: 17 } });
		if (action === "list") return reply({ structuredContent: { items: [{ session_id: "peer" }], has_more: false } });
		if (action === "sessions.heartbeat") return reply({ structuredContent: {} });
		return Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message: "unexpected tool call" } });
	} });
	const env = {
		PI_CODING_AGENT_DIR: home, MAYHEM_MCP_URL: new URL("/mcp", peer.url).href,
		MAYHEM_BEARER_TOKEN_FILE: token, MAYHEM_WORKSPACE: "w", MAYHEM_PROFILE: "p", MAYHEM_PI_AUTO_POLL: "0",
	};
	const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
	Object.assign(process.env, env);
	const ctx = { sessionManager: { getSessionId: () => "native" } };
	const branches: string[] = [];
	let tick: (() => Promise<void>) | undefined;
	const gateway = createGateway<GatewayContext>("pi", {
		branch(_ctx, sessionId) {
			branches.push(sessionId);
			return { capture: () => null, isCurrent: () => false, reconcile: async () => null };
		},
		heartbeat(_ctx, heartbeat) {
			tick = heartbeat;
			return () => { tick = undefined; };
		},
	})!;
	const list = () => gateway.conversation("list-call" as ToolCallId, { action: "list", args: {} }, undefined, ctx);
	try {
		await writeFile(token, "synthetic", { mode: 0o600 });
		await expect(list()).rejects.toThrow("mayhem_inactive");
		await gateway.begin(ctx);
		expect(await list()).toEqual({ ok: true, details: { items: [{ session_id: "peer" }], has_more: false } });
		expect(branches).toEqual(["bound"]);
		const activeTick = tick;
		if (!activeTick) throw new Error("begin did not install a heartbeat");
		await activeTick();
		const read = { action: "topics.read", args: { subscription_id: "subscription" } };
		const ack = { action: "topics.ack", args: { subscription_id: "subscription", delivery_id: "delivery", stage: "delivered" } };
		await expect(gateway.topics(read, undefined, ctx, () => { throw new RangeError(); })).rejects.toThrow("mayhem_unavailable");
		await expect(gateway.topics(ack, undefined, ctx, result => result)).rejects.toThrow("not_found");
		expect(await gateway.topics(read, undefined, ctx, result => result.details.items)).toEqual([{ delivery_id: "delivery" }]);
		expect(await gateway.topics(ack, undefined, ctx, result => result.details)).toEqual({ cursor_sequence: 17 });
		await gateway.shutdown(ctx);
		expect(tick).toBeUndefined();
		await activeTick();
		await expect(list()).rejects.toThrow("mayhem_inactive");

		const scope = { workspace: "w", profile: "p" };
		const context = { scope, session_id: "bound", incarnation: 1 };
		const readCall = { tool: "mayhem_ops", ...read, context };
		const [registration, ...boundCalls] = calls;
		expect(registration).toMatchObject({
			tool: "mayhem_ops", action: "sessions.register", args: { host_kind: "pi" }, context: { scope },
		});
		expect(boundCalls).toEqual([
			{ tool: "mayhem", action: "list", args: {}, context },
			{ tool: "mayhem_ops", action: "sessions.heartbeat", args: {}, context },
			readCall,
			readCall,
			{ tool: "mayhem_ops", ...ack, context },
		]);
	} finally {
		await gateway.shutdown();
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		peer.stop(true);
		await rm(home, { recursive: true, force: true });
	}
});
