import type { McpObject } from "../types";

export type McpSessionHeaders = {
	readonly version: string;
	readonly id: string | null;
};

export type McpRequestOptions = {
	readonly signal?: AbortSignal;
	readonly waitMs?: number;
	/** Cancellation checked before dispatch; an in-flight request still uses signal. */
	readonly dispatch?: AbortSignal;
};

export interface McpTransport {
	post(method: string, params: McpObject | undefined, session: McpSessionHeaders | undefined,
		options?: McpRequestOptions): Promise<{ result: McpObject; headers: Headers }>;
}
