import type { ToolCallId } from "../../types";
import { serve, sleep } from "bun";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createMayhemAdapter, McpError } from "..";
import { conversation, type Call } from "../../gateway/conversation";
import { StreamableHttpTransport } from "../mcp/transports/streamable-http";

let directory: string, tokenFile: string;
const servers: { stop(force: boolean): Promise<void> }[] = [];
beforeEach(async () => {
	directory = await mkdtemp(join(import.meta.dir, ".mcp-test-"));
	tokenFile = join(directory, "token");
	await writeFile(tokenFile, "synthetic-bearer\n", { mode: 0o600 });
});
afterEach(async () => {
	await Promise.all(servers.splice(0).map(server => server.stop(true)));
	await rm(directory, { recursive: true, force: true });
});

function server(handler: (request: Request) => Promise<Response> | Response) {
	const local = serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
	servers.push(local);
	return new URL("/mcp", local.url).href;
}
type RequestBody = { method: string; id: string; params?: Record<string, unknown> };
const reply = (id: string, result: Record<string, unknown>, headers?: Record<string, string>) =>
	Response.json({ id, jsonrpc: "2.0", result }, { headers });
function session(handler: (body: RequestBody) => Response) {
	return server(async request => {
		const body: RequestBody = await request.json();
		if (body.method === "initialize") {
			return reply(body.id, { protocolVersion: "2025-03-26" }, { "MCP-Session-Id": "synthetic" });
		}
		if (body.method === "notifications/initialized") {
			return new Response(null, { status: 202 });
		}
		return handler(body);
	});
}

test("a guard invalidated during handshake prevents the tool POST", async () => {
	let allowed = true;
	const methods: string[] = [];
	const url = server(async request => {
		const body: RequestBody = await request.json();
		methods.push(body.method);
		if (body.method === "initialize") {
			allowed = false;
			return reply(body.id, { protocolVersion: "2025-03-26" });
		}
		if (body.method === "notifications/initialized") {
			return new Response(null, { status: 202 });
		}
		return reply(body.id, { structuredContent: { acknowledged: true } });
	});
	const adapter = createMayhemAdapter(url, tokenFile);
	const beforeSend = () => allowed;

	const call = adapter.call("mayhem_ops", "messages.ack", {}, {}, undefined, undefined, beforeSend);
	await expect(call).rejects.toMatchObject({ message: "mcp_cancelled", outcomeUnknown: false });
	expect(methods).toEqual(["initialize", "notifications/initialized"]);
});

test("a guard invalidated while the transport awaits the bearer prevents any POST", async () => {
	let allowed = true;
	let posts = 0;
	const url = server(async request => {
		posts++;
		const body: RequestBody = await request.json();
		return reply(body.id, {});
	});
	const transport = new StreamableHttpTransport(url, tokenFile);
	const pendingPost = transport.post("tools/call", {}, undefined, { beforeSend: () => allowed });
	allowed = false;

	await expect(pendingPost).rejects.toMatchObject({ message: "mcp_cancelled", outcomeUnknown: false });
	expect(posts).toBe(0);
});

test("each permitted tool call sends one POST; false and throwing guards do not send", async () => {
	let posts = 0;
	const acknowledgment = { acknowledged: true };
	const url = session(body => {
		posts++;
		return reply(body.id, { structuredContent: acknowledgment });
	});
	const adapter = createMayhemAdapter(url, tokenFile);
	const call = (beforeSend?: () => boolean) =>
		adapter.call("mayhem_ops", "messages.ack", {}, {}, undefined, undefined, beforeSend);
	const throwFromGuard = () => {
		throw new Error("private guard error");
	};

	await expect(call(() => true)).resolves.toEqual(acknowledgment);
	expect(posts).toBe(1);

	for (const beforeSend of [() => false, throwFromGuard]) {
		const rejection = await call(beforeSend).catch((error: unknown) => error);
		expect(rejection).toBeInstanceOf(McpError);
		expect(rejection).toMatchObject({ message: "mcp_cancelled", outcomeUnknown: false });
		expect(posts).toBe(1);
	}

	await expect(call()).resolves.toEqual(acknowledgment);
	expect(posts).toBe(2);
});

