import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { maxBearerBytes, maxResponseBytes, requestTimeoutMs } from "../../../config";
import { isRecord } from "../../../validation";
import { McpError } from "../errors";
import type { McpObject } from "../types";
import type { McpRequestOptions, McpSessionHeaders, McpTransport } from "./interface";

function retryAfter(value: string | null): number | undefined {
	if (value === null) {
		return undefined;
	}
	if (/^\d+$/.test(value)) {
		return Number(value) * 1000;
	}
	// Date.parse also accepts bare decimals and negative numbers as calendar dates.
	if (!/GMT$/i.test(value)) {
		return undefined;
	}
	const date = Date.parse(value);
	return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

async function bearer(path: string): Promise<string> {
	try {
		const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
		try {
			const stat = await file.stat();
			if (
				!stat.isFile() ||
				stat.uid !== process.getuid?.() ||
				(stat.mode & 0o7777) !== 0o600 ||
				stat.size < 1 ||
				stat.size > maxBearerBytes
			) {
				throw new Error();
			}
			const bytes = Buffer.alloc(stat.size + 1);
			const { bytesRead } = await file.read(bytes);
			const token = bytes.toString("latin1", 0, bytesRead).replace(/\n+$/, "");
			if (bytesRead !== stat.size || !token || /[^!-~]/.test(token)) {
				throw new Error();
			}
			return token;
		} finally {
			await file.close();
		}
	} catch {
		throw new McpError("invalid_bearer_file");
	}
}

async function rpcResult(response: Response, id: string): Promise<McpObject> {
	const media = response.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
	const sse = media === "text/event-stream";
	if ((!sse && media !== "application/json") || !response.body) {
		throw new Error();
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const json: string[] = [];
	let line = "";
	let event: string[] = [];
	let size = 0;
	const result = (packet: unknown) => {
		if (
			!isRecord(packet) ||
			packet.id !== id ||
			packet.jsonrpc !== "2.0" ||
			"error" in packet ||
			!isRecord(packet.result)
		) {
			throw new Error();
		}
		return packet.result;
	};
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) {
				break;
			}
			size += chunk.value.byteLength;
			if (size > maxResponseBytes) {
				throw new Error();
			}
			const text = decoder.decode(chunk.value, { stream: true });
			if (!sse) {
				json.push(text);
				continue;
			}
			const lines = (line + text).split("\n");
			line = lines.pop() ?? "";
			for (const raw of lines) {
				const field = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
				if (field.startsWith("data:")) {
					event.push(field.slice(5).replace(/^ /, ""));
				}
				if (field !== "" || !event.length) {
					continue;
				}
				const packet: unknown = JSON.parse(event.join("\n"));
				event = [];
				if (isRecord(packet) && packet.id === id) {
					return result(packet);
				}
			}
		}
		if (sse) {
			throw new Error();
		}
		json.push(decoder.decode());
		return result(JSON.parse(json.join("")));
	} finally {
		// An SSE response can stay open after the matching JSON-RPC response.
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

function canDispatch(beforeSend: () => boolean): boolean {
	try {
		return beforeSend() === true;
	} catch {
		return false;
	}
}

export class StreamableHttpTransport implements McpTransport {
	readonly #url: URL;
	readonly #tokenFile: string;

	constructor(url: string, tokenFile: string) {
		try {
			this.#url = new URL(url);
		} catch {
			throw new McpError("invalid_mcp_configuration");
		}
		if (
			(this.#url.protocol !== "https:" &&
				!(this.#url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(this.#url.hostname))) ||
			this.#url.username ||
			this.#url.password ||
			this.#url.pathname !== "/mcp" ||
			url.includes("?") ||
			url.includes("#") ||
			!isAbsolute(tokenFile)
		) {
			throw new McpError("invalid_mcp_configuration");
		}
		this.#tokenFile = tokenFile;
	}

	async post(
		method: string,
		params: McpObject | undefined,
		session: McpSessionHeaders | undefined,
		{ signal, waitMs = 0, dispatch, beforeSend }: McpRequestOptions = {},
	): Promise<{ result: McpObject; headers: Headers }> {
		const id = method.startsWith("notifications/") ? undefined : randomUUID();
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: `Bearer ${await bearer(this.#tokenFile)}`,
		};
		if (session?.id) {
			headers["MCP-Session-Id"] = session.id;
		}
		if (session) {
			headers["MCP-Protocol-Version"] = session.version;
		}
		if (signal?.aborted || dispatch?.aborted) {
			throw new McpError("mcp_cancelled");
		}
		const deadline = AbortSignal.timeout(requestTimeoutMs + waitMs);
		const isTool = method === "tools/call";
		let dispatched = false;
		let response: Response | undefined;
		try {
			const request: RequestInit = {
				method: "POST",
				redirect: "manual",
				headers,
				body: JSON.stringify({ jsonrpc: "2.0", method, params, id }),
				signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
			};
			if (beforeSend && (!canDispatch(beforeSend) || signal?.aborted || dispatch?.aborted)) {
				throw new McpError("mcp_cancelled");
			}
			dispatched = true;
			response = await fetch(this.#url, request);
			if (response.status === 404 && session?.id) {
				throw new McpError("mcp_session_expired");
			}
			if (response.status === 401 || response.status === 403) {
				throw new McpError("mcp_forbidden", false, undefined, response.status);
			}
			if (response.status === 429 || response.status === 503) {
				throw new McpError(
					"mcp_unavailable",
					isTool,
					retryAfter(response.headers.get("Retry-After")),
					response.status,
				);
			}
			if (response.status !== (id ? 200 : 202)) {
				throw new McpError("mcp_unavailable", isTool);
			}
			if (!id) {
				return { result: {}, headers: response.headers };
			}
			try {
				return { result: await rpcResult(response, id), headers: response.headers };
			} catch {
				throw new McpError("mcp_invalid_response", isTool);
			}
		} catch (error) {
			if (signal?.aborted) {
				throw new McpError("mcp_cancelled", isTool && dispatched);
			}
			if (deadline.aborted) {
				throw new McpError("mcp_response_unavailable", isTool);
			}
			if (error instanceof McpError) {
				throw error;
			}
			throw new McpError("mcp_response_unavailable", isTool);
		} finally {
			if (response?.body && !response.body.locked) {
				void response.body.cancel().catch(() => {});
			}
		}
	}
}
