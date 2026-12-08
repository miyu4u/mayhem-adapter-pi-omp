import { McpError } from "./errors";
import type { McpRequestOptions, McpSessionHeaders, McpTransport } from "./transports/interface";
import type { McpObject } from "./types";

const versions = new Set(["2025-03-26", "2025-06-18", "2025-11-25"]);

export interface McpSession {
	listTools(signal?: AbortSignal): Promise<McpObject>;
	callTool(name: string, args: McpObject, options?: McpRequestOptions): Promise<McpObject>;
}

export class McpClient {
	#session?: Promise<McpSession>;

	constructor(private readonly transport: McpTransport,
		private readonly clientInfo: { readonly name: string; readonly version: string }) {}

	get currentSession(): Promise<McpSession> | undefined {
		return this.#session;
	}

	resetSession(): void {
		this.#session = undefined;
	}

	connect(signal?: AbortSignal): Promise<McpSession> {
		if (signal?.aborted) return Promise.reject(new McpError("mcp_cancelled"));
		if (this.#session) return this.#session;

		const handshake = this.#initialize(signal).then(
			session => ({
				listTools: async (signal?: AbortSignal) =>
					(await this.transport.post("tools/list", {}, session, { signal })).result,
				callTool: async (name: string, args: McpObject, options?: McpRequestOptions) => {
					try {
						return (await this.transport.post("tools/call", { name, arguments: args }, session, options)).result;
					} catch (error) {
						if (error instanceof McpError && error.message === "mcp_session_expired") this.#forget(handshake);
						throw error;
					}
				},
			}),
			error => {
				this.#forget(handshake);
				throw error;
			},
		);
		this.#session = handshake;
		return handshake;
	}

	#forget(handshake: Promise<McpSession>): void {
		if (this.#session === handshake) this.#session = undefined;
	}

	async #initialize(signal?: AbortSignal): Promise<McpSessionHeaders> {
		const { result, headers } = await this.transport.post("initialize", {
			protocolVersion: "2025-03-26", capabilities: {}, clientInfo: this.clientInfo,
		}, undefined, { signal });
		const version = result.protocolVersion;
		if (typeof version !== "string" || !versions.has(version)) throw new McpError("mcp_unsupported_protocol");
		const id = headers.get("MCP-Session-Id");
		if (id !== null && (!id || id.length > 1024 || /[^!-~]/.test(id))) throw new McpError("mcp_invalid_response");
		const session = { version, id };
		await this.transport.post("notifications/initialized", undefined, session, { signal });
		return session;
	}
}