test("negotiates once; both tools use the session, negotiated revision and current private bearer", async () => {
	const observations: { body: RequestBody; headers: Headers }[] = [];
	const url = server(async request => {
		const body: RequestBody = await request.json();
		observations.push({ body, headers: request.headers });
		if (body.method === "initialize") {
			await writeFile(tokenFile, "synthetic-rotated");
			return reply(body.id, { protocolVersion: "2025-11-25" }, { "Mcp-Session-Id": "transport-123" });
		}
		if (body.method === "notifications/initialized") {
			return new Response(null, { status: 202 });
		}
		const packet = {
			jsonrpc: "2.0",
			id: body.id,
			result: {
				structuredContent: {
					items: [{ delivery_id: "d", text: "한글", resume_secret: "synthetic-private" }],
				},
			},
		};
		// Keep the SSE socket open after a multiline response with a split UTF-8 codepoint.
		const sse = `: heartbeat\r\n\r\ndata: {"id":"unrelated"}\r\n\r\ndata: ${JSON.stringify(packet).replace(',"result":', ',\r\ndata: "result":')}\r\n\r\n`;
		const bytes = new TextEncoder().encode(sse);
		const cut = bytes.indexOf(0xed) + 1;
		return new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(bytes.subarray(0, cut));
					controller.enqueue(bytes.subarray(cut));
				},
			}),
			{ headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
		);
	});
	const client = createMayhemAdapter(url, tokenFile),
		context = { scope: { workspace: "w", profile: "p" } };
	const [inbox] = await Promise.all([
		client.call("mayhem", "inbox", { cursor: "c" }, context),
		client.call("mayhem_ops", "announce.snapshot", {}, context),
	]);
	expect(inbox).toEqual({ items: [{ delivery_id: "d", text: "한글" }] });
	expect(observations.map(row => row.body.method)).toEqual([
		"initialize",
		"notifications/initialized",
		"tools/call",
		"tools/call",
	]);
	const [init, initialized, ...calls] = observations;
	expect(init?.body.params).toMatchObject({ protocolVersion: "2025-03-26", capabilities: {} });
	expect(init?.headers.get("authorization")).toBe("Bearer synthetic-bearer");
	expect(initialized?.body).not.toHaveProperty("id");
	for (const req of observations.slice(1)) {
		expect(req.headers.get("mcp-session-id")).toBe("transport-123");
		expect(req.headers.get("mcp-protocol-version")).toBe("2025-11-25");
		expect(req.headers.get("authorization")).toBe("Bearer synthetic-rotated");
	}
	expect(calls.map(row => row.body.params)).toContainEqual({
		name: "mayhem",
		arguments: { action: "inbox", args: { cursor: "c" }, context },
	});
});

test("never follows redirects carrying bearer credentials or action arguments", async () => {
	let forwarded = false;
	const other = server(() => {
		forwarded = true;
		return new Response(null, { status: 200 });
	});
	const url = session(() => new Response(null, { status: 307, headers: { Location: other } }));
	await expect(createMayhemAdapter(url, tokenFile).call("mayhem", "list", {}, {})).rejects.toThrow("mcp_unavailable");
	expect(forwarded).toBe(false);
});

test("exposes only status and Retry-After for 429 and 503, without replaying a request", async () => {
	let n = 0;
	const until = new Date(Date.now() + 60_000).toUTCString();
	const client = createMayhemAdapter(
		session(() => {
			n++;
			return new Response("private", {
				status: n === 1 ? 429 : 503,
				headers: { "Retry-After": n === 1 ? "12" : until },
			});
		}),
		tokenFile,
	);
	await expect(client.call("mayhem", "inbox", {}, {})).rejects.toMatchObject({
		httpStatus: 429,
		retryAfterMs: 12000,
		message: "mcp_unavailable",
	});
	await expect(client.call("mayhem", "inbox", {}, {})).rejects.toMatchObject({
		httpStatus: 503,
		retryAfterMs: expect.any(Number),
	});
	expect(n).toBe(2);
});

