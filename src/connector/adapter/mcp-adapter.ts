import { brokerPublicCodes, maxWaitMs, privateFields, registrationRefusals } from "../../config";
import { isRecord } from "../../validation";
import type { McpClient, McpSession } from "../mcp/client";
import { McpError } from "../mcp/errors";
import { InboxItemTooLarge } from "./errors";
import type { ActionFields, MayhemAdapter, MayhemTool } from "./interface";

function legacyRegistrationArgs(result: ActionFields, args: ActionFields): ActionFields | undefined {
	const refusal = result.structuredContent;
	if (
		(!Object.hasOwn(args, "cwd") && !Object.hasOwn(args, "machine_name")) ||
		result.isError !== true ||
		!isRecord(refusal) ||
		refusal.action !== "sessions.register" ||
		refusal.code !== "invalid_input" ||
		refusal.field !== "args"
	) {
		return;
	}
	// Earlier Core schemas reject unfamiliar metadata before dispatching registration.
	const legacy = { ...args };
	delete legacy.cwd;
	delete legacy.machine_name;
	return legacy;
}

function advertisesInboxWait(tools: unknown): boolean {
	if (!Array.isArray(tools)) {
		return false;
	}
	return tools.some((tool: unknown) => {
		if (!isRecord(tool) || tool.name !== "mayhem" || !isRecord(tool.inputSchema)) {
			return false;
		}
		const { oneOf } = tool.inputSchema;
		return Array.isArray(oneOf) && oneOf.some(isInboxWaitVariant);
	});
}

function isInboxWaitVariant(variant: unknown): boolean {
	if (!isRecord(variant) || !isRecord(variant.properties)) {
		return false;
	}
	const { action, args } = variant.properties;
	if (!isRecord(action) || action.const !== "inbox" || !isRecord(args) || !isRecord(args.properties)) {
		return false;
	}
	const wait = args.properties.wait_ms;
	return isRecord(wait) && wait.type === "integer" && wait.minimum === 0 && wait.maximum === maxWaitMs;
}

export class McpAdapter implements MayhemAdapter {
	readonly #inboxWaitSessions = new WeakSet<McpSession>();

	constructor(private readonly client: McpClient) {}

	resetSession(): void {
		this.client.resetSession();
	}

	/** Probe only the negotiated session. The result is scoped to that session. */
	async supportsInboxWait(signal: AbortSignal): Promise<boolean> {
		const current = this.client.currentSession;
		if (!current) {
			return false;
		}
		const session = await current;
		let supported: boolean;
		try {
			const result = await session.listTools(signal);
			supported = advertisesInboxWait(result.tools);
		} catch (error) {
			// Catalog visibility and permission to read the inbox are independent.
			if (!(error instanceof McpError) || error.httpStatus !== 403) {
				throw error;
			}
			supported = false;
		}
		if (supported) {
			this.#inboxWaitSessions.add(session);
		} else {
			this.#inboxWaitSessions.delete(session);
		}
		return current === this.client.currentSession && supported;
	}

	async call(
		name: MayhemTool,
		action: string,
		args: ActionFields,
		context: ActionFields,
		signal?: AbortSignal,
		dispatch?: AbortSignal,
		beforeSend?: () => boolean,
	): Promise<ActionFields> {
		const session = await this.client.connect(signal);
		const inbox = name === "mayhem" && action === "inbox";
		const registration = name === "mayhem_ops" && action === "sessions.register";
		const requestArgs = { ...args };
		if (inbox && !this.#inboxWaitSessions.has(session)) {
			delete requestArgs.wait_ms;
		}
		const wait = inbox || (name === "mayhem_ops" && action === "topics.read") ? requestArgs.wait_ms : 0;
		// A valid long poll can spend its entire wait budget inside Core.
		const waitMs = typeof wait === "number" && Number.isInteger(wait) && wait > 0 && wait <= maxWaitMs ? wait : 0;
		// A proof rotation already sent must finish so its replacement can be persisted.
		let result = await session.callTool(
			name,
			{ action, args: requestArgs, context },
			{
				signal,
				waitMs,
				dispatch,
				beforeSend,
			},
		);
		if (registration) {
			const legacy = legacyRegistrationArgs(result, args);
			if (legacy) {
				result = await session.callTool(
					name,
					{ action, args: legacy, context },
					{ signal, dispatch, beforeSend },
				);
			}
		}
		const data = result.structuredContent;
		if (!isRecord(data) || ("isError" in result && typeof result.isError !== "boolean")) {
			throw new McpError("mcp_invalid_response", true);
		}
		if (result.isError === true) {
			if (data.code === "inbox_item_too_large") {
				throw InboxItemTooLarge.fromResult(data);
			}
			const registrationRefused =
				registration && typeof data.code === "string" && registrationRefusals.has(data.code);
			const code =
				typeof data.code === "string" && (brokerPublicCodes.has(data.code) || registrationRefused)
					? data.code
					: "mcp_action_rejected";
			throw new McpError(code, code === "uncertain" || code === "mcp_action_rejected");
		}
		// Only the trusted registration caller receives its resume proof. In particular a
		// nested private field in an inbox/list item must never reach the native transcript.
		const visit: Array<Record<string, unknown> | unknown[]> = [data];
		while (visit.length) {
			const current = visit.pop();
			if (!current) {
				break;
			}
			for (const key in current) {
				if (!Object.hasOwn(current, key)) {
					continue;
				}
				const field = key.toLowerCase();
				const isRegistrationProof = current === data && registration && key === "resume_secret";
				if (privateFields.has(field) && !isRegistrationProof) {
					Reflect.deleteProperty(current, key);
					continue;
				}
				const value: unknown = Reflect.get(current, key);
				if (isRecord(value) || Array.isArray(value)) {
					visit.push(value);
				}
			}
		}
		return data;
	}
}
