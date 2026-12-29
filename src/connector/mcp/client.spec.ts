import { expect, test } from "bun:test";
import { McpClient } from "./client";
import { McpError } from "./errors";
import type { McpTransport } from "./transports/interface";
import type { McpObject } from "./types";

const clientInfo = { name: "test-connector", version: "1.0.0" };
const packet = (result: McpObject = {}, headers?: HeadersInit) => ({ result, headers: new Headers(headers) });

test("concurrent consumers share negotiation and send generic MCP tool arguments on the negotiated session", async () => {
	const requests: { method: string; params?: McpObject; session?: string }[] = [];
	const client = new McpClient({ async post(method, params, session) {
		requests.push({ method, params, session: session && [session.version, session.id].join(":") });
		if (method === "initialize") return packet({ protocolVersion: "2025-06-18" }, { "MCP-Session-Id": "test" });
		if (method === "tools/list") return packet({ tools: [{ name: "demo" }] });
		if (method === "tools/call") return packet({ content: [{ type: "text", text: "demo result" }] });
		return packet();
	} }, clientInfo);

	const [listed, called] = await Promise.all([
		client.connect().then(session => session.listTools()),
		client.connect().then(session => session.callTool("demo", { input: 42 })),
	]);
	expect(listed).toEqual({ tools: [{ name: "demo" }] });
	expect(called).toEqual({ content: [{ type: "text", text: "demo result" }] });
	expect(requests.slice(0, 2)).toEqual([
		{ method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo }, session: undefined },
		{ method: "notifications/initialized", params: undefined, session: "2025-06-18:test" },
	]);
	expect(requests.slice(2).sort((left, right) => left.method.localeCompare(right.method))).toEqual([
		{ method: "tools/call", params: { name: "demo", arguments: { input: 42 } }, session: "2025-06-18:test" },
		{ method: "tools/list", params: {}, session: "2025-06-18:test" },
	]);
});

test("a rejected negotiation blocks both callers' tool requests and permits the next connection", async () => {
	const requests: Array<[method: string, sessionId: string | null | undefined]> = [];
	let handshakes = 0;
	const client = new McpClient({ async post(method, _params, session) {
		requests.push([method, session?.id]);
		if (method === "initialize") {
			if (++handshakes === 1) return packet({ protocolVersion: "2099-01-01" }, { "MCP-Session-Id": "rejected" });
			return packet({ protocolVersion: "2025-06-18" }, { "MCP-Session-Id": "replacement" });
		}
		if (method === "tools/list") return packet({ tools: [{ name: "demo" }] });
		return packet();
	} }, clientInfo);

	const list = () => client.connect().then(session => session.listTools());
	const call = client.connect().then(session => session.callTool("demo", {}));
	const outcomes = await Promise.allSettled([call, list()]);
	for (const outcome of outcomes) {
		expect(outcome).toEqual({ status: "rejected", reason: new McpError("mcp_unsupported_protocol") });
	}
	expect(requests).toEqual([["initialize", undefined]]);
	requests.length = 0;

	await expect(list()).resolves.toEqual({ tools: [{ name: "demo" }] });
	expect(requests).toEqual([
		["initialize", undefined],
		["notifications/initialized", "replacement"],
		["tools/list", "replacement"],
	]);
});

test("an expired call on a replaced session surfaces its error and leaves the replacement connected", async () => {
	const lateReply = Promise.withResolvers<ReturnType<typeof packet>>();
	const toolSessions: Array<string | null | undefined> = [];
	let handshakes = 0;
	const transport: McpTransport = { async post(method, _params, session) {
		if (method === "initialize") return packet({ protocolVersion: "2025-03-26" }, { "MCP-Session-Id": String(++handshakes) });
		if (method === "tools/call") {
			toolSessions.push(session?.id);
			if (session?.id === "1") return lateReply.promise;
			return packet({ content: [{ type: "text", text: "replacement result" }] });
		}
		return packet();
	} };
	const client = new McpClient(transport, clientInfo);
	const old = await client.connect();
	const outcomes = Promise.allSettled([old.callTool("demo", {})]);
	client.resetSession();
	await client.connect();
	lateReply.reject(new McpError("mcp_session_expired"));
	expect(await outcomes).toEqual([{ status: "rejected", reason: new McpError("mcp_session_expired") }]);

	const current = await client.connect();
	expect(await current.callTool("demo", {})).toEqual({ content: [{ type: "text", text: "replacement result" }] });
	expect(handshakes).toBe(2);
	expect(toolSessions).toEqual(["1", "2"]);
});