test("operations never expose nested proofs or receipt evidence; only registration returns the top-level resume proof", async () => {
	const client = createMayhemAdapter(
		session(({ id }) =>
			reply(id, {
				structuredContent: {
					session_id: "logical",
					resume_secret: "top-level",
					record: [
						{
							status: "accepted",
							claim_proof: "private",
							evidence: { native_path: "private" },
							Resume_Secret: "nested",
							authorization: "private",
						},
					],
				},
			}),
		),
		tokenFile,
	);
	const expected = { session_id: "logical", record: [{ status: "accepted" }] };
	expect(await client.call("mayhem_ops", "messages.status", {}, {})).toEqual(expected);
	expect(await client.call("mayhem_ops", "sessions.register", {}, {})).toEqual({
		...expected,
		resume_secret: "top-level",
	});
});

test("reconciled ask persists only the transport-filtered lookup record", async () => {
	let calls = 0;
	const url = session(({ id }) => {
		calls++;
		if (calls === 1) {
			return reply(id, { isError: true, structuredContent: { code: "uncertain" } });
		}
		return reply(id, {
			structuredContent: {
				outcome: "found",
				record: {
					request_id: "original",
					status: "succeeded",
					response: { text: "answer", token: "secret" },
					resume_secret: "secret",
					evidence: { proof: "secret" },
				},
			},
		});
	});
	const client = createMayhemAdapter(url, tokenFile);
	const context = { scope: { workspace: "w", profile: "p" }, session_id: "s", incarnation: 1 };
	const args = { recipient_session_id: "peer", text: "question" };
	const expected = { request_id: "original", status: "succeeded", response: { text: "answer" } };
	const call: Call = (name, action, actionArgs, actionContext, signal, beforeSend) =>
		client.call(name, action, actionArgs, actionContext, signal, undefined, beforeSend);
	expect(await conversation(call, directory, url, context, "native" as ToolCallId, "ask", args)).toEqual(expected);
	const resultFile = (await readdir(join(directory, "ask"))).find(name => name.endsWith(".result"));
	expect(resultFile).toBeDefined();
	expect(JSON.parse(await readFile(join(directory, "ask", resultFile!), "utf8"))).toEqual(expected);
	expect(
		await conversation(call, directory, url, { ...context, incarnation: 2 }, "native" as ToolCallId, "ask", args),
	).toEqual(expected);
	expect(calls).toBe(2);
});

test("expired transport is reinitialized on the next call, without replaying a mutation", async () => {
	const methods: string[] = [];
	const url = server(async req => {
		const body: RequestBody = await req.json();
		methods.push(body.method);
		if (body.method === "initialize") {
			return reply(body.id, { protocolVersion: "2025-06-18" }, { "MCP-Session-Id": "synthetic" });
		}
		if (body.method === "notifications/initialized") {
			return new Response(null, { status: 202 });
		}
		return methods.length === 3
			? new Response(null, { status: 404 })
			: reply(body.id, { structuredContent: { ok: true } });
	});
	const client = createMayhemAdapter(url, tokenFile);
	await expect(client.call("mayhem", "send", {}, {})).rejects.toThrow("mcp_session_expired");
	expect(await client.call("mayhem", "status", {}, {})).toEqual({ ok: true });
	expect(methods).toEqual([
		"initialize",
		"notifications/initialized",
		"tools/call",
		"initialize",
		"notifications/initialized",
		"tools/call",
	]);
});

test("rejects untrusted response fields, oversized packets and uncorrelated errors using only fixed codes", async () => {
	let mode = 0;
	const url = session(body => {
		switch (++mode) {
			case 1: {
				return reply(body.id, { isError: true, structuredContent: { code: "private-diagnostic" } });
			}
			case 2: {
				return reply(body.id, {
					isError: true,
					structuredContent: { code: "stale_incarnation", details: "private" },
				});
			}
			case 3: {
				return reply("wrong-id", { structuredContent: { token: "private" } });
			}
			case 4: {
				return reply(body.id, { structuredContent: { huge: "a".repeat(1 << 20) } });
			}
			default: {
				return new Response("private-body", { status: 403 });
			}
		}
	});
	const client = createMayhemAdapter(url, tokenFile);
	for (const expected of [
		"mcp_action_rejected",
		"stale_incarnation",
		"mcp_invalid_response",
		"mcp_invalid_response",
		"mcp_forbidden",
	]) {
		await expect(client.call("mayhem", "list", {}, {})).rejects.toMatchObject({ message: expected });
	}
});

test.each(["unauthorized", "resume_unavailable"])(
	"registration code %s is a definite refusal",
	async (code: string) => {
		const url = session(body => reply(body.id, { isError: true, structuredContent: { code } }));
		const client = createMayhemAdapter(url, tokenFile);
		await expect(client.call("mayhem_ops", "sessions.register", {}, {})).rejects.toMatchObject({
			message: code,
			outcomeUnknown: false,
		});
		await expect(client.call("mayhem", "send", {}, {})).rejects.toMatchObject({
			message: "mcp_action_rejected",
			outcomeUnknown: true,
		});
	},
);

test("legacy registration drops optional metadata after an explicit pre-dispatch args rejection", async () => {
	const requests: unknown[] = [];
	const action = "sessions.register";
	const context = { scope: { workspace: "fixture", profile: "profile" } };
	const resume = { host_kind: "pi", resume_session_id: "known", resume_secret: "proof" };
	const args = { ...resume, cwd: "/fixture", machine_name: "machine" };
	const url = session(body => {
		const request = body.params?.arguments;
		if (
			typeof request !== "object" ||
			request === null ||
			!("args" in request) ||
			typeof request.args !== "object" ||
			request.args === null
		) {
			throw new Error("missing tool arguments");
		}
		requests.push(request);
		return reply(
			body.id,
			"cwd" in request.args
				? {
						isError: true,
						structuredContent: { action, code: "invalid_input", field: "args" },
					}
				: { structuredContent: { session_id: "known", incarnation: 2 } },
		);
	});
	const client = createMayhemAdapter(url, tokenFile);
	await expect(client.call("mayhem_ops", action, args, context)).resolves.toEqual({
		session_id: "known",
		incarnation: 2,
	});
	expect(requests).toEqual([
		{ action, args, context },
		{ action, args: resume, context },
	]);
});

test("legacy registration does not retry after the guard becomes false", async () => {
	let posts = 0;
	let allowed = true;
	const action = "sessions.register";
	const url = session(body => {
		posts++;
		allowed = false;
		return reply(body.id, { isError: true, structuredContent: { action, code: "invalid_input", field: "args" } });
	});
	const adapter = createMayhemAdapter(url, tokenFile);
	const beforeSend = () => allowed;

	const registration = adapter.call("mayhem_ops", action, { cwd: "/fixture" }, {}, undefined, undefined, beforeSend);
	await expect(registration).rejects.toMatchObject({ message: "mcp_cancelled", outcomeUnknown: false });
	expect(posts).toBe(1);
});

test("dispatch cancellation after a proof rotation is sent still returns the replacement proof", async () => {
	const dispatch = new AbortController();
	const action = "sessions.register";
	const priorProof = { resume_session_id: "known", resume_secret: "old" };
	const replacement = { session_id: "known", resume_secret: "replacement" };
	let posts = 0;
	const url = session(body => {
		posts++;
		dispatch.abort();
		return reply(body.id, { structuredContent: replacement });
	});
	const adapter = createMayhemAdapter(url, tokenFile);

	const rotation = adapter.call("mayhem_ops", action, priorProof, {}, undefined, dispatch.signal);
	await expect(rotation).resolves.toEqual(replacement);

	await expect(adapter.call("mayhem_ops", action, {}, {}, undefined, dispatch.signal)).rejects.toMatchObject({
		message: "mcp_cancelled",
		outcomeUnknown: false,
	});
	expect(posts).toBe(1);
});

test.each(["args.resume_secret", undefined])(
	"registration refusal at %s preserves metadata without replay",
	async field => {
		let calls = 0;
		const action = "sessions.register";
		const url = session(body => {
			calls++;
			return reply(body.id, { isError: true, structuredContent: { action, code: "invalid_input", field } });
		});
		const client = createMayhemAdapter(url, tokenFile);
		await expect(client.call("mayhem_ops", action, { cwd: "/fixture" }, {})).rejects.toThrow("invalid_input");
		expect(calls).toBe(1);
	},
);

test.each([401, 403])("HTTP %i on send is a definite refusal, without transport replay", async status => {
	let sends = 0;
	const url = session(body => {
		expect(body.method).toBe("tools/call");
		sends++;
		return new Response(null, { status });
	});
	const client = createMayhemAdapter(url, tokenFile);
	await expect(
		client.call("mayhem", "send", { recipient_session_id: "peer", text: "fixture" }, {}),
	).rejects.toMatchObject({ message: "mcp_forbidden", outcomeUnknown: false });
	expect(sends).toBe(1);
});

test("bearer is never read through a symlink or sent from an insecure file or endpoint", async () => {
	let received = 0;
	const url = server(() => {
		received++;
		return new Response(null, { status: 401 });
	});
	for (const bad of [
		url.replace("127.0.0.1", "example.invalid"),
		url.replace("/mcp", "/else"),
		`${url}?q=private`,
		`${url}#private`,
		url.replace("//", "//name:private@"),
	]) {
		expect(() => createMayhemAdapter(bad, tokenFile)).toThrow("invalid_mcp_configuration");
	}
	expect(() => createMayhemAdapter(url, "relative")).toThrow("invalid_mcp_configuration");
	const link = join(directory, "link");
	await symlink(tokenFile, link);
	await expect(createMayhemAdapter(url, link).call("mayhem", "list", {}, {})).rejects.toThrow("invalid_bearer_file");
	await chmod(tokenFile, 0o644);
	const client = createMayhemAdapter(url, tokenFile);
	await expect(client.call("mayhem", "list", {}, {})).rejects.toThrow("invalid_bearer_file");
	await chmod(tokenFile, 0o600);
	await writeFile(tokenFile, Buffer.from([0xe1]));
	await expect(client.call("mayhem", "list", {}, {})).rejects.toThrow("invalid_bearer_file");
	expect(received).toBe(0);
});

test("a stalled body times out; caller cancellation cannot expose the abort reason", async () => {
	const streaming = () =>
		new Response(
			new ReadableStream({
				start(c) {
					c.enqueue(new TextEncoder().encode(": ping\n\n"));
				},
			}),
			{ headers: { "Content-Type": "text/event-stream" } },
		);
	const client = createMayhemAdapter(session(streaming), tokenFile);
	await expect(client.call("mayhem", "list", {}, {})).rejects.toMatchObject({
		message: "mcp_response_unavailable",
		outcomeUnknown: true,
	});
	const started = Promise.withResolvers<void>();
	const aborted = createMayhemAdapter(
		session(() => {
			started.resolve();
			return streaming();
		}),
		tokenFile,
	);
	const cancel = new AbortController();
	const call = aborted.call("mayhem", "ask", {}, {}, cancel.signal);
	await started.promise;
	cancel.abort("private-diagnostic");
	await expect(call).rejects.toMatchObject({ message: "mcp_cancelled", outcomeUnknown: true });
}, 4000);

test("a topic read can return after Core's requested wait exceeds the normal transport deadline", async () => {
	const waitMs = 2100;
	const page = { items: [], has_more: false };
	const client = createMayhemAdapter(
		session(
			body =>
				new Response(
					new ReadableStream({
						async start(controller) {
							await sleep(waitMs);
							controller.enqueue(
								new TextEncoder().encode(
									JSON.stringify({
										jsonrpc: "2.0",
										id: body.id,
										result: { structuredContent: page },
									}),
								),
							);
							controller.close();
						},
					}),
					{ headers: { "Content-Type": "application/json" } },
				),
		),
		tokenFile,
	);
	expect(await client.call("mayhem_ops", "topics.read", { subscription_id: "sub", wait_ms: waitMs }, {})).toEqual(
		page,
	);
});

test("only the current transport session's inbox schema authorizes an extended inbox deadline", async () => {
	const wait = { type: "integer", minimum: 0, maximum: 30000 };
	let action = "topics.read";
	const sent: unknown[] = [];
	const endpoint = server(async request => {
		const { id, method, params } = await request.json();
		if (method === "initialize") {
			return reply(id, { protocolVersion: "2025-03-26" });
		}
		if (method === "notifications/initialized") {
			return new Response(null, { status: 202 });
		}
		if (method === "tools/list") {
			return reply(id, {
				tools: [
					{
						name: "mayhem",
						inputSchema: {
							oneOf: [
								{ properties: { action: { const: action }, args: { properties: { wait_ms: wait } } } },
							],
						},
					},
				],
			});
		}
		sent.push(params.arguments.args);
		if (params.arguments.args.wait_ms) {
			await sleep(params.arguments.args.wait_ms);
		}
		return reply(id, { structuredContent: { items: [], has_more: false } });
	});
	const client = createMayhemAdapter(endpoint, tokenFile),
		signal = new AbortController().signal;
	const run = () => client.call("mayhem", "inbox", { wait_ms: 2100 }, {});
	await run();
	expect(await client.supportsInboxWait(signal)).toBe(false);
	await run();
	action = "inbox";
	expect(await client.supportsInboxWait(signal)).toBe(true);
	const start = performance.now();
	expect(await run()).toEqual({ items: [], has_more: false });
	expect(performance.now() - start).toBeGreaterThan(2000);
	client.resetSession();
	await run();
	expect(sent).toEqual([{}, {}, { wait_ms: 2100 }, {}]);
});

test("a late inbox catalog reply cannot enable waiting on the replacement session", async () => {
	const requested = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const sent: unknown[] = [];
	const endpoint = server(async request => {
		const { id, method, params } = await request.json();
		if (method === "initialize") {
			return reply(id, { protocolVersion: "2025-03-26" });
		}
		if (method === "notifications/initialized") {
			return new Response(null, { status: 202 });
		}
		if (method === "tools/list") {
			requested.resolve();
			await release.promise;
			return reply(id, {
				tools: [
					{
						name: "mayhem",
						inputSchema: {
							oneOf: [
								{
									properties: {
										action: { const: "inbox" },
										args: {
											properties: { wait_ms: { type: "integer", minimum: 0, maximum: 30000 } },
										},
									},
								},
							],
						},
					},
				],
			});
		}
		sent.push(params.arguments.args);
		return reply(id, { structuredContent: { items: [], has_more: false } });
	});
	const adapter = createMayhemAdapter(endpoint, tokenFile);
	const read = () => adapter.call("mayhem", "inbox", { wait_ms: 3000 }, {});
	await read();
	const probe = adapter.supportsInboxWait(new AbortController().signal);
	await requested.promise;
	try {
		adapter.resetSession();
		await read();
	} finally {
		release.resolve();
	}
	expect(await probe).toBe(false);
	await read();
	expect(sent).toEqual([{}, {}, {}]);
});

test("a refused catalog disables wait_ms without changing the inbox's own access result", async () => {
	let catalog = 200,
		inbox = 200;
	const args: unknown[] = [];
	const client = createMayhemAdapter(
		server(async request => {
			const { id, method, params } = await request.json();
			if (method === "initialize") {
				return reply(id, { protocolVersion: "2025-03-26" });
			}
			if (method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}
			if (method === "tools/list") {
				if (catalog !== 200) {
					return new Response(null, { status: catalog });
				}
				return reply(id, {
					tools: [
						{
							name: "mayhem",
							inputSchema: {
								oneOf: [
									{
										properties: {
											action: { const: "inbox" },
											args: {
												properties: {
													wait_ms: { type: "integer", minimum: 0, maximum: 30000 },
												},
											},
										},
									},
								],
							},
						},
					],
				});
			}
			args.push(params.arguments.args);
			return inbox === 200
				? reply(id, { structuredContent: { items: ["delivery"] } })
				: new Response(null, { status: inbox });
		}),
		tokenFile,
	);
	const read = () => client.call("mayhem", "inbox", { wait_ms: 100 }, {});
	const probe = () => client.supportsInboxWait(new AbortController().signal);
	await read();
	expect(await probe()).toBe(true);
	catalog = 403;
	expect(await probe()).toBe(false);
	expect(await read()).toEqual({ items: ["delivery"] });
	inbox = 403;
	await expect(read()).rejects.toMatchObject({ message: "mcp_forbidden" });
	expect(args).toEqual([{}, {}, {}]);
	catalog = 401;
	await expect(probe()).rejects.toMatchObject({ message: "mcp_forbidden", httpStatus: 401 });
});
